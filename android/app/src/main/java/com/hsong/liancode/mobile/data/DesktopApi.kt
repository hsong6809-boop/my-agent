package com.hsong.liancode.mobile.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** API 调用结果 */
sealed class ApiResult {
    data class Success(val body: JsonObject) : ApiResult()
    /** code 为 HTTP 状态；errorCode 为服务端返回的机器可读错误码（如 REMOTE_APPROVALS_DISABLED） */
    data class Failure(val code: Int, val message: String, val errorCode: String? = null) : ApiResult()
}

/**
 * 桌面端 REST 客户端（/mobile 路径族）。
 * 传输固定 HTTPS：身份由证书 SPKI SHA-256 指纹绑定（Https.pinned），
 * 明文 HTTP 没有任何代码路径。所有请求带设备凭据：Authorization: Bearer <deviceToken> + x-device-id。
 */
class DesktopApi(
    private val client: OkHttpClient,
    val host: String,
    val port: Int,
    private val deviceId: String,
    private val deviceToken: String,
) {
    val baseUrl: String get() = "https://$host:$port"

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    private fun request(path: String, method: String = "GET", body: String? = null): Request =
        Request.Builder()
            .url("$baseUrl$path")
            .header("Authorization", "Bearer $deviceToken")
            .header("x-device-id", deviceId)
            .method(method, body?.toRequestBody("application/json; charset=utf-8".toMediaType()))
            .build()

    suspend fun execute(path: String, method: String = "GET", body: String? = null): ApiResult =
        withContext(Dispatchers.IO) {
            try {
                // request() 内部拼 URL：host/port 来自不可信二维码或手输，非法值会抛 IllegalArgumentException，
                // 必须纳入兜底，否则会在 viewModelScope 里变成未捕获异常导致进程崩溃。
                val call = client.newCall(request(path, method, body))
                call.await().use { response ->
                    val text = response.body?.string().orEmpty()
                    val parsed = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
                    if (response.isSuccessful) {
                        ApiResult.Success(parsed ?: buildJsonObject { put("ok", true) })
                    } else {
                        val message = (parsed?.get("error") as? JsonPrimitive)?.contentOrNull
                            ?: "HTTP ${response.code}"
                        val errorCode = (parsed?.get("code") as? JsonPrimitive)?.contentOrNull
                        ApiResult.Failure(response.code, message, errorCode)
                    }
                }
            } catch (err: IOException) {
                ApiResult.Failure(0, err.message ?: "网络错误")
            } catch (err: IllegalArgumentException) {
                ApiResult.Failure(0, "连接地址无效：${err.message ?: "无法解析的 URL"}")
            }
        }

    /** SSE 流：交给 EventStreamClient，不在这处理 */
    fun streamRequest(since: Long): Request = Request.Builder()
        .url("$baseUrl/mobile/stream?since=$since")
        .header("Authorization", "Bearer $deviceToken")
        .header("x-device-id", deviceId)
        .header("Accept", "text/event-stream")
        .build()

    // ---- 协议方法 ----

    suspend fun info(): ApiResult = execute("/mobile/info")

    suspend fun projects(): ApiResult = execute("/mobile/projects")

    /** projectId 为 null 时拉取电脑端全部会话(跨项目) */
    suspend fun sessions(projectId: String?): ApiResult =
        execute("/mobile/sessions${projectId?.let { "?projectId=${urlEncode(it)}" } ?: ""}")

    suspend fun messages(sessionId: String, projectId: String?): ApiResult =
        execute("/mobile/sessions/${urlEncode(sessionId)}/messages${projectId?.let { "?projectId=${urlEncode(it)}" } ?: ""}")

    suspend fun createSession(projectId: String, title: String? = null): ApiResult =
        execute(
            "/mobile/sessions",
            "POST",
            buildJsonObject {
                put("projectId", projectId)
                if (!title.isNullOrBlank()) put("title", title)
            }.toString(),
        )

    suspend fun sendMessage(sessionId: String, projectId: String?, text: String, providerId: String?, modelId: String?, agent: String?): ApiResult =
        execute(
            "/mobile/sessions/${urlEncode(sessionId)}/messages",
            "POST",
            buildJsonObject {
                if (!projectId.isNullOrBlank()) put("projectId", projectId)
                put("text", text)
                if (!providerId.isNullOrBlank() && !modelId.isNullOrBlank()) {
                    put("model", buildJsonObject {
                        put("providerID", providerId)
                        put("modelID", modelId)
                    })
                }
                if (!agent.isNullOrBlank()) put("agent", agent)
            }.toString(),
        )

    suspend fun abort(sessionId: String, projectId: String?): ApiResult =
        execute(
            "/mobile/sessions/${urlEncode(sessionId)}/abort",
            "POST",
            buildJsonObject {
                if (!projectId.isNullOrBlank()) put("projectId", projectId)
            }.toString(),
        )

    suspend fun replyPermission(sessionId: String, permissionId: String, projectId: String?, response: String): ApiResult =
        execute(
            "/mobile/sessions/${urlEncode(sessionId)}/permissions/${urlEncode(permissionId)}",
            "POST",
            buildJsonObject {
                if (!projectId.isNullOrBlank()) put("projectId", projectId)
                put("response", response)
            }.toString(),
        )

    suspend fun models(projectId: String?): ApiResult =
        execute("/mobile/models${projectId?.let { "?projectId=${urlEncode(it)}" } ?: ""}")

    suspend fun agents(projectId: String?): ApiResult =
        execute("/mobile/agents${projectId?.let { "?projectId=${urlEncode(it)}" } ?: ""}")

    suspend fun tasks(): ApiResult = execute("/mobile/tasks")

    suspend fun decideTask(taskId: String, action: String, permissionId: String?, response: String = "once"): ApiResult =
        execute(
            "/mobile/tasks/${urlEncode(taskId)}/decide",
            "POST",
            buildJsonObject {
                put("action", action)
                if (!permissionId.isNullOrBlank()) {
                    put("permissionId", permissionId)
                    put("response", response)
                }
            }.toString(),
        )

    companion object {
        fun urlEncode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")

        /**
         * 配对：无需设备凭据，但必须按二维码/mDNS 下发的证书指纹绑定 TLS。
         * fingerprint 为空时直接失败，绝不回退到不校验身份的连接。
         */
        suspend fun pair(
            host: String,
            port: Int,
            pairId: String,
            code: String,
            deviceId: String,
            deviceName: String,
            certificateSha256: String,
        ): ApiResult {
            val client = Https.pinned(host, certificateSha256, sse = false)
            val api = DesktopApi(client, host, port, deviceId, "")
            return api.execute(
                "/mobile/pair",
                "POST",
                buildJsonObject {
                    put("pairId", pairId)
                    put("code", code)
                    put("deviceId", deviceId)
                    put("deviceName", deviceName)
                }.toString(),
            )
        }
    }
}

private suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            continuation.resume(response)
        }

        override fun onFailure(call: Call, err: IOException) {
            if (continuation.isActive) continuation.resumeWithException(err)
        }
    })
    continuation.invokeOnCancellation { runCatching { cancel() } }
}

/** 从 ApiResult 里取 data 字段（服务端返回 { ok, data } 时） */
fun ApiResult.dataObject(): JsonObject? = (this as? ApiResult.Success)?.body?.get("data")?.jsonObject

fun ApiResult.bodyArray(key: String): List<JsonElement>? =
    (this as? ApiResult.Success)?.body?.get(key)?.jsonArray

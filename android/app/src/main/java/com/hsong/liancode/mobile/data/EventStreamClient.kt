package com.hsong.liancode.mobile.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 桌面端事件流（SSE）。断线指数退避重连，并带 since=<seq> 补发缓冲事件。
 * 收到的每条 payload 是桌面端 sendToRenderer 同形 JSON：{ type, properties }。
 */
class EventStreamClient(
    private val scope: CoroutineScope,
    private val client: OkHttpClient,
    private val api: DesktopApi,
    private val onPayload: (JsonObject) -> Unit,
    private val onConnectionChange: (Boolean) -> Unit,
    /** 设备凭据被撤销/失效（401/403）：停止重连，由上层提示重新配对 */
    private val onAuthFailure: (Int) -> Unit = {},
    /** 连续失败达到阈值（可能换了网络/走错地址）：交给上层探测备用地址 */
    private val onRepeatedFailure: () -> Unit = {},
) {
    private val running = AtomicBoolean(false)
    private val lastSeq = AtomicLong(0)
    private val consecutiveFailures = java.util.concurrent.atomic.AtomicInteger(0)
    private var source: EventSource? = null
    private var job: Job? = null
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun start() {
        if (!running.compareAndSet(false, true)) return
        job = scope.launch { loop() }
    }

    fun stop() {
        running.set(false)
        job?.cancel()
        job = null
        source?.cancel()
        source = null
    }

    private suspend fun loop() {
        var attempt = 0
        while (running.get()) {
            val connectedNow = openOnce()
            if (!running.get()) return
            if (connectedNow) attempt = 0
            val backoff = (1000L shl attempt.coerceAtMost(4)).coerceAtMost(15_000L)
            onConnectionChange(false)
            delay(backoff)
            attempt += 1
        }
    }

    /**
     * 建一次 SSE 连接并挂起直到断开；正常收流返回 true。
     * onOpen 不结束挂起——否则 loop 会再开新连接，旧连接仍在收事件导致重复消费。
     */
    private suspend fun openOnce(): Boolean = kotlinx.coroutines.suspendCancellableCoroutine { continuation ->
        val request: Request = api.streamRequest(lastSeq.get())
        val factory = EventSources.createFactory(client)
        var resumed = false
        var opened = false
        fun finish(value: Boolean) {
            if (!resumed && continuation.isActive) {
                resumed = true
                onConnectionChange(false)
                continuation.resumeWith(Result.success(value))
            }
        }
        val listener = object : EventSourceListener() {
            override fun onOpen(eventSource: EventSource, response: Response) {
                opened = true
                consecutiveFailures.set(0)
                onConnectionChange(true)
            }

            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                id?.toLongOrNull()?.let { lastSeq.set(it) }
                if (type != "engine") return
                val payload = runCatching { json.parseToJsonElement(data).jsonObject }.getOrNull() ?: return
                onPayload(payload)
            }

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                val status = response?.code
                // 401/403 是设备凭据问题，继续重连只会无限刷失败；直接终止并交给上层提示重新配对。
                if (status == 401 || status == 403) {
                    running.set(false)
                    onAuthFailure(status)
                } else if (!opened && consecutiveFailures.incrementAndGet() == 3) {
                    // 连续 3 次连不上：大概率是网络换了、当前地址不再可达
                    onRepeatedFailure()
                }
                finish(opened)
            }

            override fun onClosed(eventSource: EventSource) {
                finish(opened)
            }
        }
        source = factory.newEventSource(request, listener)
        continuation.invokeOnCancellation { _ ->
            source?.cancel()
        }
    }
}

/**
 * 共享 OkHttpClient 工厂。桌面端是自签 HTTPS，身份完全由证书 SPKI SHA-256 指纹绑定：
 * - 信任链不做 CA 校验（自签证书没有 CA），SPKI 指纹即信任锚，等价于 SSH 的 host key 模型；
 * - CertificatePinner 强制对端 SPKI 指纹匹配，指纹不符直接握手失败，没有任何"忽略证书错误"的开关。
 */
object Https {
    private val cache = java.util.concurrent.ConcurrentHashMap<String, OkHttpClient>()

    /** 指纹是 base64url（桌面端生成），CertificatePinner 需要 标准 base64 的 sha256/ 前缀 pin */
    fun certificatePin(fingerprintBase64Url: String): String {
        require(fingerprintBase64Url.isNotBlank()) { "缺少桌面端证书指纹" }
        val raw = java.util.Base64.getUrlDecoder().decode(fingerprintBase64Url)
        return "sha256/" + java.util.Base64.getEncoder().encodeToString(raw)
    }

    /**
     * 构建按指纹绑定的客户端。fingerprint 为空时抛出异常，调用方不得静默降级。
     * host 统一转小写后用于 pin：OkHttp 的 URL host 会被规范化成小写，而 pin pattern 保留原样，
     * 大小写不一致会让 findMatchingPins 落空并静默跳过 pin（等于没有身份绑定）。
     * @param sse true 时读超时为 0（长连接流）
     */
    fun pinned(host: String, fingerprintBase64Url: String, sse: Boolean): OkHttpClient {
        require(fingerprintBase64Url.isNotBlank()) { "缺少桌面端证书指纹，拒绝连接" }
        val pinHost = host.trim().lowercase()
        require(pinHost.isNotEmpty()) { "桌面端主机为空，拒绝连接" }
        val key = "$pinHost|$fingerprintBase64Url|$sse"
        return cache.getOrPut(key) { build(pinHost, fingerprintBase64Url, sse) }
    }

    private fun build(host: String, fingerprintBase64Url: String, sse: Boolean): OkHttpClient {
        val trustManager = object : javax.net.ssl.X509TrustManager {
            override fun checkClientTrusted(chain: Array<java.security.cert.X509Certificate>, authType: String) {
                throw java.security.cert.CertificateException("客户端证书校验不受支持")
            }

            override fun checkServerTrusted(chain: Array<java.security.cert.X509Certificate>, authType: String) {
                // 真正的身份校验由 CertificatePinner 完成；这里只要求对端出示了证书链
                if (chain.isEmpty()) throw java.security.cert.CertificateException("对端未出示证书")
            }

            override fun getAcceptedIssuers(): Array<java.security.cert.X509Certificate> = arrayOf()
        }
        val sslContext = javax.net.ssl.SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf(trustManager), null)
        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .certificatePinner(
                okhttp3.CertificatePinner.Builder()
                    .add(host, certificatePin(fingerprintBase64Url))
                    .build(),
            )
            .followRedirects(false)
            .followSslRedirects(false)
            .hostnameVerifier { _, session ->
                // 指纹已唯一确定对端身份；这里仍要求握手出示了有效证书对
                session.peerCertificates?.isNotEmpty() == true
            }
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(if (sse) 0 else 70, TimeUnit.SECONDS) // 发消息接口最长 10s 受理窗口，留足余量；SSE 不设读超时
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()
    }
}

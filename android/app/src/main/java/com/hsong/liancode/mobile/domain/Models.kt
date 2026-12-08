package com.hsong.liancode.mobile.domain

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * 引擎数据模型：与桌面端 src/renderer/src/lib/types.ts 保持同形。
 * 字段名保持引擎原样（camelCase），便于直接消费 SSE 事件。
 */

@Serializable
data class SessionTime(val created: Long = 0, val updated: Long = 0)

@Serializable
data class SessionInfo(
    val id: String,
    val title: String? = null,
    val directory: String? = null,
    val parentID: String? = null,
    val projectID: String? = null,
    val time: SessionTime? = null,
)

@Serializable
data class TokenUsage(
    val input: Long = 0,
    val output: Long = 0,
    val reasoning: Long = 0,
    val cache: CacheUsage = CacheUsage(),
) {
    @Serializable
    data class CacheUsage(val read: Long = 0, val write: Long = 0)
}

@Serializable
data class MessageInfo(
    val id: String,
    val sessionID: String? = null,
    val role: String? = null,
    val time: SessionTime? = null,
    val modelID: String? = null,
    val providerID: String? = null,
    val agent: String? = null,
    val cost: Double = 0.0,
    val tokens: TokenUsage? = null,
    val finish: String? = null,
)

/** 消息 = info + parts；parts 的具体类型运行时可变，用 Part 多态解析 */
@Serializable
data class Message(val info: MessageInfo, val parts: List<Part> = emptyList())

/** 非流式接口（/mobile/sessions/:id/messages）返回 Message 数组 */
@Serializable
data class MessagesEnvelope(val ok: Boolean = false, val data: List<Message> = emptyList())

/** 工具部分的状态块 */
@Serializable
data class ToolState(
    val status: String = "pending",
    val title: String? = null,
    val input: JsonElement? = null,
    val output: String? = null,
    val metadata: JsonObject? = null,
)

@Serializable
data class TodoItem(
    val id: String? = null,
    val content: String,
    val status: String = "pending",
    val priority: String? = null,
)

@Serializable
data class PermissionRequest(
    val id: String,
    val sessionID: String,
    val permission: String,
    val patterns: List<String> = emptyList(),
    val metadata: JsonObject? = null,
)

@Serializable
data class SessionDiffEntry(
    val file: String? = null,
    val path: String? = null,
    val additions: Int = 0,
    val deletions: Int = 0,
)

/** Part 多态基类：未知类型兜底为 UnknownPart，保证前向兼容 */
@Serializable
sealed class Part {
    abstract val id: String?
    abstract val messageID: String?

    @Serializable
    @SerialName("text")
    data class Text(override val id: String? = null, override val messageID: String? = null, val text: String = "") : Part()

    @Serializable
    @SerialName("reasoning")
    data class Reasoning(override val id: String? = null, override val messageID: String? = null, val text: String = "", val time: JsonObject? = null) : Part()

    @Serializable
    @SerialName("tool")
    data class Tool(
        override val id: String? = null,
        override val messageID: String? = null,
        val tool: String = "",
        val state: ToolState = ToolState(),
    ) : Part()

    @Serializable
    @SerialName("step-start")
    data class StepStart(override val id: String? = null, override val messageID: String? = null) : Part()

    @Serializable
    @SerialName("step-finish")
    data class StepFinish(override val id: String? = null, override val messageID: String? = null) : Part()

    @Serializable
    @SerialName("file")
    data class File(override val id: String? = null, override val messageID: String? = null, val filename: String = "", val mime: String = "") : Part()

    @Serializable
    @SerialName("patch")
    data class Patch(
        override val id: String? = null,
        override val messageID: String? = null,
        val files: List<PatchFile> = emptyList(),
    ) : Part()

    @Serializable
    data class PatchFile(
        val file: String? = null,
        val path: String? = null,
        val additions: Int = 0,
        val deletions: Int = 0,
    )

    /** 兜底：引擎新增的 part 类型在此保留原始 JSON */
    @Serializable
    @SerialName("__unknown__")
    data class Unknown(override val id: String? = null, override val messageID: String? = null, val type: String = "unknown") : Part()
}

/** 消息里的 parts 数组逐项解析，未知类型落进 Unknown */
object PartParser {
    val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    fun parseParts(element: JsonElement?): List<Part> {
        val array = element as? JsonArray ?: return emptyList()
        return array.mapNotNull { item ->
            runCatching { parsePart(item) }.getOrNull()
        }
    }

    fun parsePart(item: JsonElement): Part {
        val obj = item.jsonObject
        val type = obj["type"]?.jsonPrimitive?.content ?: return Part.Unknown()
        return when (type) {
            "text" -> json.decodeFromString(Part.Text.serializer(), item.toString())
            "reasoning" -> json.decodeFromString(Part.Reasoning.serializer(), item.toString())
            "tool" -> json.decodeFromString(Part.Tool.serializer(), item.toString())
            "step-start" -> json.decodeFromString(Part.StepStart.serializer(), item.toString())
            "step-finish" -> json.decodeFromString(Part.StepFinish.serializer(), item.toString())
            "file" -> json.decodeFromString(Part.File.serializer(), item.toString())
            "patch" -> json.decodeFromString(Part.Patch.serializer(), item.toString())
            else -> Part.Unknown(
                id = (obj["id"] as? JsonPrimitive)?.content,
                messageID = (obj["messageID"] as? JsonPrimitive)?.content,
                type = type,
            )
        }
    }

    fun parseMessage(item: JsonElement): Message? = runCatching {
        val obj = item.jsonObject
        val info = json.decodeFromString(MessageInfo.serializer(), obj["info"]?.toString() ?: return null)
        Message(info = info, parts = parseParts(obj["parts"]))
    }.getOrNull()
}

/** 通用包装：{ ok, data } */
@Serializable
data class OkEnvelope(val ok: Boolean = false)

/** 设备授权范围（/mobile/info 的 scope） */
@Serializable
data class DeviceScope(
    val projectIds: List<String> = emptyList(),
    val actions: List<String> = emptyList(),
    val capabilities: List<String> = emptyList(),
)

/** /mobile/info */
@Serializable
data class DesktopInfo(
    val ok: Boolean = false,
    val name: String = "",
    val version: String = "",
    val port: Int = 0,
    val deviceId: String = "",
    val activeProjectId: String? = null,
    val connected: Boolean = false,
    val scope: DeviceScope? = null,
)

/** /mobile/projects */
@Serializable
data class ProjectsEnvelope(val ok: Boolean = false, val projects: List<ProjectRecord> = emptyList(), val activeProjectId: String? = null)

@Serializable
data class ProjectRecord(
    val id: String,
    val name: String = "",
    val path: String = "",
    val pinned: Boolean = false,
    val system: Boolean = false,
    val exists: Boolean = true,
    val lastOpenedAt: Long? = null,
    val lastSessionId: String? = null,
)

/** /mobile/sessions */
@Serializable
data class SessionsEnvelope(val ok: Boolean = false, val sessions: List<SessionInfo> = emptyList())

/** /mobile/models → /config/providers 的 data */
@Serializable
data class ProvidersEnvelope(val ok: Boolean = false, val data: ProvidersData? = null)

@Serializable
data class ProvidersData(
    val providers: List<Provider> = emptyList(),
    val default: Map<String, String> = emptyMap(),
)

@Serializable
data class Provider(
    val id: String,
    val connected: Boolean = false,
    val models: Map<String, ProviderModel> = emptyMap(),
)

@Serializable
data class ProviderModel(val id: String = "", val name: String? = null, val limit: JsonObject? = null)

/** /mobile/tasks */
@Serializable
data class TasksEnvelope(val ok: Boolean = false, val tasks: List<TaskRecord> = emptyList())

@Serializable
data class TaskRecord(
    val id: String,
    val projectId: String = "",
    val title: String = "",
    val goal: String = "",
    val status: String = "queued",
    val sessionId: String? = null,
    val plan: List<PlanStep> = emptyList(),
    val usage: TaskUsage = TaskUsage(),
    val error: String? = null,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
)

@Serializable
data class PlanStep(
    val id: String,
    val title: String = "",
    val status: String = "pending",
    val error: String? = null,
)

@Serializable
data class TaskUsage(val steps: Int = 0, val tokens: Long = 0, val cost: Double = 0.0, val durationMs: Long = 0)

/** 配对响应 */
@Serializable
data class PairResponse(val ok: Boolean = false, val deviceId: String = "", val deviceName: String = "", val token: String = "")

/** 全局共享的宽松 JSON 解析配置 */
object Models {
    val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }
}

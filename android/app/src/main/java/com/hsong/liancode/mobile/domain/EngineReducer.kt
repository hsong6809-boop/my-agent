package com.hsong.liancode.mobile.domain

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * 引擎事件归约器：桌面端 src/renderer/src/store/adapter.ts 的 Kotlin 移植。
 * SSE 每条 payload 形如 { type, properties }，纯函数归约出可渲染状态。
 */

data class EngineState(
    val connected: Boolean = false,
    val sessions: Map<String, SessionInfo> = emptyMap(),
    val messages: Map<String, List<Message>> = emptyMap(),
    val status: Map<String, String> = emptyMap(),
    val permissions: Map<String, PermissionRequest> = emptyMap(),
    val todos: Map<String, List<TodoItem>> = emptyMap(),
    val diffs: Map<String, List<SessionDiffEntry>> = emptyMap(),
    val errors: Map<String, String> = emptyMap(),
)

class EngineStore {
    val state = MutableStateFlow(EngineState())

    fun apply(payload: JsonObject) {
        val type = payload["type"]?.jsonPrimitive?.contentOrNull ?: return
        val properties = (payload["properties"] as? JsonObject) ?: JsonObject(emptyMap())
        when (type) {
            "engine.event" -> applyEngineEvent(properties)
            "engine.connection" -> {
                val connected = properties["connected"]?.jsonPrimitive?.booleanOrNull ?: false
                state.update { it.copy(connected = connected) }
            }
            // runtime/project 事件只影响任务列表与项目刷新，由 ViewModel 处理
            else -> Unit
        }
    }

    private fun applyEngineEvent(properties: JsonObject) {
        val event = (properties["event"] as? JsonObject) ?: return
        val type = event["type"]?.jsonPrimitive?.contentOrNull ?: return
        val p = (event["properties"] as? JsonObject) ?: JsonObject(emptyMap())
        when (type) {
            "message.updated" -> {
                val sessionID = p.str("sessionID") ?: return
                val info = runCatching {
                    PartParser.json.decodeFromString(MessageInfo.serializer(), p["info"].toString())
                }.getOrNull() ?: return
                state.update { st ->
                    st.copy(messages = st.messages.toMutableMap().apply {
                        put(sessionID, upsertMessage(get(sessionID) ?: emptyList(), info))
                    })
                }
            }

            "message.part.updated" -> {
                val sessionID = p.str("sessionID") ?: return
                val part = PartParser.parsePart(p["part"] ?: return)
                val messageID = part.messageID ?: return
                state.update { st ->
                    st.copy(messages = st.messages.toMutableMap().apply {
                        put(sessionID, upsertPart(get(sessionID) ?: emptyList(), messageID, part))
                    })
                }
            }

            "message.part.delta" -> {
                val sessionID = p.str("sessionID") ?: return
                val messageID = p.str("messageID") ?: return
                val partID = p.str("partID") ?: return
                val field = p.str("field") ?: "text"
                val delta = p.str("delta") ?: ""
                state.update { st ->
                    st.copy(messages = st.messages.toMutableMap().apply {
                        put(sessionID, appendDelta(get(sessionID) ?: emptyList(), messageID, partID, field, delta))
                    })
                }
            }

            "message.part.removed" -> {
                val sessionID = p.str("sessionID") ?: return
                val messageID = p.str("messageID") ?: return
                val partID = p.str("partID") ?: return
                state.update { st ->
                    st.copy(messages = st.messages.toMutableMap().apply {
                        put(sessionID, removePart(get(sessionID) ?: emptyList(), messageID, partID))
                    })
                }
            }

            "session.created", "session.updated" -> {
                val info = runCatching {
                    PartParser.json.decodeFromString(SessionInfo.serializer(), p["info"].toString())
                }.getOrNull() ?: return
                state.update { st ->
                    st.copy(sessions = st.sessions + (info.id to ((st.sessions[info.id] ?: info))))
                }
            }

            "session.deleted" -> {
                val info = runCatching {
                    PartParser.json.decodeFromString(SessionInfo.serializer(), p["info"].toString())
                }.getOrNull() ?: return
                state.update { st ->
                    st.copy(
                        sessions = st.sessions - info.id,
                        messages = st.messages - info.id,
                    )
                }
            }

            "session.status" -> {
                val sessionID = p.str("sessionID") ?: return
                val statusType = ((p["status"] as? JsonObject)?.get("type") as? JsonPrimitive)?.contentOrNull ?: return
                state.update { st ->
                    st.copy(status = st.status + (sessionID to if (statusType == "busy") "busy" else "idle"))
                }
            }

            "session.idle" -> {
                val sessionID = p.str("sessionID") ?: return
                state.update { st -> st.copy(status = st.status + (sessionID to "idle")) }
            }

            "permission.asked" -> {
                val req = runCatching {
                    PartParser.json.decodeFromString(PermissionRequest.serializer(), p.toString())
                }.getOrNull() ?: return
                state.update { st -> st.copy(permissions = st.permissions + (req.id to req)) }
            }

            "permission.replied" -> {
                val id = p.str("requestID") ?: p.str("id") ?: return
                state.update { st -> st.copy(permissions = st.permissions - id) }
            }

            "session.error", "message.error" -> {
                val sessionID = p.str("sessionID") ?: return
                val message = extractErrorMessage(p["error"] ?: p)
                state.update { st -> st.copy(errors = st.errors + (sessionID to message)) }
            }

            "todo.updated" -> {
                val sessionID = p.str("sessionID") ?: return
                val todos = runCatching {
                    PartParser.json.decodeFromString(
                        kotlinx.serialization.builtins.ListSerializer(TodoItem.serializer()),
                        (p["todos"] ?: kotlinx.serialization.json.JsonArray(emptyList())).toString(),
                    )
                }.getOrDefault(emptyList())
                state.update { st -> st.copy(todos = st.todos + (sessionID to todos)) }
            }

            "session.diff" -> {
                val sessionID = p.str("sessionID") ?: return
                val diffs = runCatching {
                    PartParser.json.decodeFromString(
                        kotlinx.serialization.builtins.ListSerializer(SessionDiffEntry.serializer()),
                        (p["diff"] ?: kotlinx.serialization.json.JsonArray(emptyList())).toString(),
                    )
                }.getOrDefault(emptyList())
                state.update { st -> st.copy(diffs = st.diffs + (sessionID to diffs)) }
            }

            else -> Unit
        }
    }

    /** 全量替换某会话消息（拉取历史后对齐） */
    fun replaceMessages(sessionID: String, messages: List<Message>) {
        val sorted = messages.sortedBy { it.info.time?.created ?: 0 }
        state.update { st -> st.copy(messages = st.messages + (sessionID to sorted)) }
    }

    /** SSE 通道生命周期直接反映连接状态(不依赖服务端 engine.connection 事件) */
    fun setConnected(value: Boolean) {
        state.update { it.copy(connected = value) }
    }

    fun reset() {
        state.value = EngineState()
    }
}

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

private fun upsertMessage(list: List<Message>, info: MessageInfo): List<Message> {
    val index = list.indexOfFirst { it.info.id == info.id }
    val next = list.toMutableList()
    if (index == -1) {
        next.add(Message(info = info, parts = emptyList()))
    } else {
        val current = next[index]
        next[index] = current.copy(info = mergeInfo(current.info, info))
    }
    return next.sortedBy { it.info.time?.created ?: 0 }
}

private fun mergeInfo(base: MessageInfo, patch: MessageInfo): MessageInfo = patch.copy(
    sessionID = patch.sessionID ?: base.sessionID,
    role = patch.role ?: base.role,
    time = patch.time ?: base.time,
    modelID = patch.modelID ?: base.modelID,
    providerID = patch.providerID ?: base.providerID,
    agent = patch.agent ?: base.agent,
    tokens = patch.tokens ?: base.tokens,
    finish = patch.finish ?: base.finish,
)

private fun upsertPart(list: List<Message>, messageID: String, part: Part): List<Message> {
    val index = list.indexOfFirst { it.info.id == messageID }
    if (index == -1) return list
    val target = list[index]
    val parts = target.parts.toMutableList()
    val at = parts.indexOfFirst { it.id == part.id }
    if (at == -1) parts.add(part) else parts[at] = mergePart(parts[at], part)
    val next = list.toMutableList()
    next[index] = target.copy(parts = parts.toList())
    return next
}

private fun mergePart(base: Part, patch: Part): Part = when {
    base is Part.Text && patch is Part.Text -> base.copy(text = patch.text.ifEmpty { base.text }, id = patch.id ?: base.id)
    base is Part.Reasoning && patch is Part.Reasoning -> base.copy(text = patch.text.ifEmpty { base.text }, id = patch.id ?: base.id)
    base is Part.Tool && patch is Part.Tool -> patch.copy(id = patch.id ?: base.id)
    else -> patch
}

private fun appendDelta(list: List<Message>, messageID: String, partID: String, field: String, delta: String): List<Message> {
    val index = list.indexOfFirst { it.info.id == messageID }
    if (index == -1) return list
    val target = list[index]
    val parts = target.parts.toMutableList()
    val at = parts.indexOfFirst { it.id == partID }
    if (at == -1) {
        // 分片先到、快照后到是可能的，先占位
        parts.add(Part.Text(id = partID, messageID = messageID, text = delta))
    } else {
        parts[at] = when (val current = parts[at]) {
            is Part.Text -> current.copy(text = current.text + delta)
            is Part.Reasoning -> current.copy(text = current.text + delta)
            else -> current
        }
    }
    val next = list.toMutableList()
    next[index] = target.copy(parts = parts.toList())
    return next
}

private fun removePart(list: List<Message>, messageID: String, partID: String): List<Message> {
    val index = list.indexOfFirst { it.info.id == messageID }
    if (index == -1) return list
    val target = list[index]
    val next = list.toMutableList()
    next[index] = target.copy(parts = target.parts.filterNot { it.id == partID })
    return next
}

private fun extractErrorMessage(element: kotlinx.serialization.json.JsonElement): String {
    val obj = element as? JsonObject ?: return element.toString().take(400)
    val nested = (obj["data"] as? JsonObject)?.get("message")
    return (nested as? JsonPrimitive)?.contentOrNull
        ?: (obj["message"] as? JsonPrimitive)?.contentOrNull
        ?: obj.toString().take(400)
}

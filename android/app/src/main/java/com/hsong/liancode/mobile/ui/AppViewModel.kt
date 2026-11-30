package com.hsong.liancode.mobile.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.hsong.liancode.mobile.data.ApiResult
import com.hsong.liancode.mobile.data.DesktopApi
import com.hsong.liancode.mobile.data.EventStreamClient
import com.hsong.liancode.mobile.data.Https
import com.hsong.liancode.mobile.data.NsdDiscovery
import com.hsong.liancode.mobile.data.PairingStore
import com.hsong.liancode.mobile.data.PairedDesktop
import com.hsong.liancode.mobile.domain.EngineStore
import com.hsong.liancode.mobile.domain.Models
import com.hsong.liancode.mobile.domain.PartParser
import com.hsong.liancode.mobile.domain.ProjectRecord
import com.hsong.liancode.mobile.domain.Provider
import com.hsong.liancode.mobile.domain.SessionInfo
import com.hsong.liancode.mobile.domain.TaskRecord
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

enum class ConnectionState { DISCONNECTED, CONNECTING, CONNECTED, ERROR }

data class ModelChoice(val providerId: String, val modelId: String, val label: String, val connected: Boolean)

/**
 * 应用总控：配对连接、事件流订阅、会话与任务操作。
 */
class AppViewModel(application: Application) : AndroidViewModel(application) {
    val store = PairingStore(application)
    val discovery = NsdDiscovery(application)

    private val _desktop = MutableStateFlow<PairedDesktop?>(null)
    val desktop: StateFlow<PairedDesktop?> = _desktop

    private val _connection = MutableStateFlow(ConnectionState.DISCONNECTED)
    val connection: StateFlow<ConnectionState> = _connection

    private val _notice = MutableStateFlow<String?>(null)
    val notice: StateFlow<String?> = _notice

    val engine = EngineStore()

    private val _projects = MutableStateFlow<List<ProjectRecord>>(emptyList())
    val projects: StateFlow<List<ProjectRecord>> = _projects

    private val _projectId = MutableStateFlow<String?>(null)
    val projectId: StateFlow<String?> = _projectId

    private val _sessions = MutableStateFlow<List<SessionInfo>>(emptyList())
    val sessions: StateFlow<List<SessionInfo>> = _sessions

    /** true = 全部会话(跨项目);false = 仅当前项目 */
    private val _allSessionsMode = MutableStateFlow(true)
    val allSessionsMode: StateFlow<Boolean> = _allSessionsMode

    private val _sessionId = MutableStateFlow<String?>(null)
    val sessionId: StateFlow<String?> = _sessionId

    private val _sending = MutableStateFlow(false)
    val sending: StateFlow<Boolean> = _sending

    private val _tasks = MutableStateFlow<List<TaskRecord>>(emptyList())
    val tasks: StateFlow<List<TaskRecord>> = _tasks

    private val _models = MutableStateFlow<List<ModelChoice>>(emptyList())
    val models: StateFlow<List<ModelChoice>> = _models

    private val _selectedModel = MutableStateFlow<ModelChoice?>(null)
    val selectedModel: StateFlow<ModelChoice?> = _selectedModel

    private val _agents = MutableStateFlow<List<String>>(emptyList())
    val agents: StateFlow<List<String>> = _agents

    private val _agent = MutableStateFlow<String?>(null)
    val agent: StateFlow<String?> = _agent

    private var api: DesktopApi? = null
    private var stream: EventStreamClient? = null
    private var taskRefreshJob: Job? = null

    init {
        store.lastDesktop()?.let { candidate ->
            val token = store.tokenFor(candidate.id)
            if (token != null) connect(candidate.copy(token = token), silent = true)
        }
    }

    // ---- 连接管理 ----

    fun connect(desktop: PairedDesktop, silent: Boolean = false) {
        disconnect(clearState = true)
        // v2 安全策略：没有证书指纹的配对记录一律拒绝，绝不静默降级到不校验身份的连接
        val fingerprint = desktop.certificateSha256
        if (fingerprint.isNullOrBlank() || desktop.scheme != "https") {
            _connection.value = ConnectionState.ERROR
            _notice.value = "配对记录缺少证书指纹或协议不是 HTTPS，请重新扫码配对"
            return
        }
        _connection.value = ConnectionState.CONNECTING
        _desktop.value = desktop
        val client = DesktopApi(Https.pinned(desktop.host, fingerprint, sse = false), desktop.host, desktop.port, store.deviceId, desktop.token)
        api = client
        viewModelScope.launch {
            when (val result = client.info()) {
                is ApiResult.Success -> {
                    store.saveToken(desktop.id, desktop.token)
                    store.saveLastDesktop(desktop)
                    _connection.value = ConnectionState.CONNECTED
                    startStream()
                    refreshProjects()
                    // 默认"全部会话"模式:跨项目拉全量;项目模式则按当前项目拉
                    refreshSessions()
                    refreshModels()
                    refreshAgents()
                    refreshTasks()
                    if (!silent) _notice.value = "已连接 ${desktop.name}"
                }

                is ApiResult.Failure -> {
                    api = null
                    _desktop.value = null
                    _connection.value = ConnectionState.ERROR
                    _notice.value = when (result.code) {
                        401 -> "配对凭据已失效，请重新配对"
                        else -> "连接失败：${result.message}"
                    }
                }
            }
        }
    }

    /**
     * 发起配对：host:port + 配对码（pairId 来自二维码或发现条目）。
     * certificateSha256 来自 v2 二维码或 mDNS TXT；缺失时拒绝配对。
     */
    fun pairWith(host: String, port: Int, pairId: String?, code: String, name: String, certificateSha256: String?) {
        if (certificateSha256.isNullOrBlank()) {
            _connection.value = ConnectionState.ERROR
            _notice.value = "缺少桌面端证书指纹，请通过扫码或局域网发现进行配对"
            return
        }
        _connection.value = ConnectionState.CONNECTING
        viewModelScope.launch {
            val result = DesktopApi.pair(host, port, pairId.orEmpty(), code, store.deviceId, store.deviceName, certificateSha256)
            when (result) {
                is ApiResult.Success -> {
                    val token = (result.body["token"] as? JsonPrimitive)?.contentOrNull
                    val deviceId = (result.body["deviceId"] as? JsonPrimitive)?.contentOrNull ?: store.deviceId
                    if (token.isNullOrBlank()) {
                        _connection.value = ConnectionState.ERROR
                        _notice.value = "配对响应缺少 token"
                        return@launch
                    }
                    connect(
                        PairedDesktop(
                            id = deviceId,
                            host = host,
                            port = port,
                            name = name.ifBlank { "$host:$port" },
                            token = token,
                            pairedAt = System.currentTimeMillis(),
                            certificateSha256 = certificateSha256,
                            scheme = "https",
                        ),
                    )
                }

                is ApiResult.Failure -> {
                    _connection.value = ConnectionState.ERROR
                    _notice.value = when (result.code) {
                        403 -> "配对码不正确或已过期"
                        else -> "配对失败：${result.message}"
                    }
                }
            }
        }
    }

    fun disconnect(clearState: Boolean = false) {
        stream?.stop()
        stream = null
        api = null
        if (clearState) {
            engine.reset()
            _sessions.value = emptyList()
            _sessionId.value = null
            _projects.value = emptyList()
            _tasks.value = emptyList()
            _models.value = emptyList()
            _selectedModel.value = null
        }
    }

    fun forgetDesktop() {
        disconnect(clearState = true)
        _desktop.value?.let { store.forgetDesktop(it.id) }
        _desktop.value = null
        _connection.value = ConnectionState.DISCONNECTED
    }

    private fun startStream() {
        val client = api ?: return
        val fingerprint = _desktop.value?.certificateSha256 ?: return
        var everConnected = false
        val streamClient = EventStreamClient(
            scope = viewModelScope,
            client = Https.pinned(client.host, fingerprint, sse = true),
            api = client,
            onPayload = { payload ->
                engine.apply(payload)
                handleSideEvents(payload)
                clearEchoOnUserMessage(payload)
            },
            onConnectionChange = { connected ->
                // SSE 通道本身即连接真相:接上=在线,断开=重连中
                engine.setConnected(connected)
                if (connected) {
                    if (everConnected) {
                        // 断线重连后对齐:轻量 resync
                        _sessionId.value?.let { loadMessages(it) }
                        refreshSessions()
                        refreshTasks()
                    }
                    everConnected = true
                }
            },
        )
        stream = streamClient
        streamClient.start()
    }

    /** runtime 事件：任务列表去抖刷新 */
    private fun handleSideEvents(payload: JsonObject) {
        val type = (payload["type"] as? JsonPrimitive)?.contentOrNull ?: return
        if (type != "runtime.event") return
        val event = (payload["properties"] as? JsonObject)?.get("event") as? JsonObject ?: return
        val eventType = (event["type"] as? JsonPrimitive)?.contentOrNull ?: return
        if (!eventType.startsWith("task.") && !eventType.startsWith("step.") && !eventType.startsWith("plan.")) return
        if (taskRefreshJob?.isActive == true) return
        taskRefreshJob = viewModelScope.launch {
            delay(300)
            refreshTasks()
        }
    }

    // ---- 数据刷新 ----

    private fun <T> decodeList(element: kotlinx.serialization.json.JsonElement?, serializer: kotlinx.serialization.KSerializer<T>): List<T> =
        (element as? JsonArray)?.mapNotNull { item ->
            runCatching { Models.json.decodeFromString(serializer, item.toString()) }.getOrNull()
        }.orEmpty()

    // ---- 乐观回显:发送的即时气泡,引擎回执到达后移除 ----

    private val _localEchoes = MutableStateFlow<Map<String, List<com.hsong.liancode.mobile.domain.Message>>>(emptyMap())
    val localEchoes: StateFlow<Map<String, List<com.hsong.liancode.mobile.domain.Message>>> = _localEchoes

    private fun addEcho(sessionId: String, text: String) {
        val echo = com.hsong.liancode.mobile.domain.Message(
            info = com.hsong.liancode.mobile.domain.MessageInfo(
                id = "local_${System.currentTimeMillis()}",
                sessionID = sessionId,
                role = "user",
                time = com.hsong.liancode.mobile.domain.SessionTime(created = System.currentTimeMillis()),
            ),
            parts = listOf(com.hsong.liancode.mobile.domain.Part.Text(text = text)),
        )
        _localEchoes.value = _localEchoes.value + (sessionId to ((_localEchoes.value[sessionId] ?: emptyList()) + echo))
    }

    /** 引擎的 user 消息回执到达 → 该会话的本地回显全部退场 */
    private fun clearEchoOnUserMessage(payload: JsonObject) {
        val type = (payload["type"] as? JsonPrimitive)?.contentOrNull ?: return
        if (type != "engine.event") return
        val event = (payload["properties"] as? JsonObject)?.get("event") as? JsonObject ?: return
        if ((event["type"] as? JsonPrimitive)?.contentOrNull != "message.updated") return
        val p = (event["properties"] as? JsonObject) ?: return
        if ((p["info"] as? JsonObject)?.get("role")?.let { (it as? JsonPrimitive)?.contentOrNull } != "user") return
        val sessionId = (p["sessionID"] as? JsonPrimitive)?.contentOrNull ?: return
        if (_localEchoes.value[sessionId].isNullOrEmpty()) return
        _localEchoes.value = _localEchoes.value - sessionId
    }

    fun refreshProjects() {
        val client = api ?: return
        viewModelScope.launch {
            when (val result = client.projects()) {
                is ApiResult.Success -> {
                    val list = decodeList(result.body["projects"] as? JsonArray, ProjectRecord.serializer())
                    _projects.value = list
                    if (_projectId.value == null) _projectId.value = list.firstOrNull()?.id
                    // 会话列表的拉取策略由 allSessionsMode 决定,这里不再强制按项目拉
                }

                else -> Unit
            }
        }
    }

    fun refreshSessions(targetProjectId: String? = if (_allSessionsMode.value) null else _projectId.value) {
        val client = api ?: return
        viewModelScope.launch {
            when (val result = client.sessions(targetProjectId)) {
                is ApiResult.Success -> {
                    _sessions.value = decodeList(result.body["sessions"] as? JsonArray, SessionInfo.serializer())
                    if (targetProjectId != null) _projectId.value = targetProjectId
                }

                else -> Unit
            }
        }
    }

    fun setAllSessionsMode(all: Boolean) {
        _allSessionsMode.value = all
        refreshSessions(if (all) null else _projectId.value)
    }

    fun selectProject(projectId: String) {
        _allSessionsMode.value = false
        _projectId.value = projectId
        _sessionId.value = null
        refreshSessions(projectId)
    }

    /** 打开会话;其所属项目未知(未注册目录)时传 null,由桌面端按会话自动定位 */
    fun selectSession(id: String, projectHint: String?) {
        _sessionId.value = id
        if (projectHint != null) _projectId.value = projectHint
        loadMessages(id)
    }

    private val _historyError = MutableStateFlow<String?>(null)
    val historyError: StateFlow<String?> = _historyError

    fun retryLoadMessages() {
        val sid = _sessionId.value ?: return
        _historyError.value = null
        loadMessages(sid)
    }

    private fun loadMessages(sessionId: String) {
        val client = api ?: return
        val pid = _projectId.value
        viewModelScope.launch {
            when (val result = client.messages(sessionId, pid)) {
                is ApiResult.Success -> {
                    _historyError.value = null
                    val raw = result.body["data"] as? JsonArray
                    val list = raw?.mapNotNull { element ->
                        runCatching { PartParser.parseMessage(element) }.getOrNull()
                    }.orEmpty()
                    if (raw != null && raw.isNotEmpty() && list.isEmpty()) {
                        // 全部解析失败:形状不兼容时显式暴露而不是静默空白
                        _historyError.value = "消息解析失败(收到 ${raw.size} 条),请反馈日志"
                        return@launch
                    }
                    engine.replaceMessages(sessionId, list)
                    // 历史为准:本地回显退场
                    if (_localEchoes.value.containsKey(sessionId)) {
                        _localEchoes.value = _localEchoes.value - sessionId
                    }
                }

                is ApiResult.Failure -> _historyError.value = "历史加载失败:${result.message}"
            }
        }
    }

    fun newSession(title: String? = null, onCreated: (String) -> Unit = {}) {
        val client = api ?: return
        val pid = _projectId.value ?: return
        viewModelScope.launch {
            when (val result = client.createSession(pid, title)) {
                is ApiResult.Success -> {
                    val id = ((result.body["data"] as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull
                    if (!id.isNullOrBlank()) {
                        _sessionId.value = id
                        refreshSessions(pid)
                        onCreated(id)
                    }
                }

                is ApiResult.Failure -> _notice.value = "创建会话失败：${result.message}"
            }
        }
    }

    fun send(text: String) {
        val client = api ?: return
        val sid = _sessionId.value
        if (sid == null) {
            val pid = _projectId.value ?: run { _notice.value = "请先选择项目"; return }
            newSession { created -> sendMessage(client, created, pid, text) }
        } else {
            // projectId 允许为空:桌面端按会话目录自动定位
            sendMessage(client, sid, _projectId.value, text)
        }
    }

    private fun sendMessage(client: DesktopApi, sessionId: String, pid: String?, text: String) {
        if (_sending.value) return
        _sending.value = true
        addEcho(sessionId, text)
        viewModelScope.launch {
            try {
                val model = _selectedModel.value
                when (val result = client.sendMessage(sessionId, pid, text, model?.providerId, model?.modelId, _agent.value)) {
                    is ApiResult.Success -> Unit
                    is ApiResult.Failure -> _notice.value = "发送失败：${result.message}"
                }
            } finally {
                _sending.value = false
            }
        }
    }

    fun abort() {
        val client = api ?: return
        val sid = _sessionId.value ?: return
        viewModelScope.launch { client.abort(sid, _projectId.value) }
    }

    fun replyPermission(permissionId: String, response: String) {
        val client = api ?: return
        val sid = _sessionId.value ?: return
        viewModelScope.launch { client.replyPermission(sid, permissionId, _projectId.value, response) }
    }

    fun refreshModels() {
        val client = api ?: return
        val pid = _projectId.value
        viewModelScope.launch {
            when (val result = client.models(pid)) {
                is ApiResult.Success -> {
                    // 引擎 /config/providers 的 data 可能是 {providers:[...]} 对象或直接数组
                    val dataElement = result.body["data"]
                    val providersJson: JsonArray? = when (dataElement) {
                        is JsonObject -> dataElement["providers"] as? JsonArray
                        is JsonArray -> dataElement
                        else -> null
                    }
                    val providers = decodeList(providersJson, Provider.serializer())
                    val connectedProvider = providers.firstOrNull { it.connected }?.id
                    val choices = providers.flatMap { provider ->
                        provider.models.map { (modelId, meta) ->
                            ModelChoice(
                                providerId = provider.id,
                                modelId = modelId,
                                label = meta.name ?: modelId,
                                connected = provider.connected,
                            )
                        }
                    }.sortedByDescending { it.providerId == connectedProvider }
                    _models.value = choices
                    if (_selectedModel.value == null) _selectedModel.value = choices.firstOrNull()
                }

                else -> Unit
            }
        }
    }

    fun selectModel(choice: ModelChoice) {
        _selectedModel.value = choice
    }

    fun refreshAgents() {
        val client = api ?: return
        val pid = _projectId.value
        viewModelScope.launch {
            when (val result = client.agents(pid)) {
                is ApiResult.Success -> {
                    val data = result.body["data"]
                    val array = data as? JsonArray
                        ?: (data as? JsonObject)?.get("agents") as? JsonArray
                    val list = array?.mapNotNull { element ->
                        (element as? JsonObject)?.get("name")?.let { (it as? JsonPrimitive)?.contentOrNull }
                    }.orEmpty()
                    _agents.value = list
                    if (_agent.value == null) _agent.value = list.firstOrNull()
                }

                else -> Unit
            }
        }
    }

    fun selectAgent(name: String?) {
        _agent.value = name
    }

    fun refreshTasks() {
        val client = api ?: return
        viewModelScope.launch {
            when (val result = client.tasks()) {
                is ApiResult.Success -> {
                    val list = decodeList(result.body["tasks"], TaskRecord.serializer())
                    _tasks.value = list.sortedByDescending { it.updatedAt }
                }

                else -> Unit
            }
        }
    }

    fun decideTask(taskId: String, approve: Boolean, permissionId: String? = null) {
        val client = api ?: return
        viewModelScope.launch {
            when (val result = client.decideTask(taskId, if (approve) "approve" else "reject", permissionId)) {
                is ApiResult.Success -> {
                    _notice.value = if (approve) "已批准任务" else "已拒绝任务"
                    refreshTasks()
                }

                is ApiResult.Failure -> _notice.value = "操作失败：${result.message}"
            }
        }
    }

    fun clearNotice() {
        _notice.value = null
    }

    fun startDiscovery() = discovery.start()

    fun stopDiscovery() = discovery.stop()
}

package com.hsong.liancode.mobile.ui

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.hsong.liancode.mobile.data.ApiResult
import com.hsong.liancode.mobile.data.DesktopApi
import com.hsong.liancode.mobile.data.EventStreamClient
import com.hsong.liancode.mobile.data.Https
import com.hsong.liancode.mobile.data.NsdDiscovery
import com.hsong.liancode.mobile.data.PairingStore
import com.hsong.liancode.mobile.data.PairedDesktop
import com.hsong.liancode.mobile.domain.DesktopInfo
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
import java.net.Inet4Address
import java.net.NetworkInterface

enum class ConnectionState { DISCONNECTED, CONNECTING, CONNECTED, ERROR }

data class ModelChoice(val providerId: String, val modelId: String, val label: String, val connected: Boolean)

private data class Endpoint(val host: String, val port: Int)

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

    /** 正在提交审批的任务 id：卡片据此显示“提交中”，失败后自动复位 */
    private val _decidingTask = MutableStateFlow<String?>(null)
    val decidingTask: StateFlow<String?> = _decidingTask

    private val _models = MutableStateFlow<List<ModelChoice>>(emptyList())
    val models: StateFlow<List<ModelChoice>> = _models

    private val _selectedModel = MutableStateFlow<ModelChoice?>(null)
    val selectedModel: StateFlow<ModelChoice?> = _selectedModel

    private val _agents = MutableStateFlow<List<String>>(emptyList())
    val agents: StateFlow<List<String>> = _agents

    private val _agent = MutableStateFlow<String?>(null)
    val agent: StateFlow<String?> = _agent

    /** /mobile/info 的 scope 是否授予审批动作：false 时手机端只读，不展示可点击的审批按钮 */
    private val _canApprove = MutableStateFlow(false)
    val canApprove: StateFlow<Boolean> = _canApprove

    /** 当前实际连通的地址；usedRemote=true 表示走的是组网地址 */
    private val _activeHost = MutableStateFlow<String?>(null)
    val activeHost: StateFlow<String?> = _activeHost
    private val _usingRemote = MutableStateFlow(false)
    val usingRemote: StateFlow<Boolean> = _usingRemote

    private var api: DesktopApi? = null
    private var stream: EventStreamClient? = null
    private var taskRefreshJob: Job? = null
    /** 原始配对信息（保留局域网主地址 + 远程地址），用于网络切换时重新择路 */
    private var pairedDesktop: PairedDesktop? = null
    private var probing = false

    private val connectivityManager: ConnectivityManager? by lazy {
        getApplication<Application>().getSystemService(ConnectivityManager::class.java)
    }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            onForeground()
        }
    }

    init {
        store.lastDesktop()?.let { candidate ->
            val token = store.tokenFor(candidate.id)
            if (token != null) connect(candidate.copy(token = token), silent = true)
        }
        runCatching { connectivityManager?.registerDefaultNetworkCallback(networkCallback) }
    }

    override fun onCleared() {
        runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
        discovery.stop()
        super.onCleared()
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
        pairedDesktop = desktop
        _desktop.value = desktop
        _connection.value = ConnectionState.CONNECTING
        viewModelScope.launch {
            // 在家优先局域网，在外优先组网地址
            val candidates = orderedEndpoints(desktop)
            var lastFailure: ApiResult.Failure? = null
            for (endpoint in candidates) {
                val client = DesktopApi(
                    Https.pinned(endpoint.host, fingerprint, sse = false),
                    endpoint.host,
                    endpoint.port,
                    store.deviceId,
                    desktop.token,
                )
                when (val result = client.info()) {
                    is ApiResult.Success -> {
                        store.saveToken(desktop.id, desktop.token)
                        store.saveLastDesktop(desktop)
                        switchTo(desktop, endpoint, client, result.body)
                        if (!silent) _notice.value = "已连接 ${desktop.name}"
                        return@launch
                    }

                    is ApiResult.Failure -> {
                        lastFailure = result
                        // 凭据/授权问题换地址也没用，直接结束
                        if (result.code == 401 || result.code == 403) break
                    }
                }
            }
            api = null
            pairedDesktop = null
            _desktop.value = null
            _canApprove.value = false
            _activeHost.value = null
            _usingRemote.value = false
            _connection.value = ConnectionState.ERROR
            _notice.value = when (lastFailure?.code) {
                401 -> "配对凭据已失效，请重新配对"
                403 -> "设备授权不足，请重新配对"
                else -> "连接失败：${lastFailure?.message ?: "无法连接电脑"}"
            }
        }
    }

    /** 切到已确认可用的地址；保持 CONNECTED 状态，避免界面闪回连接页 */
    private fun switchTo(desktop: PairedDesktop, endpoint: Endpoint, client: DesktopApi, body: JsonObject) {
        stream?.stop()
        stream = null
        api = client
        pairedDesktop = desktop
        _desktop.value = desktop
        _activeHost.value = "${endpoint.host}:${endpoint.port}"
        _usingRemote.value = endpoint.host != desktop.host || endpoint.port != desktop.port
        val info = runCatching {
            Models.json.decodeFromString(DesktopInfo.serializer(), body.toString())
        }.getOrNull()
        _canApprove.value = info?.scope?.actions?.contains("approve") == true
        _connection.value = ConnectionState.CONNECTED
        startStream()
        refreshProjects()
        // 默认"全部会话"模式:跨项目拉全量;项目模式则按当前项目拉
        refreshSessions()
        refreshModels()
        refreshAgents()
        refreshTasks()
    }

    private fun isOnWifi(): Boolean {
        val manager = connectivityManager ?: return false
        val capabilities = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
        return capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    }

    /** 主地址 + 组网备用地址；按当前网络决定先后顺序，去重 */
    private fun orderedEndpoints(desktop: PairedDesktop): List<Endpoint> {
        val primary = Endpoint(desktop.host, desktop.port)
        val remote = desktop.remoteHost?.takeIf { it.isNotBlank() }?.let {
            Endpoint(it, desktop.remotePort ?: desktop.port)
        }
        if (remote == null || remote == primary) return listOf(primary)
        return (if (prefersLan(desktop.host)) listOf(primary, remote) else listOf(remote, primary)).distinct()
    }

    /** 只在“手机确实处在电脑同一 /24 网段”时才优先局域网，避免在别家 WiFi 上白等超时 */
    private fun prefersLan(host: String): Boolean {
        if (!isOnWifi()) return false
        val ipv4 = Regex("^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$")
        if (!ipv4.matches(host)) return true
        return localSubnets().contains(host.substringBeforeLast('.'))
    }

    private fun localSubnets(): Set<String> = runCatching {
        NetworkInterface.getNetworkInterfaces().toList()
            .flatMap { it.inetAddresses.toList() }
            .filterIsInstance<Inet4Address>()
            .filterNot { it.isLoopbackAddress || it.isLinkLocalAddress }
            .mapNotNull { it.hostAddress?.substringBeforeLast('.') }
            .toSet()
    }.getOrDefault(emptySet())

    /** App 回到前台或 SSE 连续失败时，尝试切到当前网络更合适的地址 */
    fun onForeground() {
        if (_connection.value != ConnectionState.CONNECTED) return
        val paired = pairedDesktop ?: return
        val preferred = orderedEndpoints(paired).firstOrNull() ?: return
        val current = api?.let { Endpoint(it.host, it.port) }
        if (!engine.state.value.connected || preferred != current) probeAlternateEndpoint()
    }

    private fun probeAlternateEndpoint() {
        if (probing) return
        probing = true
        viewModelScope.launch {
            try {
                val paired = pairedDesktop ?: return@launch
                val fingerprint = paired.certificateSha256 ?: return@launch
                if (paired.remoteHost.isNullOrBlank()) return@launch
                val current = api?.let { Endpoint(it.host, it.port) }
                val candidates = orderedEndpoints(paired).filter { it != current }
                for (candidate in candidates) {
                    val client = DesktopApi(
                        Https.pinned(candidate.host, fingerprint, sse = false),
                        candidate.host,
                        candidate.port,
                        store.deviceId,
                        paired.token,
                    )
                    val result = client.info()
                    if (result is ApiResult.Success) {
                        switchTo(paired, candidate, client, result.body)
                        return@launch
                    }
                }
            } finally {
                probing = false
            }
        }
    }

    /**
     * 发起配对：host:port + 配对码（pairId 来自二维码或发现条目）。
     * certificateSha256 来自 v2 二维码或 mDNS TXT；缺失时拒绝配对。
     */
    fun pairWith(
        host: String,
        port: Int,
        remoteHost: String?,
        remotePort: Int?,
        pairId: String?,
        code: String,
        name: String,
        certificateSha256: String?,
    ) {
        if (certificateSha256.isNullOrBlank()) {
            _connection.value = ConnectionState.ERROR
            _notice.value = "缺少桌面端证书指纹，请通过扫码或局域网发现进行配对"
            return
        }
        _connection.value = ConnectionState.CONNECTING
        viewModelScope.launch {
            val primary = Endpoint(host, port)
            val remote = remoteHost?.takeIf { it.isNotBlank() }?.let { Endpoint(it, remotePort ?: port) }
            val candidates = when {
                remote == null || remote == primary -> listOf(primary)
                prefersLan(host) -> listOf(primary, remote)
                else -> listOf(remote, primary)
            }
            var lastFailure: ApiResult.Failure? = null
            for (endpoint in candidates) {
                val result = DesktopApi.pair(
                    endpoint.host,
                    endpoint.port,
                    pairId.orEmpty(),
                    code,
                    store.deviceId,
                    store.deviceName,
                    certificateSha256,
                )
                when (result) {
                    is ApiResult.Success -> {
                        val token = (result.body["token"] as? JsonPrimitive)?.contentOrNull
                        val deviceId = (result.body["deviceId"] as? JsonPrimitive)?.contentOrNull ?: store.deviceId
                        if (token.isNullOrBlank()) {
                            _connection.value = ConnectionState.ERROR
                            _notice.value = "配对响应缺少 token"
                            return@launch
                        }
                        val normalizedRemoteHost = remoteHost?.takeIf { it.isNotBlank() }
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
                                remoteHost = normalizedRemoteHost,
                                remotePort = if (normalizedRemoteHost != null) remotePort ?: port else null,
                            ),
                        )
                        return@launch
                    }

                    is ApiResult.Failure -> {
                        lastFailure = result
                        // 配对码错误/过期换地址也没用
                        if (result.code == 401 || result.code == 403) break
                    }
                }
            }
            _connection.value = ConnectionState.ERROR
            _notice.value = when (lastFailure?.code) {
                403 -> "配对码不正确或已过期"
                else -> "配对失败：${lastFailure?.message ?: "无法连接电脑"}"
            }
        }
    }

    fun disconnect(clearState: Boolean = false) {
        stream?.stop()
        stream = null
        api = null
        pairedDesktop = null
        _canApprove.value = false
        _usingRemote.value = false
        _activeHost.value = null
        if (clearState) {
            engine.reset()
            _sessions.value = emptyList()
            _sessionId.value = null
            _projects.value = emptyList()
            _tasks.value = emptyList()
            _decidingTask.value = null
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
            onAuthFailure = { status -> handleStreamAuthFailure(status) },
            onRepeatedFailure = { probeAlternateEndpoint() },
        )
        stream = streamClient
        streamClient.start()
    }

    /** 设备被电脑端撤销或授权失效：停止重连，清掉本地凭据并回到连接页 */
    private fun handleStreamAuthFailure(status: Int) {
        val current = _desktop.value
        disconnect(clearState = true)
        if (current != null) store.forgetDesktop(current.id)
        _desktop.value = null
        _connection.value = ConnectionState.ERROR
        _notice.value = if (status == 401) {
            "配对凭据已失效，请重新配对"
        } else {
            "设备授权不足，请在电脑端检查远程访问权限后重新配对"
        }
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
        viewModelScope.launch {
            when (val result = client.replyPermission(sid, permissionId, _projectId.value, response)) {
                is ApiResult.Success -> Unit
                is ApiResult.Failure -> _notice.value = approvalErrorMessage(result)
            }
        }
    }

    /** 审批类失败统一翻译成可读提示（常见于电脑端未开审批或设备未获授权） */
    private fun approvalErrorMessage(result: ApiResult.Failure): String = when (result.errorCode) {
        "REMOTE_APPROVALS_DISABLED" -> "电脑端未开启远程审批，无法在手机上审批"
        "DEVICE_SCOPE_DENIED" -> "当前设备没有审批权限，请在电脑端重新配对并开启远程审批"
        else -> if (result.code == 403) "审批被拒绝：${result.message}" else "操作失败：${result.message}"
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
        if (_decidingTask.value != null) return
        _decidingTask.value = taskId
        viewModelScope.launch {
            try {
                when (val result = client.decideTask(taskId, if (approve) "approve" else "reject", permissionId)) {
                    is ApiResult.Success -> {
                        _notice.value = if (approve) "已批准任务" else "已拒绝任务"
                        refreshTasks()
                    }

                    is ApiResult.Failure -> _notice.value = approvalErrorMessage(result)
                }
            } finally {
                if (_decidingTask.value == taskId) _decidingTask.value = null
            }
        }
    }

    fun clearNotice() {
        _notice.value = null
    }

    fun startDiscovery() = discovery.start()

    fun stopDiscovery() = discovery.stop()
}

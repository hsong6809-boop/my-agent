package com.hsong.liancode.mobile.data

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** mDNS 发现的桌面端条目（TXT v2 携带 scheme 与证书指纹） */
data class DiscoveredDesktop(
    val serviceName: String,
    val host: String,
    val port: Int,
    val scheme: String? = null,
    val certificateSha256: String? = null,
    /** 桌面端配置的远程/组网地址（Tailscale 等），首次在局域网配对时一并保存 */
    val remoteHost: String? = null,
    val remotePort: Int? = null,
)

/**
 * 局域网自动发现：NsdManager 浏览桌面端广播的 _liancode._tcp 服务。
 */
class NsdDiscovery(context: Context) {
    private val nsdManager = context.applicationContext.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val _services = MutableStateFlow<List<DiscoveredDesktop>>(emptyList())
    val services: StateFlow<List<DiscoveredDesktop>> = _services

    private val discovered = mutableMapOf<String, DiscoveredDesktop>()
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var stopped = true
    private var retryAttempt = 0

    fun start() {
        if (!stopped) return
        stopped = false
        retryAttempt = 0
        beginDiscovery()
    }

    /**
     * NsdManager 的发现会随网络切换失效，失败后按 1s/2s/…/5s 退避重试，
     * 避免切 WiFi 后必须退出页面才能重新发现。
     */
    private fun beginDiscovery() {
        if (stopped || discoveryListener != null) return
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {
                retryAttempt = 0
            }

            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                discoveryListener = null
                scheduleRetry()
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                discoveryListener = null
                scheduleRetry()
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (stopped || !isLianCodeServiceName(serviceInfo.serviceName)) return
                nsdManager.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
                    override fun onServiceResolved(info: NsdServiceInfo) {
                        // 只接受 IPv4：IPv6 链路本地地址（fe80::%wlan0）拼进 URL 非法；桌面端 mDNS 通常同时有 IPv4
                        val address = info.host
                        val host = (address as? java.net.Inet4Address)?.hostAddress ?: return
                        fun txt(key: String): String? =
                            info.attributes[key]?.toString(Charsets.UTF_8)?.trim()?.takeIf { it.isNotEmpty() }
                        val altPort = txt("altPort")?.toIntOrNull()?.takeIf { it in 1..65535 }
                        val altHost = txt("altHost")?.takeIf { isValidHostName(it) }
                        val entry = DiscoveredDesktop(
                            serviceName = info.serviceName,
                            host = host,
                            port = info.port,
                            scheme = txt("scheme"),
                            certificateSha256 = txt("fp"),
                            remoteHost = altHost,
                            remotePort = if (altHost != null) altPort else null,
                        )
                        synchronized(discovered) { discovered[info.serviceName] = entry }
                        _services.value = synchronized(discovered) { discovered.values.toList() }
                    }
                })
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                synchronized(discovered) { discovered.remove(serviceInfo.serviceName) }
                _services.value = synchronized(discovered) { discovered.values.toList() }
            }
        }
        discoveryListener = listener
        try {
            nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: Exception) {
            discoveryListener = null
            scheduleRetry()
        }
    }

    private fun scheduleRetry() {
        if (stopped) return
        retryAttempt += 1
        val delayMs = (1000L * retryAttempt).coerceAtMost(5000L)
        mainHandler.postDelayed({
            if (!stopped && discoveryListener == null) beginDiscovery()
        }, delayMs)
    }

    fun stop() {
        stopped = true
        retryAttempt = 0
        mainHandler.removeCallbacksAndMessages(null)
        discoveryListener?.let { runCatching { nsdManager.stopServiceDiscovery(it) } }
        discoveryListener = null
        synchronized(discovered) { discovered.clear() }
        _services.value = emptyList()
    }

    companion object {
        const val SERVICE_TYPE = "_liancode._tcp."
    }
}

/**
 * 桌面端二维码/深链解析（v2）：liancode://pair?v=2&host=..&port=..&name=..&id=..&scheme=https&fp=..
 *
 * v2 安全规则：必须 scheme=https、携带证书 SPKI SHA-256 指纹，且 host/port 合法；
 * 旧 v1 二维码（明文 HTTP、无指纹）和 scheme != https 的一律拒绝，不接受任何降级。
 * host 只接受 IPv4 或合法 DNS 名（深链是外部导出入口，输入不可信，非法值会导致 URL 构造抛异常）。
 */
object QrParser {
    fun parse(raw: String): QrPairPayload? {
        if (!raw.startsWith("liancode://pair")) return null
        val query = raw.substringAfter("?", "")
        if (query.isEmpty()) return null
        val params = mutableMapOf<String, String>()
        for (segment in query.split("&")) {
            if (segment.isEmpty()) continue
            val parts = segment.split("=", limit = 2)
            if (parts.size != 2) return null
            // 任一参数编码非法即整体拒绝（深链是外部可触发入口，不接受半损坏输入）
            val decoded = runCatching { java.net.URLDecoder.decode(parts[1], "UTF-8") }.getOrNull() ?: return null
            params[parts[0]] = decoded
        }
        val host = params["host"]?.trim() ?: return null
        if (!isValidHostName(host)) return null
        val port = params["port"]?.toIntOrNull() ?: return null
        if (port !in 1..65535) return null
        val pairId = params["id"] ?: return null
        if (params["v"] != "2") return null
        if (params["scheme"] != "https") return null
        val fingerprint = params["fp"]?.takeIf { it.isNotBlank() } ?: return null
        // 可选备用地址（组网地址）：给了就必须合法，避免半损坏链接被静默接受
        val altHost = params["altHost"]?.trim()?.takeIf { it.isNotEmpty() }?.let { value ->
            if (!isValidHostName(value)) return null
            value
        }
        val altPort = params["altPort"]?.toIntOrNull()?.let { value ->
            if (value !in 1..65535) return null
            value
        }
        if (altHost != null && altPort == null) return null
        val remoteEndpoint = altHost?.let { hostValue ->
            val portValue = altPort!!
            if (hostValue == host && portValue == port) null else hostValue to portValue
        }
        return QrPairPayload(
            host = host,
            port = port,
            name = params["name"] ?: "",
            pairId = pairId,
            version = "2",
            certificateSha256 = fingerprint,
            remoteHost = remoteEndpoint?.first,
            remotePort = remoteEndpoint?.second,
        )
    }
}

data class QrPairPayload(
    val host: String,
    val port: Int,
    val name: String,
    val pairId: String,
    val version: String,
    val certificateSha256: String,
    val remoteHost: String? = null,
    val remotePort: Int? = null,
)

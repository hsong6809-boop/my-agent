package com.hsong.liancode.mobile.data

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.callbackFlow

/** mDNS 发现的桌面端条目（TXT v2 携带 scheme 与证书指纹） */
data class DiscoveredDesktop(
    val serviceName: String,
    val host: String,
    val port: Int,
    val scheme: String? = null,
    val certificateSha256: String? = null,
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

    fun start() {
        if (discoveryListener != null) return
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                discoveryListener = null
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                discoveryListener = null
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!serviceInfo.serviceName.startsWith("lian code")) return
                nsdManager.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
                    override fun onServiceResolved(info: NsdServiceInfo) {
                        // 只接受 IPv4：IPv6 链路本地地址（fe80::%wlan0）拼进 URL 非法；桌面端 mDNS 通常同时有 IPv4
                        val address = info.host
                        val host = (address as? java.net.Inet4Address)?.hostAddress ?: return
                        fun txt(key: String): String? =
                            info.attributes[key]?.toString(Charsets.UTF_8)?.trim()?.takeIf { it.isNotEmpty() }
                        val entry = DiscoveredDesktop(
                            serviceName = info.serviceName,
                            host = host,
                            port = info.port,
                            scheme = txt("scheme"),
                            certificateSha256 = txt("fp"),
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
        nsdManager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
    }

    fun stop() {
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
    private val HOST_PATTERN = Regex("^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$")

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
        if (host.isEmpty() || host.length > 253 || !HOST_PATTERN.matches(host)) return null
        val port = params["port"]?.toIntOrNull() ?: return null
        if (port !in 1..65535) return null
        val pairId = params["id"] ?: return null
        if (params["v"] != "2") return null
        if (params["scheme"] != "https") return null
        val fingerprint = params["fp"]?.takeIf { it.isNotBlank() } ?: return null
        return QrPairPayload(
            host = host,
            port = port,
            name = params["name"] ?: "",
            pairId = pairId,
            version = "2",
            certificateSha256 = fingerprint,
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
)

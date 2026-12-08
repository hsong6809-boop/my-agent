package com.hsong.liancode.mobile.data

/**
 * 桌面端 mDNS 实例名形如 "Lian code @ HOSTNAME"（见 mdns-advertiser.js）。
 * NsdManager 返回的是广播时的原始大小写，过滤时必须忽略大小写，
 * 否则 "Lian code ..." 与 "lian code" 的大小写差异会让局域网发现始终为空。
 */
fun isLianCodeServiceName(serviceName: String): Boolean =
    serviceName.trim().startsWith("lian code", ignoreCase = true)

// IPv4 或 DNS 名；与桌面端 remote-host.js 的校验保持一致
private val HOST_PATTERN = Regex("^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$")

fun isValidHostName(host: String): Boolean =
    host.isNotEmpty() && host.length <= 253 && HOST_PATTERN.matches(host)

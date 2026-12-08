package com.hsong.liancode.mobile.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * v2 配对安全策略的纯 JVM 测试：
 * - 二维码必须 v2 + https + 证书指纹；v1 / http / 缺指纹 / 乱码一律拒绝
 * - SPKI 指纹 base64url → CertificatePinner 标准 base64 pin 的转换
 */
class SecurityPolicyTest {

    private fun v2Qr(
        fp: String = "AAECAwQFBgcICQ",
        scheme: String = "https",
        version: String = "2",
        host: String = "192.168.1.10",
        port: String = "48215",
    ) = "liancode://pair?v=$version&host=$host&port=$port&name=DESKTOP&id=pair123&scheme=$scheme&fp=$fp"

    // ---- QrParser ----

    @Test
    fun `v2 二维码解析出指纹与端点`() {
        val payload = QrParser.parse(v2Qr())!!
        assertEquals("192.168.1.10", payload.host)
        assertEquals(48215, payload.port)
        assertEquals("pair123", payload.pairId)
        assertEquals("DESKTOP", payload.name)
        assertEquals("2", payload.version)
        assertEquals("AAECAwQFBgcICQ", payload.certificateSha256)
    }

    @Test
    fun `二维码参数顺序无关且 name 可编码`() {
        val raw = "liancode://pair?fp=AAECAwQFBgcICQ&scheme=https&v=2&host=10.0.2.2&port=1&name=%E6%88%91%E7%9A%84%E7%94%B5%E8%84%91&id=x1"
        val payload = QrParser.parse(raw)!!
        assertEquals("我的电脑", payload.name)
        assertEquals("AAECAwQFBgcICQ", payload.certificateSha256)
    }

    @Test
    fun `拒绝 http scheme`() {
        assertNull(QrParser.parse(v2Qr(scheme = "http")))
    }

    @Test
    fun `拒绝缺失指纹`() {
        assertNull(QrParser.parse("liancode://pair?v=2&host=192.168.1.10&port=1&name=n&id=p&scheme=https"))
    }

    @Test
    fun `拒绝空白指纹`() {
        assertNull(QrParser.parse(v2Qr(fp = "")))
        assertNull(QrParser.parse(v2Qr(fp = "   ")))
    }

    @Test
    fun `拒绝旧版 v1 二维码（明文 HTTP 时代）`() {
        assertNull(QrParser.parse("liancode://pair?v=1&host=192.168.1.10&port=1&name=n&id=p"))
        assertNull(QrParser.parse("liancode://pair?host=192.168.1.10&port=1&name=n&id=p"))
    }

    @Test
    fun `解析远程组网备用地址`() {
        val raw = "liancode://pair?v=2&host=192.168.1.10&port=48215&altHost=100.101.102.103&altPort=48215&name=PC&id=p&scheme=https&fp=AAECAwQFBgcICQ"
        val payload = QrParser.parse(raw)!!
        assertEquals("100.101.102.103", payload.remoteHost)
        assertEquals(48215, payload.remotePort)
    }

    @Test
    fun `远程备用地址非法时拒绝整条链接`() {
        assertNull(QrParser.parse(v2Qr().replace("&name=", "&altHost=bad host&altPort=1&name=")))
        assertNull(QrParser.parse(v2Qr().replace("&name=", "&altHost=100.1.1.1&altPort=0&name=")))
        assertNull(QrParser.parse(v2Qr().replace("&name=", "&altHost=100.1.1.1&name=")))
    }

    @Test
    fun `拒绝非配对链接与缺字段`() {
        assertNull(QrParser.parse("https://example.com/pair"))
        assertNull(QrParser.parse("liancode://pair"))
        assertNull(QrParser.parse("liancode://pair?v=2&scheme=https&fp=abc"))
        assertNull(QrParser.parse("liancode://pair?v=2&host=h&port=abc&scheme=https&fp=abc&id=i"))
    }

    @Test
    fun `拒绝非法端口（0 负数 超范围）`() {
        assertNull(QrParser.parse(v2Qr().replace("port=48215", "port=0")))
        assertNull(QrParser.parse(v2Qr().replace("port=48215", "port=-1")))
        assertNull(QrParser.parse(v2Qr().replace("port=48215", "port=65536")))
        assertNull(QrParser.parse(v2Qr().replace("port=48215", "port=99999999999999999999")))
    }

    @Test
    fun `拒绝非法 host（空白 控制字符 超长）`() {
        assertNull(QrParser.parse(v2Qr(host = "")))
        assertNull(QrParser.parse(v2Qr(host = "bad host")))
        assertNull(QrParser.parse(v2Qr(host = "evil%0Ahost")))
        assertNull(QrParser.parse(v2Qr(host = "a".repeat(300))))
        assertNull(QrParser.parse(v2Qr(host = "-leading.dash")))
        assertNull(QrParser.parse(v2Qr(host = "under_score.lan")))
    }

    @Test
    fun `畸形 URL 编码不崩溃，按缺字段拒绝`() {
        assertNull(QrParser.parse("liancode://pair?v=2&host=h&port=1&name=%ZZ&id=i&scheme=https&fp=abc"))
        assertNull(QrParser.parse("liancode://pair?v=2&host=h&port=1&name=n&id=i&scheme=https&fp=%ZZ"))
    }

    // ---- Https.certificatePin ----

    @Test
    fun `base64url 指纹转换为标准 base64 pin`() {
        // base64url "AAECAwQFBgcICQ" == base64 "AAECAwQFBgcICQ=="（8 字节序列 0x00..0x08）
        val pin = Https.certificatePin("AAECAwQFBgcICQ")
        assertEquals("sha256/AAECAwQFBgcICQ==", pin)
    }

    @Test
    fun `url 安全字符正确还原`() {
        // "-_" (base64url) 应映射为 "+/" (base64)
        val raw = byteArrayOf((0xFB).toByte(), (0xEF).toByte(), (0xBE).toByte())
        val urlBase64 = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(raw)
        val pin = Https.certificatePin(urlBase64)
        assertEquals("sha256/" + java.util.Base64.getEncoder().encodeToString(raw), pin)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `空指纹拒绝构建 pin`() {
        Https.certificatePin("")
    }
}

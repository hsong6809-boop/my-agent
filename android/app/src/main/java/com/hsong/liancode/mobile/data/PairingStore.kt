package com.hsong.liancode.mobile.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.serialization.Serializable
import java.util.UUID

/**
 * 已配对的桌面端。token 与证书指纹（SPKI SHA-256）都属于敏感凭据，
 * 整条记录只存 EncryptedSharedPreferences，绝不落普通 prefs。
 */
@Serializable
data class PairedDesktop(
    val id: String,
    val host: String,
    val port: Int,
    val name: String,
    val token: String,
    val pairedAt: Long,
    /** 桌面端证书 SPKI SHA-256（base64url）；v2 配对必须提供 */
    val certificateSha256: String? = null,
    /** 传输协议；v2 起仅支持 https */
    val scheme: String = "https",
    /** 远程/组网地址（Tailscale、ZeroTier 等）；在家走 host，在外走这里 */
    val remoteHost: String? = null,
    val remotePort: Int? = null,
)

/**
 * 配对信息持久化：
 * - 设备标识（首次生成 UUID）与桌面名存普通 prefs
 * - 已配对桌面记录（含 token 与证书指纹）存 EncryptedSharedPreferences（Android Keystore 主密钥）
 */
class PairingStore(context: Context) {
    private val appContext = context.applicationContext

    private val prefs: SharedPreferences =
        appContext.getSharedPreferences("lian_mobile_prefs", Context.MODE_PRIVATE)

    private val securePrefs: SharedPreferences by lazy {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            appContext,
            "lian_mobile_secure",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    val deviceId: String
        get() = prefs.getString(KEY_DEVICE_ID, null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString(KEY_DEVICE_ID, it).apply()
        }

    val deviceName: String
        get() = prefs.getString(KEY_DEVICE_NAME, null) ?: android.os.Build.MODEL.also {
            prefs.edit().putString(KEY_DEVICE_NAME, it).apply()
        }

    fun tokenFor(desktopId: String): String? = securePrefs.getString("$KEY_TOKEN_PREFIX$desktopId", null)

    fun saveToken(desktopId: String, token: String) {
        securePrefs.edit().putString("$KEY_TOKEN_PREFIX$desktopId", token).apply()
    }

    fun dropToken(desktopId: String) {
        securePrefs.edit().remove("$KEY_TOKEN_PREFIX$desktopId").apply()
    }

    /**
     * 最近使用的桌面端。历史版本把含 token 的 JSON 写在普通 prefs，
     * 这里读取时迁移进加密存储并清掉明文副本。
     */
    fun lastDesktop(): PairedDesktop? {
        securePrefs.getString(KEY_LAST_DESKTOP, null)?.let { raw ->
            return runCatching { json.decodeFromString(PairedDesktop.serializer(), raw) }.getOrNull()
        }
        val legacy = prefs.getString(KEY_LAST_DESKTOP, null) ?: return null
        val migrated = runCatching { json.decodeFromString(PairedDesktop.serializer(), legacy) }.getOrNull()
        prefs.edit().remove(KEY_LAST_DESKTOP).apply()
        if (migrated != null) {
            securePrefs.edit().putString(KEY_LAST_DESKTOP, json.encodeToString(PairedDesktop.serializer(), migrated)).apply()
        }
        return migrated
    }

    fun saveLastDesktop(desktop: PairedDesktop) {
        // 含 token 的记录只允许写入加密存储
        securePrefs.edit().putString(KEY_LAST_DESKTOP, json.encodeToString(PairedDesktop.serializer(), desktop)).apply()
    }

    fun forgetDesktop(desktopId: String) {
        securePrefs.edit().remove(KEY_LAST_DESKTOP).apply()
        prefs.edit().remove(KEY_LAST_DESKTOP).apply()
        dropToken(desktopId)
    }

    companion object {
        private val json = kotlinx.serialization.json.Json
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_LAST_DESKTOP = "last_desktop"
        private const val KEY_TOKEN_PREFIX = "token_"
    }
}

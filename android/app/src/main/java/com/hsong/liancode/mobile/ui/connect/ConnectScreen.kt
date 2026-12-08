package com.hsong.liancode.mobile.ui.connect

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.HelpOutline
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.data.QrParser
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.ConnectionState
import com.hsong.liancode.mobile.ui.components.BrandMark
import com.hsong.liancode.mobile.ui.components.PulsingDot
import com.hsong.liancode.mobile.ui.theme.BrandGradient

/** 待配对目标：扫码 / 局域网发现都归一到这个结构，走同一个配对码弹窗 */
private data class PairTarget(
    val host: String,
    val port: Int,
    val name: String,
    val pairId: String?,
    val fingerprint: String?,
    val remoteHost: String? = null,
    val remotePort: Int? = null,
)

private fun displayName(serviceName: String): String =
    serviceName.substringAfter("@", serviceName).trim().ifBlank { serviceName }

private fun android.content.Context.findActivity(): android.app.Activity? {
    var context: android.content.Context = this
    while (context is android.content.ContextWrapper) {
        if (context is android.app.Activity) return context
        context = context.baseContext
    }
    return null
}

/**
 * 连接屏：品牌头部 + 扫码主操作 + 局域网发现 + 连接帮助。
 * 发现条目点击即进入配对码输入，不再要求先“选它再手动点连接”。
 */
@Composable
fun ConnectScreen(
    onPairQr: (String) -> Unit,
    pendingPairQr: String?,
    dismissPairQr: () -> Unit,
) {
    val vm: AppViewModel = viewModel()
    val discovered by vm.discovery.services.collectAsState()
    val connection by vm.connection.collectAsState()
    val notice by vm.notice.collectAsState()

    var scanning by remember { mutableStateOf(false) }
    var target by remember { mutableStateOf<PairTarget?>(null) }
    var pasteError by remember { mutableStateOf<String?>(null) }
    val clipboard = LocalClipboardManager.current

    LaunchedEffect(Unit) { vm.startDiscovery() }
    DisposableEffect(Unit) { onDispose { vm.stopDiscovery() } }

    // 渐变头部延伸到状态栏，浅色主题下把状态栏图标切成白色，离开时恢复
    val view = LocalView.current
    DisposableEffect(view) {
        val window = view.context.findActivity()?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        val previous = controller?.isAppearanceLightStatusBars
        if (controller != null) controller.isAppearanceLightStatusBars = false
        onDispose {
            if (controller != null && previous != null) controller.isAppearanceLightStatusBars = previous
        }
    }

    // 扫码 / 深链 / 手动触发统一落到 target
    LaunchedEffect(pendingPairQr) {
        val raw = pendingPairQr ?: return@LaunchedEffect
        QrParser.parse(raw)?.let { payload ->
            target = PairTarget(
                host = payload.host,
                port = payload.port,
                name = payload.name.ifBlank { payload.host },
                pairId = payload.pairId,
                fingerprint = payload.certificateSha256,
                remoteHost = payload.remoteHost,
                remotePort = payload.remotePort,
            )
        }
    }

    if (scanning) {
        CameraScanScreen(
            onResult = { raw ->
                scanning = false
                onPairQr(raw)
            },
            onCancel = { scanning = false },
        )
        return
    }

    val busy = connection == ConnectionState.CONNECTING
    val error = notice?.takeIf { connection == ConnectionState.ERROR && target == null }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .verticalScroll(rememberScrollState())
            .imePadding(),
    ) {
        // ---- 品牌头部 ----
        Column(
            Modifier
                .fillMaxWidth()
                .background(Brush.linearGradient(BrandGradient))
                .statusBarsPadding()
                .padding(horizontal = 24.dp, vertical = 32.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                BrandMark(size = 54.dp, corner = 17.dp)
                Column {
                    Text("lian code", style = MaterialTheme.typography.headlineMedium, color = Color.White)
                    Text(
                        "链 · 手机遥控电脑 Agent",
                        style = MaterialTheme.typography.bodyMedium,
                        color = Color.White.copy(alpha = 0.88f),
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
            Text(
                "在同一 WiFi 下连接你的电脑，随时发消息、看执行过程、批准权限。任务与密钥都留在电脑上。",
                style = MaterialTheme.typography.bodySmall,
                color = Color.White.copy(alpha = 0.82f),
            )
            Spacer(Modifier.height(14.dp))
            FeatureLine(Icons.Filled.VerifiedUser, "证书指纹校验，拒绝陌生网络")
            FeatureLine(Icons.Filled.Computer, "推理与任务全部在电脑执行")
            FeatureLine(Icons.Filled.Lock, "会话数据不经过第三方服务器")
        }

        Column(
            Modifier.padding(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (busy) {
                Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceVariant) {
                    Row(
                        Modifier.fillMaxWidth().padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        PulsingDot(online = true)
                        Text("正在连接…", style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }

            error?.let { message ->
                Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.errorContainer) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            Icons.Filled.ErrorOutline,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            message,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            "知道了",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.clickable { vm.clearNotice() },
                        )
                    }
                }
            }

            // ---- 主操作：扫码 ----
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(MaterialTheme.shapes.large)
                    .background(Brush.linearGradient(BrandGradient))
                    .clickable(enabled = !busy) { scanning = true }
                    .padding(horizontal = 18.dp, vertical = 16.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    Box(
                        Modifier
                            .size(40.dp)
                            .background(Color.White.copy(alpha = 0.2f), RoundedCornerShape(12.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Filled.QrCodeScanner, contentDescription = null, tint = Color.White)
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            "扫描电脑上的二维码",
                            style = MaterialTheme.typography.labelLarge,
                            color = Color.White,
                        )
                        Text(
                            "自动携带地址与证书指纹，最稳妥",
                            style = MaterialTheme.typography.labelSmall,
                            color = Color.White.copy(alpha = 0.82f),
                        )
                    }
                }
            }

            // ---- 在外无法扫码：粘贴桌面端复制的配对链接 ----
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surface) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier
                                .size(38.dp)
                                .background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(11.dp)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Filled.ContentPaste,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text("粘贴配对链接", style = MaterialTheme.typography.bodyMedium)
                            Text(
                                "在外面没法扫码时，让电脑端复制发给你",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        TextButton(onClick = {
                            val raw = clipboard.getText()?.text?.trim()
                            if (raw == null || raw.isBlank()) {
                                pasteError = "剪贴板里没有内容"
                            } else if (QrParser.parse(raw) == null) {
                                pasteError = "剪贴板内容不是有效的配对链接"
                            } else {
                                onPairQr(raw)
                                pasteError = null
                            }
                        }) { Text("粘贴") }
                    }
                    pasteError?.let { message ->
                        Text(
                            message,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                }
            }

            // ---- 局域网发现 ----
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surface) {
                Column(Modifier.padding(16.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Filled.Wifi,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text("同一 WiFi 下的电脑", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                        IconButton(
                            onClick = {
                                vm.stopDiscovery()
                                vm.startDiscovery()
                            },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(
                                Icons.Filled.Refresh,
                                contentDescription = "重新搜索",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    if (discovered.isEmpty()) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            PulsingDot(online = true)
                            Text("正在搜索…", style = MaterialTheme.typography.bodyMedium)
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            "没看到电脑？确认电脑端已开启「远程访问 → 局域网」并点击「连接手机」。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            discovered.forEach { entry ->
                                DiscoveredRow(
                                    name = displayName(entry.serviceName),
                                    address = "${entry.host}:${entry.port}",
                                    onClick = {
                                        target = PairTarget(
                                            host = entry.host,
                                            port = entry.port,
                                            name = displayName(entry.serviceName),
                                            pairId = null,
                                            fingerprint = entry.certificateSha256,
                                            remoteHost = entry.remoteHost,
                                            remotePort = entry.remotePort,
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }

            // ---- 帮助 ----
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surface) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Filled.HelpOutline,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text("连接不上？", style = MaterialTheme.typography.titleSmall)
                    }
                    HelpLine("1. 手机和电脑连同一个 WiFi，避开访客网络 / AP 隔离。")
                    HelpLine("2. 电脑端：设置 → 远程访问 → 监听选「局域网」→ 单独应用设置。")
                    HelpLine("3. 点「连接手机」后扫二维码，或从上面的发现列表直接选择电脑。")
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }

    target?.let { current ->
        PairingCodeDialog(
            desktopName = "${current.name} · ${current.host}:${current.port}",
            busy = busy,
            error = notice,
            onConfirm = { code ->
                vm.clearNotice()
                vm.pairWith(
                    host = current.host,
                    port = current.port,
                    pairId = current.pairId,
                    code = code,
                    name = current.name,
                    certificateSha256 = current.fingerprint,
                    remoteHost = current.remoteHost,
                    remotePort = current.remotePort,
                )
            },
            onDismiss = {
                vm.clearNotice()
                target = null
                dismissPairQr()
            },
        )
    }
}

@Composable
private fun FeatureLine(icon: ImageVector, text: String) {
    Row(
        Modifier.padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(icon, contentDescription = null, tint = Color.White.copy(alpha = 0.9f), modifier = Modifier.size(14.dp))
        Text(
            text,
            style = MaterialTheme.typography.labelSmall,
            color = Color.White.copy(alpha = 0.82f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun DiscoveredRow(name: String, address: String, onClick: () -> Unit) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
        onClick = onClick,
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier
                    .size(38.dp)
                    .background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(11.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.Filled.Computer,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(19.dp),
                )
            }
            Column(Modifier.weight(1f)) {
                Text(
                    name,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    address,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Icon(
                Icons.Filled.ChevronRight,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun HelpLine(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

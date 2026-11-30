package com.hsong.liancode.mobile.ui.connect

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.data.QrParser
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.ConnectionState
import com.hsong.liancode.mobile.ui.components.PulsingDot
import com.hsong.liancode.mobile.ui.theme.BrandGradient

/**
 * 连接屏:品牌头部 + 扫码主操作 + 自动发现 + 手动输入,配对码弹窗收尾。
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

    var host by rememberSaveable { mutableStateOf("") }
    var port by rememberSaveable { mutableStateOf("") }
    // 从局域网发现条目带入的证书指纹；纯手动输入 IP 时为空，配对会被拒绝（v2 安全策略）
    var manualFingerprint by rememberSaveable { mutableStateOf<String?>(null) }
    var scanning by remember { mutableStateOf(false) }
    var manualTarget by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) { vm.startDiscovery() }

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

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .verticalScroll(rememberScrollState())
            .imePadding(),
    ) {
        // ---- 品牌头部(渐变) ----
        Column(
            Modifier
                .fillMaxWidth()
                .background(Brush.linearGradient(BrandGradient))
                .statusBarsPadding()
                .padding(horizontal = 24.dp, vertical = 36.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                Box(
                    Modifier
                        .size(52.dp)
                        .background(Color.White.copy(alpha = 0.18f), RoundedCornerShape(16.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("⛓️", style = MaterialTheme.typography.titleLarge)
                }
                Column {
                    Text("lian code", style = MaterialTheme.typography.headlineMedium, color = Color.White)
                    Text(
                        "链 · 手机遥控电脑 Agent",
                        style = MaterialTheme.typography.bodyMedium,
                        color = Color.White.copy(alpha = 0.85f),
                    )
                }
            }
            Spacer(Modifier.height(14.dp))
            Text(
                "在同一 WiFi 下连接你的电脑,随时发消息、看执行过程、批准权限。任务与密钥都留在电脑上。",
                style = MaterialTheme.typography.bodySmall,
                color = Color.White.copy(alpha = 0.8f),
            )
        }

        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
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

            // ---- 主操作:扫码配对 ----
            Surface(
                shape = MaterialTheme.shapes.large,
                color = MaterialTheme.colorScheme.primary,
                onClick = { scanning = true },
                enabled = !busy,
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                    Icon(Icons.Filled.QrCodeScanner, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary)
                    Spacer(Modifier.width(10.dp))
                    Text("扫描电脑上的二维码", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onPrimary)
                }
            }

            // ---- 自动发现 ----
            if (discovered.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Filled.MyLocation, contentDescription = null, modifier = Modifier.size(14.dp), tint = MaterialTheme.colorScheme.secondary)
                        Text("局域网发现", style = MaterialTheme.typography.titleSmall)
                    }
                    discovered.forEach { entry ->
                        Surface(
                            shape = MaterialTheme.shapes.medium,
                            color = MaterialTheme.colorScheme.surface,
                            onClick = {
                                host = entry.host
                                port = entry.port.toString()
                                manualFingerprint = entry.certificateSha256
                            },
                        ) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(Icons.Filled.Computer, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(entry.serviceName, style = MaterialTheme.typography.bodyMedium)
                                    Text(
                                        "${entry.host}:${entry.port}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Text("选它", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                            }
                        }
                    }
                }
            }

            // ---- 手动连接 ----
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surface) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("手动连接", style = MaterialTheme.typography.titleSmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = host,
                            onValueChange = { host = it },
                            label = { Text("电脑 IP") },
                            modifier = Modifier.weight(2f),
                            singleLine = true,
                            shape = MaterialTheme.shapes.small,
                        )
                        OutlinedTextField(
                            value = port,
                            onValueChange = { port = it.filter { c -> c.isDigit() } },
                            label = { Text("端口") },
                            modifier = Modifier.weight(1f),
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            shape = MaterialTheme.shapes.small,
                        )
                    }
                    TextButton(
                        onClick = { manualTarget = true },
                        enabled = !busy && host.isNotBlank() && (port.toIntOrNull() ?: 0) > 0,
                    ) {
                        Text("输入配对码连接 →")
                    }
                    Text(
                        if (manualFingerprint.isNullOrBlank()) {
                            "需要先通过“局域网发现”选择桌面端（自动携带证书指纹）或扫码配对；纯手输 IP 无法校验证书指纹，将被拒绝。"
                        } else {
                            "电脑端:设置 → 远程访问(监听“局域网”)→ 连接手机。模拟器调试填 10.0.2.2。"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }

    // ---- 配对码弹窗(扫码 / 手动共用) ----
    val pairTarget = remember(pendingPairQr) { pendingPairQr?.let { QrParser.parse(it) } }
    if (pairTarget != null) {
        PairingCodeDialog(
            desktopName = "${pairTarget.name.ifBlank { pairTarget.host }}:${pairTarget.port}",
            busy = busy,
            error = notice,
            onConfirm = {
                vm.clearNotice()
                vm.pairWith(pairTarget.host, pairTarget.port, pairTarget.pairId, it, pairTarget.name, pairTarget.certificateSha256)
            },
            onDismiss = {
                vm.clearNotice()
                dismissPairQr()
            },
        )
    } else if (manualTarget) {
        PairingCodeDialog(
            desktopName = "${host.trim()}:$port",
            busy = busy,
            error = notice,
            onConfirm = { code ->
                vm.pairWith(host.trim(), port.toIntOrNull() ?: 0, null, code, "", manualFingerprint)
            },
            onDismiss = {
                manualTarget = false
                dismissPairQr()
            },
        )
    }
}

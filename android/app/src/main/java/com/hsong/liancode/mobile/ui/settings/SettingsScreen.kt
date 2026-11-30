package com.hsong.liancode.mobile.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.LinkOff
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.ConnectionState
import com.hsong.liancode.mobile.ui.components.PulsingDot
import com.hsong.liancode.mobile.ui.components.SectionCard
import com.hsong.liancode.mobile.ui.theme.BrandGradient

/** 设置屏:当前连接、模型、断开确认、关于 */
@Composable
fun SettingsScreen(modifier: Modifier = Modifier) {
    val vm: AppViewModel = viewModel()
    val desktop by vm.desktop.collectAsState()
    val connection by vm.connection.collectAsState()
    val models by vm.models.collectAsState()
    val selectedModel by vm.selectedModel.collectAsState()
    val engineState by vm.engine.state.collectAsState()
    var confirmDisconnect by remember { mutableStateOf(false) }

    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("设置", style = MaterialTheme.typography.headlineMedium)

        // ---- 品牌连接卡:渐变底 ----
        Surface(
            shape = MaterialTheme.shapes.large,
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(
                Modifier
                    .fillMaxSize()
                    .background(
                        Brush.linearGradient(
                            listOf(
                                MaterialTheme.colorScheme.primaryContainer,
                                MaterialTheme.colorScheme.secondaryContainer,
                            ),
                        ),
                    )
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(
                        Modifier.size(38.dp).background(MaterialTheme.colorScheme.surface, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Filled.Computer, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            desktop?.name ?: "未连接",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        desktop?.let { d ->
                            Text(
                                "${d.host}:${d.port}",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        PulsingDot(online = connection == ConnectionState.CONNECTED && engineState.connected)
                        Text(
                            if (connection == ConnectionState.CONNECTED) "已连接" else "异常",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
                Text(
                    if (engineState.connected) "引擎在线 · 手机只是遥控器,任务都在电脑上执行" else "引擎离线,正在自动重连…",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        SectionCard(title = "模型", icon = Icons.Filled.SmartToy) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val model = selectedModel
                Text(
                    model?.let { "${it.providerId} / ${it.label}" } ?: "未选择",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    "共 ${models.size} 个可用模型。模型凭证只保存在电脑端,手机不接触任何 API key。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        if (desktop != null) {
            SectionCard(title = "连接管理", icon = Icons.Filled.LinkOff) {
                Text(
                    "断开后会清除手机上的配对凭据;电脑端也会移除这台设备。想再连接需要重新配对。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(6.dp))
                Surface(
                    shape = MaterialTheme.shapes.large,
                    color = MaterialTheme.colorScheme.errorContainer,
                    onClick = { confirmDisconnect = true },
                ) {
                    Row(
                        Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Filled.LinkOff, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(16.dp))
                        Text("断开并删除配对", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }

        SectionCard(title = "关于", icon = Icons.Filled.Info) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("lian code mobile 1.0.0", style = MaterialTheme.typography.bodyMedium)
                Text(
                    "lian code(链)的手机遥控器:发消息、看执行过程、审批权限。会话数据与模型凭证始终留在你的电脑上。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Spacer(Modifier.height(24.dp))
    }

    if (confirmDisconnect) {
        AlertDialog(
            onDismissRequest = { confirmDisconnect = false },
            title = { Text("断开连接?") },
            text = { Text("将清除手机上的配对信息,电脑端也会移除这台设备。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDisconnect = false
                    vm.forgetDesktop()
                }) { Text("断开", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDisconnect = false }) { Text("取消") }
            },
        )
    }
}

package com.hsong.liancode.mobile.ui.tasks

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.PendingActions
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.domain.PlanStep
import com.hsong.liancode.mobile.domain.TaskRecord
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.components.EmptyState
import com.hsong.liancode.mobile.ui.components.ScreenHeader
import com.hsong.liancode.mobile.ui.components.StatusPill
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val timeFormat = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault())

@Composable
private fun statusInfo(status: String): Pair<String, androidx.compose.ui.graphics.Color> {
    val scheme = MaterialTheme.colorScheme
    return when (status) {
        "queued" -> "排队中" to scheme.onSurfaceVariant
        "planning" -> "规划中" to scheme.tertiary
        "running" -> "运行中" to scheme.primary
        "waiting_permission" -> "等待审批" to scheme.error
        "paused" -> "已暂停" to scheme.onSurfaceVariant
        "succeeded" -> "已完成" to scheme.secondary
        "failed" -> "失败" to scheme.error
        "cancelled" -> "已取消" to scheme.onSurfaceVariant
        else -> status to scheme.onSurfaceVariant
    }
}

/** 任务屏:查看电脑端自主任务,等待审批时远程批准/拒绝 */
@Composable
fun TasksScreen(modifier: Modifier = Modifier) {
    val vm: AppViewModel = viewModel()
    val tasks by vm.tasks.collectAsState()
    val canApprove by vm.canApprove.collectAsState()
    val decidingTask by vm.decidingTask.collectAsState()
    val waitingCount = tasks.count { it.status == "waiting_permission" }

    Column(modifier.fillMaxSize()) {
        Column(Modifier.padding(horizontal = 16.dp)) {
            ScreenHeader(
                title = "任务",
                subtitle = if (waitingCount > 0) "$waitingCount 个任务等待你的审批" else "实时同步电脑端的自主任务",
                actions = {
                    IconButton(onClick = { vm.refreshTasks() }) {
                        Icon(Icons.Filled.Refresh, contentDescription = "刷新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
            )
            if (waitingCount > 0) {
                Surface(
                    shape = MaterialTheme.shapes.medium,
                    color = MaterialTheme.colorScheme.errorContainer,
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 2.dp),
                ) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            Icons.Filled.PendingActions,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            if (canApprove) "有任务在等你批准，点下方按钮处理。" else "有任务等待审批，请在电脑端处理。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                        )
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
        }
        if (tasks.isEmpty()) {
            EmptyState(
                title = "还没有任务",
                hint = "在电脑端创建自主任务后，这里会实时展示进度；等待审批时可直接在手机上决定。",
                icon = Icons.Filled.Bolt,
                action = {
                    TextButton(onClick = { vm.refreshTasks() }) { Text("刷新") }
                },
            )
        } else {
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                items(tasks, key = { it.id }) { task ->
                    TaskCard(
                        task = task,
                        canApprove = canApprove,
                        deciding = decidingTask == task.id,
                        onDecide = { approve -> vm.decideTask(task.id, approve) },
                    )
                }
                item { Spacer(Modifier.height(88.dp)) }
            }
        }
    }
}

@Composable
private fun TaskCard(
    task: TaskRecord,
    canApprove: Boolean,
    deciding: Boolean,
    onDecide: (Boolean) -> Unit,
) {
    var showPlan by remember { mutableStateOf(false) }
    val waiting = task.status == "waiting_permission"
    val (statusText, statusColor) = statusInfo(task.status)
    val completed = task.plan.count { it.status == "completed" }
    val progress = if (task.plan.isEmpty()) null else completed.toFloat() / task.plan.size

    Card(
        Modifier.fillMaxWidth().animateContentSize(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        shape = MaterialTheme.shapes.large,
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(
                    Modifier
                        .size(34.dp)
                        .background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Filled.Bolt, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                }
                Text(
                    task.title.ifBlank { "未命名任务" },
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                StatusPill(statusText, statusColor)
            }
            Text(
                task.goal,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (progress != null) {
                LinearProgressIndicator(
                    progress = { progress },
                    modifier = Modifier.fillMaxWidth().height(6.dp),
                    trackColor = MaterialTheme.colorScheme.surfaceVariant,
                )
                Text(
                    "$completed/${task.plan.size} 步 · ${task.usage.tokens} tokens · ¥${"%.2f".format(task.usage.cost)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                "更新于 ${timeFormat.format(Date(task.updatedAt))}",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (task.plan.isNotEmpty()) {
                TextButton(onClick = { showPlan = !showPlan }, contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 8.dp)) {
                    Text(if (showPlan) "收起计划" else "查看计划(${task.plan.size} 步)", style = MaterialTheme.typography.labelMedium)
                }
                if (showPlan) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        task.plan.forEach { step -> PlanStepRow(step) }
                    }
                }
            }
            task.error?.let { message ->
                Text(message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
            if (waiting && !canApprove) {
                Text(
                    "电脑端未开启远程审批，无法在此批准/拒绝。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (waiting && deciding) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(15.dp), strokeWidth = 2.dp)
                    Text(
                        "正在提交审批…",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (waiting && canApprove && !deciding) {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Surface(
                        shape = MaterialTheme.shapes.large,
                        color = MaterialTheme.colorScheme.primary,
                        onClick = { onDecide(true) },
                    ) {
                        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Icon(Icons.Filled.Check, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary, modifier = Modifier.size(15.dp))
                            Text("批准", color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelLarge)
                        }
                    }
                    Surface(
                        shape = MaterialTheme.shapes.large,
                        color = MaterialTheme.colorScheme.errorContainer,
                        onClick = { onDecide(false) },
                    ) {
                        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Icon(Icons.Filled.Close, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(15.dp))
                            Text("拒绝", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PlanStepRow(step: PlanStep) {
    val color = when (step.status) {
        "completed" -> MaterialTheme.colorScheme.secondary
        "running" -> MaterialTheme.colorScheme.primary
        "failed" -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.outline
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(
            Modifier
                .size(22.dp)
                .background(color.copy(alpha = 0.15f), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            when (step.status) {
                "completed" -> Icon(Icons.Filled.Check, contentDescription = null, tint = color, modifier = Modifier.size(13.dp))
                "running" -> Icon(Icons.Filled.PlayArrow, contentDescription = null, tint = color, modifier = Modifier.size(13.dp))
                "failed" -> Icon(Icons.Filled.Close, contentDescription = null, tint = color, modifier = Modifier.size(13.dp))
                else -> Box(Modifier.size(6.dp).background(color, CircleShape))
            }
        }
        Text(step.title, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

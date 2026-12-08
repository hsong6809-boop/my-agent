package com.hsong.liancode.mobile.ui.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.ChatBubbleOutline
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.domain.Message
import com.hsong.liancode.mobile.domain.Part
import com.hsong.liancode.mobile.domain.PermissionRequest
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.components.BrandMark
import com.hsong.liancode.mobile.ui.components.EmptyState
import com.hsong.liancode.mobile.ui.components.PulsingDot
import com.hsong.liancode.mobile.ui.components.StatusPill
import com.hsong.liancode.mobile.ui.components.TypingIndicator
import com.hsong.liancode.mobile.ui.theme.BrandGradient
import com.hsong.liancode.mobile.ui.theme.MonoStyle
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val timeFormat = SimpleDateFormat("HH:mm", Locale.getDefault())

private fun toolIcon(tool: String): ImageVector = when {
    tool.contains("bash", true) || tool.contains("shell", true) -> Icons.Filled.Terminal
    tool.contains("read", true) -> Icons.Filled.Description
    tool.contains("patch", true) || tool.contains("edit", true) || tool.contains("write", true) -> Icons.Filled.EditNote
    tool.contains("todo", true) -> Icons.Filled.Checklist
    tool.contains("grep", true) || tool.contains("search", true) -> Icons.Filled.Search
    tool.contains("glob", true) || tool.contains("list", true) -> Icons.Filled.FolderOpen
    tool.contains("webfetch", true) || tool.contains("http", true) -> Icons.Filled.Public
    tool.contains("task", true) -> Icons.Filled.AccountTree
    else -> Icons.Filled.Build
}

private fun partText(part: Part): String = when (part) {
    is Part.Text -> part.text
    is Part.Reasoning -> part.text
    else -> ""
}

/** 聊天屏:流式消息 + 工具卡片 + 权限审批 + 中断 */
@Composable
fun ChatScreen(
    modifier: Modifier = Modifier,
    onBack: () -> Unit,
) {
    // 系统返回键先回到会话列表,而不是退出应用
    androidx.activity.compose.BackHandler(onBack = onBack)
    val vm: AppViewModel = viewModel()
    val engine by vm.engine.state.collectAsState()
    val echoes by vm.localEchoes.collectAsState()
    val sessionId by vm.sessionId.collectAsState()
    val sending by vm.sending.collectAsState()
    val sessions by vm.sessions.collectAsState()
    val agents by vm.agents.collectAsState()
    val agent by vm.agent.collectAsState()
    val canApprove by vm.canApprove.collectAsState()

    val sid = sessionId
    val messages = remember(engine.messages, echoes, sid) {
        val list = (sid?.let { engine.messages[it] }.orEmpty()) + (sid?.let { echoes[it] }.orEmpty())
        list.sortedBy { it.info.time?.created ?: 0L }
    }
    val busy = sid != null && engine.status[sid] == "busy"
    val error = sid?.let { engine.errors[it] }

    val listState = rememberLazyListState()
    val autoScroll = remember {
        derivedStateOf {
            val last = listState.layoutInfo.visibleItemsInfo.lastOrNull()
            last == null || last.index >= listState.layoutInfo.totalItemsCount - 3
        }
    }
    val lastIndex = messages.size + if (busy) 1 else 0
    LaunchedEffect(messages.size, messages.lastOrNull()?.parts?.size, busy) {
        if (autoScroll.value) listState.animateScrollToItem(lastIndex.coerceAtLeast(0))
    }
    val coroutineScope = rememberCoroutineScope()
    val showJumpToBottom = messages.isNotEmpty() && !autoScroll.value

    var input by remember { mutableStateOf("") }
    var agentMenu by remember { mutableStateOf(false) }

    Column(modifier = modifier.fillMaxSize().imePadding()) {
        // ---- 顶栏 ----
        Surface(color = MaterialTheme.colorScheme.surface) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 6.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                }
                BrandMark(size = 36.dp, corner = 12.dp)
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        sessions.firstOrNull { it.id == sid }?.title?.ifBlank { "会话" } ?: "会话",
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        PulsingDot(online = engine.connected)
                        Text(
                            if (busy) "执行中" else if (engine.connected) "已连接" else "重连中",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Box {
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        onClick = { agentMenu = !agentMenu },
                    ) {
                        Row(
                            Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                Icons.Filled.SmartToy,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(14.dp),
                            )
                            Text(
                                agent ?: "默认",
                                style = MaterialTheme.typography.labelMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    if (agentMenu) {
                        Card(
                            Modifier.width(160.dp),
                            elevation = CardDefaults.cardElevation(defaultElevation = 6.dp),
                        ) {
                            Column {
                                agents.forEach { name ->
                                    Text(
                                        if (name == agent) "● $name" else name,
                                        style = MaterialTheme.typography.bodyMedium,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                vm.selectAgent(name)
                                                agentMenu = false
                                            }
                                            .padding(horizontal = 14.dp, vertical = 10.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        // ---- 历史加载失败横幅(重试) ----
        val historyError by vm.historyError.collectAsState()
        historyError?.let { message ->
            Surface(
                color = MaterialTheme.colorScheme.errorContainer,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                shape = MaterialTheme.shapes.small,
            ) {
                Row(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        message,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { vm.retryLoadMessages() }) { Text("重试") }
                }
            }
        }

        // ---- 会话错误横幅 ----
        error?.let { message ->
            Surface(
                color = MaterialTheme.colorScheme.errorContainer,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                shape = MaterialTheme.shapes.small,
            ) {
                Text(
                    message,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(10.dp),
                )
            }
        }

        // ---- 消息流 ----
        Box(Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(state = listState, modifier = Modifier.fillMaxSize()) {
                if (messages.isEmpty()) {
                    item(key = "empty") {
                        EmptyState(
                            title = "开始对话",
                            hint = "消息会发到电脑端的 Agent，执行过程、工具调用和审批都会实时同步到这里。",
                            icon = Icons.Filled.ChatBubbleOutline,
                        )
                    }
                }
                items(messages, key = { it.info.id }) { message ->
                    MessageBubble(message)
                }
                if (busy) {
                    item(key = "typing") { TypingIndicator() }
                }
                item { Spacer(Modifier.height(12.dp)) }
            }
            if (showJumpToBottom) {
                SmallFloatingActionButton(
                    onClick = {
                        coroutineScope.launch { listState.animateScrollToItem(lastIndex.coerceAtLeast(0)) }
                    },
                    modifier = Modifier.align(Alignment.BottomEnd).padding(16.dp),
                    containerColor = MaterialTheme.colorScheme.surface,
                    contentColor = MaterialTheme.colorScheme.primary,
                ) {
                    Icon(Icons.Filled.KeyboardArrowDown, contentDescription = "跳到最新")
                }
            }
        }

        // ---- 权限审批 ----
        sid?.let { currentSession ->
            engine.permissions.values.filter { it.sessionID == currentSession }.forEach { permission ->
                PermissionDialog(
                    permission = permission,
                    canApprove = canApprove,
                    onReply = { response -> vm.replyPermission(permission.id, response) },
                )
            }
        }

        // ---- 输入区 ----
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Surface(color = MaterialTheme.colorScheme.surface) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedTextField(
                    value = input,
                    onValueChange = { input = it },
                    modifier = Modifier.weight(1f),
                    placeholder = { Text("发消息给电脑端 Agent…", style = MaterialTheme.typography.bodyMedium) },
                    shape = RoundedCornerShape(22.dp),
                    maxLines = 5,
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = MaterialTheme.colorScheme.primary,
                        unfocusedBorderColor = MaterialTheme.colorScheme.outline,
                        focusedContainerColor = MaterialTheme.colorScheme.surface,
                        unfocusedContainerColor = MaterialTheme.colorScheme.surface,
                    ),
                )
                if (busy) {
                    Box(
                        Modifier
                            .size(44.dp)
                            .background(MaterialTheme.colorScheme.errorContainer, CircleShape)
                            .clickable { vm.abort() },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            Icons.Filled.Stop,
                            contentDescription = "中断",
                            tint = MaterialTheme.colorScheme.error,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                } else {
                    val canSend = input.isNotBlank() && !sending
                    Box(
                        Modifier
                            .size(44.dp)
                            .background(
                                Brush.linearGradient(BrandGradient).let {
                                    if (canSend) it else Brush.linearGradient(listOf(Color.Gray, Color.Gray))
                                },
                                CircleShape,
                            )
                            .clickable(enabled = canSend) {
                                val text = input.trim()
                                if (text.isEmpty()) return@clickable
                                input = ""
                                vm.send(text)
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            Icons.AutoMirrored.Filled.Send,
                            contentDescription = "发送",
                            tint = Color.White,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MessageBubble(message: Message) {
    val isUser = message.info.role == "user"
    val visibleParts = message.parts
    if (visibleParts.isEmpty()) {
        if (!isUser) return
        // user 回执竞态暂无文本时显示占位,避免空气泡
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.End,
        ) {
            Column(horizontalAlignment = Alignment.End) {
                Text(
                    "已发送 ✓",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
                message.info.time?.created?.takeIf { it > 0 }?.let { created ->
                    Text(
                        timeFormat.format(Date(created)),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
        }
        return
    }
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 5.dp),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        if (isUser) Spacer(Modifier.width(64.dp))
        Column(horizontalAlignment = if (isUser) Alignment.End else Alignment.Start) {
            Surface(
                shape = RoundedCornerShape(
                    topStart = if (isUser) 18.dp else 6.dp,
                    topEnd = if (isUser) 6.dp else 18.dp,
                    bottomStart = 18.dp,
                    bottomEnd = 18.dp,
                ),
                color = if (isUser) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.widthIn(max = 320.dp),
            ) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    visibleParts.forEach { part -> PartView(part) }
                }
            }
            message.info.time?.created?.takeIf { it > 0 }?.let { created ->
                Text(
                    timeFormat.format(Date(created)),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
        if (!isUser) Spacer(Modifier.width(64.dp))
    }
}

@Composable
private fun PartView(part: Part) {
    when (part) {
        is Part.Text -> if (part.text.isNotBlank()) RichText(part.text)
        is Part.Reasoning -> ReasoningCard(part)
        is Part.Tool -> ToolCard(part)
        is Part.Patch -> PatchCard(part)
        is Part.File -> Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Description, contentDescription = null, modifier = Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.width(6.dp))
            Text("附件:${part.filename}", style = MaterialTheme.typography.bodySmall)
        }
        is Part.StepStart, is Part.StepFinish -> Unit
        is Part.Unknown -> Unit
    }
}

@Composable
private fun ReasoningCard(part: Part.Reasoning) {
    if (part.text.isBlank()) return
    var expanded by remember { mutableStateOf(false) }
    Surface(
        color = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.small,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "💭 思考过程",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    if (expanded) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
            }
            AnimatedVisibility(expanded, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
                Text(
                    part.text,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .heightIn(max = 240.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 10.dp)
                        .padding(bottom = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun ToolCard(part: Part.Tool) {
    val state = part.state
    val (statusText, statusColor) = when (state.status) {
        "running" -> "运行中" to MaterialTheme.colorScheme.primary
        "completed" -> "完成" to MaterialTheme.colorScheme.secondary
        "error" -> "出错" to MaterialTheme.colorScheme.error
        else -> "等待" to MaterialTheme.colorScheme.onSurfaceVariant
    }
    val expandable = !state.output.isNullOrBlank() || state.metadata != null
    var expanded by remember { mutableStateOf(state.status == "error") }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        shape = MaterialTheme.shapes.small,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .then(if (expandable) Modifier.clickable { expanded = !expanded } else Modifier)
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    Modifier
                        .size(26.dp)
                        .background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(8.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(toolIcon(part.tool), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(15.dp))
                }
                Text(part.tool, style = MonoStyle, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                StatusPill(statusText, statusColor, dot = state.status == "running")
                if (expandable) {
                    Icon(
                        if (expanded) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
            if (!state.title.isNullOrBlank()) {
                Text(
                    state.title.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = if (expanded) 6 else 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 10.dp).padding(bottom = 8.dp),
                )
            }
            AnimatedVisibility(expanded && expandable, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
                Column(Modifier.padding(horizontal = 10.dp).padding(bottom = 10.dp)) {
                    state.output?.takeIf { it.isNotBlank() }?.let { output ->
                        Surface(color = MaterialTheme.colorScheme.surfaceVariant, shape = MaterialTheme.shapes.extraSmall) {
                            Text(
                                output.take(2000),
                                style = MonoStyle,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 220.dp)
                                    .verticalScroll(rememberScrollState())
                                    .padding(8.dp),
                            )
                        }
                    }
                    state.metadata?.let { metadata ->
                        val detail = metadata.toString()
                        if (detail.length > 2) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                detail.take(500),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                fontFamily = FontFamily.Monospace,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PatchCard(part: Part.Patch) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        shape = MaterialTheme.shapes.small,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Filled.EditNote, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(15.dp))
                Text("文件改动", style = MaterialTheme.typography.labelMedium)
            }
            part.files.forEach { file ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        file.file ?: file.path ?: "",
                        style = MonoStyle,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text("+${file.additions}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.secondary)
                    Text(" ", style = MaterialTheme.typography.labelSmall)
                    Text("-${file.deletions}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

@Composable
private fun PermissionDialog(
    permission: PermissionRequest,
    canApprove: Boolean,
    onReply: (String) -> Unit,
) {
    // 只读设备没有审批权限时允许关闭弹窗（电脑端仍可处理），避免对话框把页面卡死。
    var dismissed by remember(permission.id) { mutableStateOf(false) }
    if (dismissed) return
    val detail = (permission.metadata?.get("command") as? JsonPrimitive)?.contentOrNull
        ?: (permission.metadata?.get("path") as? JsonPrimitive)?.contentOrNull
    AlertDialog(
        onDismissRequest = { dismissed = true },
        containerColor = MaterialTheme.colorScheme.surface,
        title = { Text("需要你的批准") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = MaterialTheme.shapes.small,
                ) {
                    Text(
                        permission.permission,
                        style = MonoStyle,
                        modifier = Modifier.padding(8.dp),
                    )
                }
                if (!detail.isNullOrBlank()) {
                    Text(
                        detail.take(400),
                        style = MonoStyle,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (permission.patterns.isNotEmpty()) {
                    Text(
                        permission.patterns.joinToString("\n"),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    if (canApprove) {
                        "电脑端请求执行以上操作,批准后由电脑完成。"
                    } else {
                        "电脑端未开启远程审批或未授权本设备，请到电脑端处理。"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            if (canApprove) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(onClick = { onReply("reject") }) {
                        Text("拒绝", color = MaterialTheme.colorScheme.error)
                    }
                    TextButton(onClick = { onReply("always") }) { Text("总是允许") }
                    TextButton(onClick = { onReply("once") }) { Text("允许一次") }
                }
            } else {
                TextButton(onClick = { dismissed = true }) { Text("知道了") }
            }
        },
    )
}

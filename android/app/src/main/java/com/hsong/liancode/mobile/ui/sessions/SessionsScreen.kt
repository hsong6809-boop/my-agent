package com.hsong.liancode.mobile.ui.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AllInclusive
import androidx.compose.material.icons.filled.ChatBubbleOutline
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.domain.Part
import com.hsong.liancode.mobile.domain.SessionInfo
import com.hsong.liancode.mobile.ui.AppViewModel
import com.hsong.liancode.mobile.ui.components.EmptyState
import com.hsong.liancode.mobile.ui.components.PulsingDot
import com.hsong.liancode.mobile.ui.components.ScreenHeader
import com.hsong.liancode.mobile.ui.components.StatusPill
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val timeFormat = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault())

private fun relativeTime(ms: Long?): String {
    if (ms == null || ms <= 0) return ""
    val diff = System.currentTimeMillis() - ms
    return when {
        diff < 60_000 -> "刚刚"
        diff < 3_600_000 -> "${diff / 60_000} 分钟前"
        diff < 86_400_000 -> "${diff / 3_600_000} 小时前"
        else -> timeFormat.format(Date(ms))
    }
}

/** 会话屏:全部会话(跨项目) + 项目过滤 + 搜索 + 实时会话合并 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionsScreen(
    modifier: Modifier = Modifier,
    onOpenSession: () -> Unit,
) {
    val vm: AppViewModel = viewModel()
    val projects by vm.projects.collectAsState()
    val projectId by vm.projectId.collectAsState()
    val fetched by vm.sessions.collectAsState()
    val allMode by vm.allSessionsMode.collectAsState()
    val engineState by vm.engine.state.collectAsState()

    var query by remember { mutableStateOf("") }

    // 拉取列表 + SSE 实时会话事件合并(电脑端新建/更新的会话即时出现)
    val sessions = remember(fetched, engineState.sessions) {
        val merged = LinkedHashMap<String, SessionInfo>()
        fetched.forEach { merged[it.id] = it }
        engineState.sessions.values.forEach { live ->
            if (!live.parentID.isNullOrBlank()) return@forEach
            val existing = merged[live.id]
            if (existing == null || (live.time?.updated ?: 0L) >= (existing.time?.updated ?: 0L)) {
                merged[live.id] = live
            }
        }
        merged.values.sortedByDescending { it.time?.updated ?: 0L }
    }

    val filtered = remember(sessions, query) {
        if (query.isBlank()) sessions
        else sessions.filter { it.title?.contains(query, true) == true }
    }
    val activeProject = projects.firstOrNull { it.id == projectId }

    val projectLabel = activeProject?.let { project ->
        project.name.ifBlank { project.path.substringAfterLast('\\').substringAfterLast('/') }
    }
    val subtitle = if (!allMode && projectLabel != null) projectLabel else "全部项目 · ${sessions.size} 个会话"

    Scaffold(
        modifier = modifier,
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        floatingActionButton = {
            FloatingActionButton(
                onClick = {
                    vm.newSession { created ->
                        vm.selectSession(created, vm.projectId.value)
                        onOpenSession()
                    }
                },
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
                shape = MaterialTheme.shapes.large,
            ) { Icon(Icons.Filled.Add, contentDescription = "新建会话") }
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            // ---- 头部 ----
            Column(Modifier.padding(horizontal = 16.dp)) {
                ScreenHeader(
                    title = "会话",
                    subtitle = subtitle,
                    actions = {
                        PulsingDot(online = engineState.connected, modifier = Modifier.padding(end = 6.dp))
                        IconButton(onClick = {
                            vm.refreshProjects()
                            projectId?.let { vm.refreshSessions(it) }
                        }) {
                            Icon(Icons.Filled.Refresh, contentDescription = "刷新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    },
                )
                Spacer(Modifier.height(6.dp))
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    modifier = Modifier.fillMaxWidth(),
                    placeholder = { Text("搜索会话", style = MaterialTheme.typography.bodyMedium) },
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
                    trailingIcon = if (query.isNotEmpty()) {
                        {
                            IconButton(onClick = { query = "" }) {
                                Icon(Icons.Filled.Close, contentDescription = "清空搜索", modifier = Modifier.size(18.dp))
                            }
                        }
                    } else {
                        null
                    },
                    shape = MaterialTheme.shapes.extraLarge,
                    singleLine = true,
                )
                if (projects.isNotEmpty()) {
                    Spacer(Modifier.height(10.dp))
                    Row(
                        Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = allMode,
                            onClick = { vm.setAllSessionsMode(true) },
                            label = { Text("全部会话") },
                            leadingIcon = {
                                Icon(Icons.Filled.AllInclusive, contentDescription = null, modifier = Modifier.size(15.dp))
                            },
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = MaterialTheme.colorScheme.primaryContainer,
                                selectedLabelColor = MaterialTheme.colorScheme.onPrimaryContainer,
                            ),
                        )
                        projects.forEach { project ->
                            FilterChip(
                                selected = !allMode && project.id == projectId,
                                onClick = { vm.selectProject(project.id) },
                                label = { Text(project.name.ifBlank { project.path.substringAfterLast('\\').substringAfterLast('/') }) },
                                leadingIcon = {
                                    Icon(Icons.Filled.Folder, contentDescription = null, modifier = Modifier.size(15.dp))
                                },
                                colors = FilterChipDefaults.filterChipColors(
                                    selectedContainerColor = MaterialTheme.colorScheme.primaryContainer,
                                    selectedLabelColor = MaterialTheme.colorScheme.onPrimaryContainer,
                                ),
                            )
                        }
                    }
                }
            }

            // ---- 会话列表 ----
            when {
                filtered.isEmpty() && query.isBlank() -> EmptyState(
                    title = if (projects.isEmpty()) "电脑端还没有项目" else "还没有会话",
                    hint = if (projects.isEmpty()) {
                        "在电脑端打开一个项目后，这里会出现会话。"
                    } else {
                        "点右下角 + 开始第一个对话，或在电脑端创建后刷新。"
                    },
                    icon = Icons.Filled.ChatBubbleOutline,
                    action = if (projectId != null) {
                        {
                            TextButton(onClick = {
                                vm.newSession { created ->
                                    vm.selectSession(created, vm.projectId.value)
                                    onOpenSession()
                                }
                            }) { Text("新建会话") }
                        }
                    } else {
                        null
                    },
                )

                filtered.isEmpty() -> EmptyState(
                    title = "没有匹配「$query」的会话",
                    hint = "换个关键词试试。",
                    icon = Icons.Filled.Search,
                    action = {
                        TextButton(onClick = { query = "" }) { Text("清空搜索") }
                    },
                )

                else -> LazyColumn(Modifier.fillMaxSize()) {
                    items(filtered, key = { it.id }) { session ->
                        SessionCard(
                            session = session,
                            busy = engineState.status[session.id] == "busy",
                            preview = previewOf(engineState.messages[session.id]),
                            projectLabel = if (allMode) projectLabelOf(session, projects) else null,
                            onClick = {
                                // 已注册项目直接给 id;未知目录传 null 由桌面端自动定位
                                val hint = projects.firstOrNull { project ->
                                    project.path.replace('\\', '/').trimEnd('/') ==
                                        session.directory?.replace('\\', '/')?.trimEnd('/')
                                }?.id
                                vm.selectSession(session.id, hint)
                                onOpenSession()
                            },
                        )
                    }
                    item { Spacer(Modifier.height(88.dp)) }
                }
            }
        }
    }
}

/** 会话预览:取该会话最后一条文本 */
private fun previewOf(messages: List<com.hsong.liancode.mobile.domain.Message>?): String? {
    val last = messages?.lastOrNull() ?: return null
    val text = last.parts.lastOrNull { part -> part is Part.Text || part is Part.Reasoning }?.let { partText(it) }
    return text?.takeIf { it.isNotBlank() }?.let { it.replace("\n", " ").take(80) }
}

private fun partText(part: Part): String = when (part) {
    is Part.Text -> part.text
    is Part.Reasoning -> part.text
    else -> ""
}

/** 全部会话模式下显示的来源项目名:取会话目录尾段 */
private fun projectLabelOf(session: SessionInfo, projects: List<com.hsong.liancode.mobile.domain.ProjectRecord>): String? {
    val directory = session.directory ?: return null
    val normalized = directory.replace('\\', '/').trimEnd('/')
    val registered = projects.firstOrNull {
        it.path.replace('\\', '/').trimEnd('/') == normalized
    }
    registered?.let { return it.name.ifBlank { normalized.substringAfterLast('/') } }
    return normalized.substringAfterLast('/').ifBlank { null }
}

@Composable
private fun SessionCard(
    session: SessionInfo,
    busy: Boolean,
    preview: String?,
    projectLabel: String?,
    onClick: () -> Unit,
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 5.dp)
            .clip(MaterialTheme.shapes.medium)
            .clickable(onClick = onClick),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        shape = MaterialTheme.shapes.medium,
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier
                    .size(42.dp)
                    .background(MaterialTheme.colorScheme.primaryContainer, MaterialTheme.shapes.small),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.Filled.ChatBubbleOutline,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(20.dp),
                )
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        session.title?.ifBlank { "未命名会话" } ?: "未命名会话",
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    if (busy) {
                        Spacer(Modifier.width(8.dp))
                        StatusPill("执行中", MaterialTheme.colorScheme.primary)
                    }
                }
                if (!preview.isNullOrBlank()) {
                    Text(
                        preview,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (projectLabel != null) {
                        Text(
                            projectLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier
                                .background(MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.5f), MaterialTheme.shapes.extraSmall)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        relativeTime(session.time?.updated),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

package com.hsong.liancode.mobile.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ChatBubbleOutline
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.TaskAlt
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.hsong.liancode.mobile.data.QrParser
import com.hsong.liancode.mobile.ui.chat.ChatScreen
import com.hsong.liancode.mobile.ui.connect.ConnectScreen
import com.hsong.liancode.mobile.ui.sessions.SessionsScreen
import com.hsong.liancode.mobile.ui.settings.SettingsScreen
import com.hsong.liancode.mobile.ui.tasks.TasksScreen

private enum class Tab(val label: String) {
    Sessions("会话"),
    Tasks("任务"),
    Settings("设置"),
}

@Composable
fun AppRoot(deepLink: String? = null) {
    val vm: AppViewModel = viewModel()
    val connection by vm.connection.collectAsState()
    val notice by vm.notice.collectAsState()
    var tab by rememberSaveable { mutableStateOf(Tab.Sessions.name) }
    var chatOpen by rememberSaveable { mutableStateOf(false) }
    var pendingPairQr by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(deepLink) {
        if (deepLink != null && QrParser.parse(deepLink) != null) pendingPairQr = deepLink
    }

    val snackbarHostState = remember { SnackbarHostState() }
    LaunchedEffect(notice) {
        val message = notice ?: return@LaunchedEffect
        snackbarHostState.showSnackbar(message, actionLabel = "知道了")
        vm.clearNotice()
    }

    if (connection != ConnectionState.CONNECTED) {
        ConnectScreen(
            onPairQr = { raw ->
                if (QrParser.parse(raw) != null) pendingPairQr = raw
            },
            pendingPairQr = pendingPairQr,
            dismissPairQr = { pendingPairQr = null },
        )
    } else {
        val tasks by vm.tasks.collectAsState()
        val waitingCount = tasks.count { it.status == "waiting_permission" }
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            bottomBar = {
                NavigationBar(
                    containerColor = MaterialTheme.colorScheme.surface,
                    tonalElevation = 0.dp,
                ) {
                    NavigationBarItem(
                        selected = tab == Tab.Sessions.name,
                        onClick = { tab = Tab.Sessions.name },
                        icon = { Icon(Icons.Filled.ChatBubbleOutline, contentDescription = null) },
                        label = { Text("会话") },
                        colors = navColors(),
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Tasks.name,
                        onClick = {
                            tab = Tab.Tasks.name
                            vm.refreshTasks()
                        },
                        icon = {
                            BadgedBox(badge = {
                                if (waitingCount > 0) Badge { Text("$waitingCount") }
                            }) {
                                Icon(Icons.Filled.TaskAlt, contentDescription = null)
                            }
                        },
                        label = { Text("任务") },
                        colors = navColors(),
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Settings.name,
                        onClick = { tab = Tab.Settings.name },
                        icon = { Icon(Icons.Filled.Settings, contentDescription = null) },
                        label = { Text("设置") },
                        colors = navColors(),
                    )
                }
            },
            snackbarHost = { SnackbarHost(snackbarHostState) },
        ) { padding ->
            val currentTab = Tab.valueOf(tab)
            AnimatedVisibility(
                visible = chatOpen && currentTab == Tab.Sessions,
                enter = slideInHorizontally(tween(220)) { it } + fadeIn(tween(220)),
                exit = slideOutHorizontally(tween(220)) { it } + fadeOut(tween(180)),
                modifier = Modifier.padding(padding),
            ) {
                ChatScreen(onBack = { chatOpen = false })
            }
            AnimatedVisibility(
                visible = !(chatOpen && currentTab == Tab.Sessions),
                enter = fadeIn(tween(180)),
                exit = fadeOut(tween(120)),
                modifier = Modifier.padding(padding),
            ) {
                AnimatedContent(
                    targetState = currentTab,
                    transitionSpec = { fadeIn(tween(180)) togetherWith fadeOut(tween(120)) },
                    label = "tabs",
                ) { target ->
                    when (target) {
                        Tab.Sessions -> SessionsScreen(onOpenSession = { chatOpen = true })
                        Tab.Tasks -> TasksScreen()
                        Tab.Settings -> SettingsScreen()
                    }
                }
            }
        }
    }
}

@Composable
private fun navColors() = NavigationBarItemDefaults.colors(
    selectedIconColor = MaterialTheme.colorScheme.primary,
    selectedTextColor = MaterialTheme.colorScheme.primary,
    indicatorColor = MaterialTheme.colorScheme.primaryContainer,
    unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
    unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
)

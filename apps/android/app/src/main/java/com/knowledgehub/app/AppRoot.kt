package com.knowledgehub.app

import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.knowledgehub.core.auth.SessionEvent
import com.knowledgehub.feature.assistant.AssistantRoute
import com.knowledgehub.feature.editor.EditorRoute
import com.knowledgehub.feature.login.LoginRoute
import com.knowledgehub.feature.profile.DevicesRoute
import com.knowledgehub.feature.profile.NotificationsRoute
import com.knowledgehub.feature.profile.ProfileHomeRoute
import com.knowledgehub.feature.profile.SettingsRoute
import com.knowledgehub.feature.reader.ReaderRoute
import com.knowledgehub.feature.search.SearchRoute
import com.knowledgehub.feature.secretary.SecretaryDetailRoute
import com.knowledgehub.feature.secretary.SecretaryRoute
import com.knowledgehub.feature.space.InboxRoute
import com.knowledgehub.feature.space.RecycleBinRoute
import com.knowledgehub.feature.space.SpaceListRoute
import com.knowledgehub.feature.space.SpaceRoute
import com.knowledgehub.feature.uploads.ClipRoute
import com.knowledgehub.feature.uploads.JobDetailRoute
import com.knowledgehub.feature.uploads.TasksRoute
import com.knowledgehub.feature.uploads.UploadsRoute
import com.knowledgehub.feature.workbench.WorkbenchRoute

@Composable
fun AppRoot(vm: AppViewModel) {
    val start by vm.start.collectAsStateWithLifecycle()
    val gate by vm.gateState.collectAsStateWithLifecycle()
    val unread by vm.unread.collectAsStateWithLifecycle()
    val update by vm.update.collectAsStateWithLifecycle()
    val nav = rememberNavController()
    val currentStart by rememberUpdatedState(start)
    val context = LocalContext.current

    LaunchedEffect(Unit) {
        vm.messages.collect { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
    }

    LaunchedEffect(Unit) {
        vm.events.collect { event ->
            if (event is SessionEvent.AuthLost) {
                vm.markLoggedOut()
                nav.navigate("login") { popUpTo(0) }
            }
        }
    }
    LaunchedEffect(Unit) {
        vm.deepLinkSignal.collect {
            if (currentStart == StartState.Main) vm.takePendingLink()?.let { nav.openDeepLink(it) }
        }
    }
    LaunchedEffect(Unit) {
        vm.inboxSignal.collect {
            if (currentStart == StartState.Main && vm.takePendingInbox()) nav.openInbox()
        }
    }
    LaunchedEffect(start) {
        if (start == StartState.Main) {
            vm.takePendingLink()?.let { nav.openDeepLink(it) }
            if (vm.takePendingInbox()) nav.openInbox()
        }
    }

    when (start) {
        StartState.Loading -> Splash()
        else -> {
            val entry by nav.currentBackStackEntryAsState()
            val route = entry?.destination?.route
            val showBottomBar = route?.startsWith("main/") == true || route == "inbox"
            Scaffold(
                bottomBar = { if (showBottomBar) KhBottomBar(route, nav) },
            ) { insets ->
                Column(
                    modifier = Modifier
                        .padding(insets)
                        .consumeWindowInsets(insets),
                ) {
                    if (gate.blocked) VersionBanner(gate.required)
                    // 回收站里恢复/彻底删除后返回随手贴：导航回退会重建组合、跳过首屏刷新，这里显式补一次。
                    var inboxRefresh by remember { mutableStateOf(0) }
                    NavHost(
                        navController = nav,
                        startDestination = if (start == StartState.Main) "main/workbench" else "login",
                        modifier = Modifier.weight(1f),
                    ) {
                        composable("login") {
                            LoginRoute(
                                onLoggedIn = {
                                    vm.markLoggedIn()
                                    nav.navigate("main/workbench") { popUpTo(0) }
                                },
                            )
                        }
                        composable("main/workbench") {
                            WorkbenchRoute(
                                onOpenSpace = { nav.navigate("space/$it") },
                                onOpenPage = { nav.navigate("page/$it") },
                                onCreateNote = { nav.navigate("editor/new?spaceId=$it") },
                                onOpenInbox = { nav.navigate("inbox") { launchSingleTop = true } },
                                onOpenSearch = { nav.navigateMainTab("main/search") },
                                onOpenClip = { nav.navigate("clip") },
                                onOpenUploads = { nav.navigate("uploads") },
                                onOpenTasks = { nav.navigate("tasks") },
                                onOpenSecretary = { nav.navigate("secretary") { launchSingleTop = true } },
                                onOpenNotifications = { nav.navigate("notifications") },
                                unread = unread,
                            )
                        }
                        composable("inbox") {
                            InboxRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                                onOpenRecycleBin = { nav.navigate("inbox/trash") },
                                refreshKey = inboxRefresh,
                            )
                        }
                        composable("inbox/trash") {
                            RecycleBinRoute(
                                onBack = {
                                    inboxRefresh++
                                    nav.popBackStack()
                                },
                                onOpenContent = { nav.navigate("page/$it?trash=true") },
                            )
                        }
                        composable("main/spaces") {
                            SpaceListRoute(onOpenSpace = { nav.navigate("space/$it") })
                        }
                        composable("main/search") {
                            SearchRoute(onOpenPage = { nav.navigate("page/$it") })
                        }
                        composable("main/profile") {
                            ProfileHomeRoute(
                                onOpenNotifications = { nav.navigate("notifications") },
                                onOpenDevices = { nav.navigate("devices") },
                                onOpenSettings = { nav.navigate("settings") },
                                onLogout = {
                                    vm.logout()
                                    nav.navigate("login") { popUpTo(0) }
                                },
                            )
                        }
                        composable("space/{spaceId}") {
                            SpaceRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                                onOpenNewNote = { nav.navigate("editor/new?spaceId=$it") },
                                onOpenClip = { nav.navigate("clip?spaceId=$it") },
                                onOpenUploads = { nav.navigate("uploads?spaceId=$it") },
                            )
                        }
                        composable(
                            "page/{pageId}?trash={trash}",
                            arguments = listOf(
                                navArgument("pageId") { type = NavType.StringType },
                                navArgument("trash") {
                                    type = NavType.BoolType
                                    defaultValue = false
                                },
                            ),
                        ) {
                            ReaderRoute(
                                onBack = { nav.popBackStack() },
                                onEdit = { nav.navigate("page/$it/edit") },
                                onAsk = { nav.navigate("assistant/page/$it") },
                            )
                        }
                        composable("page/{pageId}/edit") {
                            EditorRoute(onBack = { nav.popBackStack() })
                        }
                        composable(
                            "editor/new?spaceId={spaceId}",
                            arguments = listOf(
                                navArgument("spaceId") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) {
                            EditorRoute(onBack = { nav.popBackStack() })
                        }
                        composable("assistant/page/{pageId}") {
                            AssistantRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                            )
                        }
                        composable(
                            "clip?spaceId={spaceId}",
                            arguments = listOf(
                                navArgument("spaceId") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) {
                            ClipRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                            )
                        }
                        composable(
                            "uploads?spaceId={spaceId}",
                            arguments = listOf(
                                navArgument("spaceId") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) {
                            UploadsRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                            )
                        }
                        composable("tasks") {
                            TasksRoute(
                                onBack = { nav.popBackStack() },
                                onOpenJob = { nav.navigate("tasks/$it") },
                            )
                        }
                        composable("tasks/{jobId}") {
                            JobDetailRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                            )
                        }
                        composable("secretary") {
                            SecretaryRoute(
                                onBack = { nav.popBackStack() },
                                onOpenTask = { nav.navigate("secretary/$it") },
                            )
                        }
                        composable("secretary/{taskId}") {
                            SecretaryDetailRoute(onBack = { nav.popBackStack() })
                        }
                        composable("devices") {
                            DevicesRoute(
                                onBack = { nav.popBackStack() },
                                onSignedOut = {
                                    vm.markLoggedOut()
                                    nav.navigate("login") { popUpTo(0) }
                                },
                            )
                        }
                        composable(
                            "notifications?highlight={highlight}",
                            arguments = listOf(
                                navArgument("highlight") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) {
                            NotificationsRoute(
                                onBack = { nav.popBackStack() },
                                onOpenPage = { nav.navigate("page/$it") },
                            )
                        }
                        composable("settings") {
                            SettingsRoute(
                                versionName = BuildConfig.VERSION_NAME,
                                minVersion = gate.required,
                                blocked = gate.blocked,
                                onBack = { nav.popBackStack() },
                                onCheckUpdate = { vm.checkForUpdate(manual = true) },
                                onServerChanged = {
                                    vm.serverChanged()
                                    nav.navigate("login") { popUpTo(0) }
                                },
                            )
                        }
                    }
                }
            }
            update?.let { state ->
                UpdateDialog(
                    state = state,
                    forced = gate.blocked,
                    onStart = vm::startUpdate,
                    onDismiss = vm::dismissUpdate,
                )
            }
        }
    }
}

private fun NavHostController.openDeepLink(raw: String): Boolean {
    val uri = runCatching { Uri.parse(raw) }.getOrNull() ?: return false
    val host = listOfNotNull(uri.host?.takeIf { it.isNotBlank() })
    val segments = (if (uri.scheme == "kh") host else emptyList()) +
        uri.pathSegments.filter { it.isNotBlank() }
    return when (segments.firstOrNull()) {
        "pages" -> segments.getOrNull(1)?.let { navigate("page/$it"); true } ?: false
        "tasks" -> segments.getOrNull(1)?.let { navigate("tasks/$it"); true } ?: false
        "inbox" -> {
            openInbox()
            true
        }
        "notifications" -> {
            val id = segments.getOrNull(1)
            navigate(if (id != null) "notifications?highlight=$id" else "notifications")
            true
        }
        "secretary" -> {
            val id = segments.getOrNull(1)
            navigate(if (id != null) "secretary/$id" else "secretary") { launchSingleTop = true }
            true
        }
        else -> false
    }
}

private fun NavHostController.openInbox() {
    navigate("inbox") { launchSingleTop = true }
}

@Composable
private fun UpdateDialog(
    state: UpdateUiState,
    forced: Boolean,
    onStart: () -> Unit,
    onDismiss: () -> Unit,
) {
    val update = state.update
    AlertDialog(
        onDismissRequest = { if (!forced && !state.downloading) onDismiss() },
        title = { Text("发现新版本 ${update.versionName}") },
        text = {
            Column {
                if (update.notes.isNotBlank()) {
                    Text(update.notes, style = MaterialTheme.typography.bodyMedium)
                    Spacer(Modifier.height(8.dp))
                }
                Text(
                    "安装包 ${formatSize(update.size)}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                when {
                    state.error != null -> {
                        Spacer(Modifier.height(8.dp))
                        Text(state.error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    }
                    state.downloading -> {
                        Spacer(Modifier.height(12.dp))
                        LinearProgressIndicator(progress = { state.percent / 100f }, modifier = Modifier.fillMaxWidth())
                        Spacer(Modifier.height(4.dp))
                        Text("正在下载 ${state.percent}%", style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (forced) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "当前版本低于服务器要求，请完成升级后继续使用。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onStart, enabled = !state.downloading) {
                Text(
                    when {
                        state.downloading -> "下载中"
                        state.error != null -> "重试"
                        else -> "立即更新"
                    },
                )
            }
        },
        dismissButton = if (forced) {
            null
        } else {
            {
                TextButton(onClick = onDismiss, enabled = !state.downloading) { Text("稍后") }
            }
        },
    )
}

private fun formatSize(bytes: Long): String = when {
    bytes >= 1024L * 1024 * 1024 -> String.format("%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
    bytes >= 1024L * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    bytes >= 1024 -> String.format("%.1f KB", bytes / 1024.0)
    else -> "$bytes B"
}

@Composable
private fun VersionBanner(required: String?) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.errorContainer)
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Text(
            "当前版本过低（需 ≥${required ?: "-"}），写入操作已停用，请升级 APP",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onErrorContainer,
        )
    }
}

private data class MainTab(val route: String, val label: String, val icon: ImageVector)

private val mainTabs = listOf(
    MainTab("main/workbench", "工作台", Icons.Filled.Home),
    MainTab("inbox", "随手贴", Icons.Filled.Edit),
    MainTab("main/search", "搜索", Icons.Filled.Search),
    MainTab("main/profile", "我的", Icons.Filled.Person),
)

@Composable
private fun KhBottomBar(currentRoute: String?, nav: NavHostController) {
    Surface(tonalElevation = 3.dp) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .height(52.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            mainTabs.forEach { tab ->
                val selected = currentRoute == tab.route
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                        ) { nav.navigateMainTab(tab.route) },
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .size(width = 56.dp, height = 30.dp)
                            .background(
                                if (selected) MaterialTheme.colorScheme.primaryContainer else Color.Transparent,
                                RoundedCornerShape(15.dp),
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            tab.icon,
                            contentDescription = tab.label,
                            modifier = Modifier.size(22.dp),
                            tint = if (selected) {
                                MaterialTheme.colorScheme.onPrimaryContainer
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                        )
                    }
                }
            }
        }
    }
}

private fun NavHostController.navigateMainTab(route: String) {
    navigate(route) {
        popUpTo("main/workbench") { saveState = true }
        launchSingleTop = true
        restoreState = true
    }
}

@Composable
private fun Splash() {
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        CircularProgressIndicator()
        Spacer(Modifier.height(16.dp))
        Text("正在恢复会话…", style = MaterialTheme.typography.bodyMedium)
    }
}

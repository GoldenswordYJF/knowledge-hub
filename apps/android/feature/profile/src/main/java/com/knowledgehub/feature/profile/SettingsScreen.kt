package com.knowledgehub.feature.profile

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.datastore.AppPreferences
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SettingsRoute(
    versionName: String,
    minVersion: String?,
    blocked: Boolean,
    onBack: () -> Unit,
    onCheckUpdate: () -> Unit,
    onServerChanged: () -> Unit,
    viewModel: SettingsViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var showServerDialog by rememberSaveable { mutableStateOf(false) }
    var pendingServer by remember { mutableStateOf<String?>(null) }
    var showCacheConfirm by remember { mutableStateOf(false) }

    LaunchedEffect(state.message) {
        val text = state.message ?: return@LaunchedEffect
        snackbar.showSnackbar(text)
        viewModel.consumeMessage()
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("设置") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
            )
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { insets ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
        ) {
            if (blocked) {
                Text(
                    "当前版本低于服务器要求（≥${minVersion ?: "-"}），写入操作已停用，请升级 APP。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                Spacer(Modifier.height(16.dp))
            }

            SectionTitle("服务器")
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("当前地址", style = MaterialTheme.typography.bodyLarge)
                    Text(
                        state.server.ifBlank { "未设置" },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                OutlinedButton(onClick = { showServerDialog = true }, enabled = !state.busy) {
                    Text("更换")
                }
            }

            Spacer(Modifier.height(20.dp))
            SectionTitle("外观")
            SwitchRow(
                title = "深色模式",
                subtitle = "跟随手动选择，不随系统自动切换",
                checked = state.dark,
                onCheckedChange = viewModel::setDark,
            )

            Spacer(Modifier.height(20.dp))
            SectionTitle("安全")
            SwitchRow(
                title = "截图保护",
                subtitle = "阻止截屏与最近任务缩略图泄露内容",
                checked = state.screenshotProtect,
                onCheckedChange = viewModel::setScreenshotProtect,
            )

            Spacer(Modifier.height(20.dp))
            SectionTitle("上传")
            SwitchRow(
                title = "仅 Wi-Fi 上传",
                subtitle = "移动网络下暂停上传队列",
                checked = state.wifiOnly,
                onCheckedChange = viewModel::setWifiOnly,
            )

            Spacer(Modifier.height(20.dp))
            SectionTitle("搜索历史")
            Text("保留时长", style = MaterialTheme.typography.bodyLarge)
            Text(
                "仅保存在本机；超过时长的记录自动清理，“不记录”会清空现有记录",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                historyRetentionOptions.forEach { (days, label) ->
                    FilterChip(
                        selected = state.historyRetention == days,
                        onClick = { viewModel.setHistoryRetention(days) },
                        label = { Text(label) },
                    )
                }
            }
            HorizontalDivider(Modifier.padding(top = 10.dp))

            Spacer(Modifier.height(20.dp))
            SectionTitle("缓存")
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("本地缓存", style = MaterialTheme.typography.bodyLarge)
                    Text(
                        formatBytes(state.cacheBytes),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                OutlinedButton(onClick = { showCacheConfirm = true }, enabled = !state.busy) {
                    Text("清除")
                }
            }

            Spacer(Modifier.height(20.dp))
            SectionTitle("关于")
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("版本 $versionName", style = MaterialTheme.typography.bodyLarge)
                    if (minVersion != null) {
                        Text(
                            "服务器要求 ≥ $minVersion",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                OutlinedButton(onClick = onCheckUpdate) { Text("检查更新") }
            }
        }
    }

    if (showServerDialog) {
        var input by remember { mutableStateOf(state.server) }
        AlertDialog(
            onDismissRequest = { showServerDialog = false },
            title = { Text("更换服务器") },
            text = {
                Column {
                    Text(
                        "更换后需重新登录，旧令牌与本地缓存将被清除。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = input,
                        onValueChange = { input = it },
                        singleLine = true,
                        label = { Text("服务器地址") },
                        placeholder = { Text("https://kh.example.com") },
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    showServerDialog = false
                    pendingServer = input
                }) { Text("继续") }
            },
            dismissButton = {
                TextButton(onClick = { showServerDialog = false }) { Text("取消") }
            },
        )
    }

    pendingServer?.let { server ->
        AlertDialog(
            onDismissRequest = { pendingServer = null },
            title = { Text("确认更换服务器") },
            text = { Text("将退出当前账号并清除本地缓存，确定切换到 $server 吗？") },
            confirmButton = {
                TextButton(onClick = {
                    pendingServer = null
                    viewModel.changeServer(server) { error ->
                        if (error == null) onServerChanged() else scope.launch { snackbar.showSnackbar(error) }
                    }
                }) { Text("更换并重新登录") }
            },
            dismissButton = {
                TextButton(onClick = { pendingServer = null }) { Text("取消") }
            },
        )
    }

    if (showCacheConfirm) {
        AlertDialog(
            onDismissRequest = { showCacheConfirm = false },
            title = { Text("清除本地缓存") },
            text = { Text("将删除离线目录、页面缓存与本地草稿；未提交的草稿会丢失，确定继续？") },
            confirmButton = {
                TextButton(onClick = {
                    showCacheConfirm = false
                    viewModel.clearCache()
                }) { Text("清除") }
            },
            dismissButton = {
                TextButton(onClick = { showCacheConfirm = false }) { Text("取消") }
            },
        )
    }
}

private val historyRetentionOptions = listOf(
    AppPreferences.HISTORY_OFF to "不记录",
    7 to "7 天",
    30 to "30 天",
    90 to "90 天",
    AppPreferences.HISTORY_FOREVER to "永久",
)

@Composable
private fun SectionTitle(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    Spacer(Modifier.height(6.dp))
}

@Composable
private fun SwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
    HorizontalDivider(Modifier.padding(top = 10.dp))
}

private fun formatBytes(bytes: Long): String = when {
    bytes >= 1024 * 1024 -> String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    bytes >= 1024 -> String.format("%.1f KB", bytes / 1024.0)
    else -> "$bytes B"
}

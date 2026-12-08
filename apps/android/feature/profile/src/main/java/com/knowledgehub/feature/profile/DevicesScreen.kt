package com.knowledgehub.feature.profile

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.model.DeviceInfo
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
fun DevicesRoute(
    onBack: () -> Unit,
    onSignedOut: () -> Unit,
    viewModel: DeviceListViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    LaunchedEffect(state.signedOut) {
        if (state.signedOut) onSignedOut()
    }
    DevicesScreen(
        state = state,
        onBack = onBack,
        onRefresh = viewModel::refresh,
        onRevoke = viewModel::revoke,
        onRevokeAll = viewModel::revokeAll,
        onMessageShown = viewModel::consumeMessage,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DevicesScreen(
    state: DevicesUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onRevoke: (DeviceInfo) -> Unit,
    onRevokeAll: () -> Unit,
    onMessageShown: () -> Unit,
) {
    val snackbarHostState = remember { SnackbarHostState() }
    var confirmTarget by remember { mutableStateOf<DeviceInfo?>(null) }
    var confirmAll by remember { mutableStateOf(false) }

    LaunchedEffect(state.message) {
        val message = state.message ?: return@LaunchedEffect
        snackbarHostState.showSnackbar(message)
        onMessageShown()
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            TopAppBar(
                title = { Text("设备管理") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
            )
        },
    ) { insets ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets),
        ) {
            when {
                state.loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                state.devices.isEmpty() -> Text(
                    "暂无设备记录，下拉刷新",
                    modifier = Modifier.align(Alignment.Center),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                else -> LazyColumn(Modifier.fillMaxSize()) {
                    items(state.devices, key = { it.id }) { device ->
                        DeviceRow(
                            device = device,
                            enabled = !state.busy,
                            onRevoke = { confirmTarget = device },
                        )
                        HorizontalDivider()
                    }
                    item {
                        Column(Modifier.padding(24.dp)) {
                            TextButton(
                                onClick = { confirmAll = true },
                                enabled = !state.busy,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text("注销全部设备", color = MaterialTheme.colorScheme.error)
                            }
                            Spacer(Modifier.height(8.dp))
                            TextButton(onClick = onRefresh, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
                                Text("刷新")
                            }
                        }
                    }
                }
            }
        }
    }

    confirmTarget?.let { device ->
        AlertDialog(
            onDismissRequest = { confirmTarget = null },
            title = { Text("注销设备") },
            text = { Text("确定注销「${device.deviceName ?: device.id}」？该设备需要重新登录。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmTarget = null
                    onRevoke(device)
                }) { Text("注销") }
            },
            dismissButton = { TextButton(onClick = { confirmTarget = null }) { Text("取消") } },
        )
    }

    if (confirmAll) {
        AlertDialog(
            onDismissRequest = { confirmAll = false },
            title = { Text("注销全部设备") },
            text = { Text("包括当前设备在内的所有登录会话都会失效，需要重新登录。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmAll = false
                    onRevokeAll()
                }) { Text("全部注销") }
            },
            dismissButton = { TextButton(onClick = { confirmAll = false }) { Text("取消") } },
        )
    }
}

@Composable
private fun DeviceRow(device: DeviceInfo, enabled: Boolean, onRevoke: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    device.deviceName?.takeIf { it.isNotBlank() } ?: "未命名设备",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (device.current) {
                    Surface(
                        color = MaterialTheme.colorScheme.primary,
                        shape = MaterialTheme.shapes.small,
                        modifier = Modifier.padding(start = 8.dp),
                    ) {
                        Text(
                            "当前设备",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onPrimary,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.height(2.dp))
            Text(
                buildString {
                    device.platform?.let { append(it).append(" · ") }
                    append("最近活跃 ").append(formatTime(device.lastSeenAt ?: device.createdAt))
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        IconButton(onClick = onRevoke, enabled = enabled) {
            Icon(Icons.Filled.Delete, contentDescription = "注销该设备", tint = MaterialTheme.colorScheme.error)
        }
    }
}

private val displayFormatter: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(ZoneId.systemDefault())

private fun formatTime(raw: String?): String {
    if (raw.isNullOrBlank()) return "未知"
    return runCatching { displayFormatter.format(Instant.parse(raw)) }.getOrElse { raw }
}

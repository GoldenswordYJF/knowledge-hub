package com.knowledgehub.feature.uploads

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.ui.jobStatusLabel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ClipRoute(
    onBack: () -> Unit,
    onOpenPage: (String) -> Unit,
    viewModel: ClipViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var menuOpen by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.phase, state.pageId) {
        if (state.phase == ClipPhase.READY) {
            state.pageId?.let(onOpenPage)
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("剪藏链接") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
            )
        },
    ) { insets ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(insets)
                .imePadding()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OutlinedTextField(
                value = state.url,
                onValueChange = viewModel::onUrlChange,
                modifier = Modifier.fillMaxWidth(),
                label = { Text("网页链接") },
                placeholder = { Text("https://…") },
                singleLine = true,
                enabled = state.phase != ClipPhase.SUBMITTING && state.phase != ClipPhase.POLLING,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { viewModel.submit() }),
            )

            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("保存到", style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.width(12.dp))
                Box {
                    OutlinedButton(
                        onClick = { menuOpen = true },
                        enabled = state.phase != ClipPhase.SUBMITTING && state.phase != ClipPhase.POLLING,
                    ) {
                        Text(state.spaces.firstOrNull { it.id == state.spaceId }?.name ?: "选择空间")
                    }
                    DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                        state.spaces.forEach { space ->
                            DropdownMenuItem(
                                text = { Text(space.name) },
                                onClick = {
                                    menuOpen = false
                                    viewModel.selectSpace(space.id)
                                },
                            )
                        }
                    }
                }
            }

            Button(
                onClick = viewModel::submit,
                enabled = state.phase != ClipPhase.SUBMITTING && state.phase != ClipPhase.POLLING,
                modifier = Modifier.fillMaxWidth(),
            ) { Text("提交剪藏") }

            when (state.phase) {
                ClipPhase.SUBMITTING, ClipPhase.POLLING -> {
                    val status = state.jobStatus
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.width(20.dp))
                        Spacer(Modifier.width(12.dp))
                        Text(
                            if (status != null) "后台状态：${jobStatusLabel(status)}" else "正在提交…",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
                ClipPhase.FAILED -> Column {
                    state.error?.let {
                        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
                    }
                    TextButton(onClick = viewModel::retry) { Text("重试") }
                }
                ClipPhase.READY -> Text(
                    "剪藏已完成，正在打开…",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
                ClipPhase.IDLE -> Text(
                    "链接只做单页抓取，不做递归。白名单外站点会被拒绝。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

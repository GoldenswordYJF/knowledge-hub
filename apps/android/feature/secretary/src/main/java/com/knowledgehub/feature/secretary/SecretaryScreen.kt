package com.knowledgehub.feature.secretary

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.knowledgehub.core.network.SecretaryTaskDto
import com.knowledgehub.core.ui.KhInputBar
import java.time.ZonedDateTime

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SecretaryRoute(onBack: () -> Unit, onOpenTask: (String) -> Unit, viewModel: SecretaryViewModel = hiltViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    var pendingDelete by remember { mutableStateOf<SecretaryTaskDto?>(null) }
    LifecycleResumeEffect(Unit) {
        viewModel.load()
        onPauseOrDispose { }
    }
    state.dependencyOpenTask?.let { task ->
        AlertDialog(
            onDismissRequest = viewModel::dismissDependencyDialog,
            title = { Text("存在未完成的前置任务") },
            text = { Text("「${task.title}」还有前置任务未完成，仍要标记完成吗？") },
            confirmButton = { TextButton(onClick = viewModel::confirmForceDone) { Text("仍要完成") } },
            dismissButton = { TextButton(onClick = viewModel::dismissDependencyDialog) { Text("取消") } },
        )
    }
    pendingDelete?.let { task ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("删除任务") },
            text = { Text("确定删除「${task.title}」？") },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.delete(task)
                    pendingDelete = null
                }) { Text("删除") }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = null }) { Text("取消") } },
        )
    }
    Scaffold(topBar = { TopAppBar(title = { Text("小秘书") }, navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") } }) }) { insets ->
        LazyColumn(
            Modifier.fillMaxSize().padding(insets),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item {
                KhInputBar(
                    value = state.input,
                    onValueChange = viewModel::onInput,
                    placeholder = "例如：周五前把季度报告发给老王",
                    actionIcon = Icons.Filled.Add,
                    actionDescription = "整理",
                    onAction = viewModel::extract,
                    modifier = Modifier.fillMaxWidth(),
                    hint = if (state.busy) "整理中…" else "一句话记下来，自动拆成任务",
                    enabled = !state.busy,
                    actionEnabled = state.input.isNotBlank(),
                )
                state.error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp)) }
            }
            if (state.drafts.isNotEmpty()) {
                item {
                    Text("待确认", style = MaterialTheme.typography.titleMedium)
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        state.drafts.forEachIndexed { i, d ->
                            Card(Modifier.fillMaxWidth()) {
                                Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Checkbox(
                                            checked = d.include,
                                            onCheckedChange = { v -> viewModel.updateDraft(i) { it.copy(include = v) } },
                                        )
                                        OutlinedTextField(
                                            value = d.title,
                                            onValueChange = { v -> viewModel.updateDraft(i) { it.copy(title = v) } },
                                            modifier = Modifier.weight(1f),
                                            singleLine = true,
                                        )
                                    }
                                    OutlinedTextField(
                                        value = d.detail,
                                        onValueChange = { v -> viewModel.updateDraft(i) { it.copy(detail = v) } },
                                        modifier = Modifier.fillMaxWidth(),
                                        minLines = 2,
                                        label = { Text("备注（可留空）") },
                                        placeholder = { Text("备注（可留空）") },
                                    )
                                    DueField(
                                        value = d.dueAt.orEmpty(),
                                        onValueChange = { v -> viewModel.updateDraft(i) { it.copy(dueAt = v.ifBlank { null }) } },
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        listOf("low" to "低", "normal" to "普通", "high" to "高").forEach { (value, label) ->
                                            FilterChip(
                                                selected = d.priority == value,
                                                onClick = { viewModel.updateDraft(i) { it.copy(priority = value) } },
                                                label = { Text(label) },
                                            )
                                        }
                                    }
                                    d.question?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
                                }
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = viewModel::confirmDrafts, enabled = !state.busy) { Text("全部加入任务") }
                    }
                }
            }
            if (state.loading && state.tasks.isEmpty()) {
                item {
                    Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalArrangement = Arrangement.Center) {
                        CircularProgressIndicator(Modifier.padding(8.dp))
                    }
                }
            } else if (state.tasks.isEmpty() && state.drafts.isEmpty()) {
                item {
                    Text(
                        "还没有任务。写一句话，我来帮你拆成待办。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            TaskBuckets.group(state.tasks, ZonedDateTime.now()).forEach { group ->
                item(key = "bucket-${group.bucket.name}") {
                    Text("${group.bucket.label} (${group.items.size})", style = MaterialTheme.typography.titleSmall)
                }
                items(group.items, key = { it.id }) { task ->
                    ListItem(
                        headlineContent = { Text(task.title) },
                        supportingContent = {
                            Text(
                                listOfNotNull(
                                    task.dueAt ?: "无日期",
                                    if (task.openDeps > 0) "前置 ${task.openDeps}" else null,
                                    TaskBuckets.progressText(task)?.let { "子任务 $it" },
                                ).joinToString(" · "),
                            )
                        },
                        trailingContent = {
                            Row {
                                TextButton(onClick = { viewModel.setStatus(task, if (task.status == "done") "planned" else "done") }) {
                                    Text(if (task.status == "done") "恢复" else "完成")
                                }
                                TextButton(onClick = { pendingDelete = task }) { Text("删除") }
                            }
                        },
                        modifier = Modifier.clickable { onOpenTask(task.id) },
                    )
                }
            }
        }
    }
}

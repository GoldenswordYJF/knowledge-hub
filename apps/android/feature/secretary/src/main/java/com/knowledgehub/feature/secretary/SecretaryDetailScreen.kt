package com.knowledgehub.feature.secretary

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val editorZone: ZoneId = ZoneId.systemDefault()
private val editorFormat: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")

/** 后端返回 UTC ISO；编辑器展示本地时间（后端同样接受这种无时区写法）。 */
internal fun toLocalInput(iso: String?): String {
    if (iso == null) return ""
    val at = runCatching { OffsetDateTime.parse(iso) }.getOrNull() ?: return ""
    return at.atZoneSameInstant(editorZone).format(editorFormat)
}

internal fun fromLocalInput(value: String): String =
    LocalDateTime.parse(value).atZone(editorZone).toOffsetDateTime().toString()

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SecretaryDetailRoute(onBack: () -> Unit, viewModel: SecretaryDetailViewModel = hiltViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    LaunchedEffect(Unit) { viewModel.load() }
    var title by remember(state.detail) { mutableStateOf(state.detail?.task?.title.orEmpty()) }
    var detailText by remember(state.detail) { mutableStateOf(state.detail?.task?.detail.orEmpty()) }
    var dueInput by remember(state.detail) { mutableStateOf(toLocalInput(state.detail?.task?.dueAt)) }
    var priority by remember(state.detail) { mutableStateOf(state.detail?.task?.priority ?: "normal") }
    var pendingDelete by remember { mutableStateOf(false) }
    var localError by remember { mutableStateOf<String?>(null) }

    if (state.dependencyOpen) {
        AlertDialog(
            onDismissRequest = viewModel::dismissDependencyDialog,
            title = { Text("存在未完成的前置任务") },
            text = { Text("建议先完成前置任务。仍要将本任务标记完成吗？") },
            confirmButton = { TextButton(onClick = viewModel::confirmForce) { Text("仍要完成") } },
            dismissButton = { TextButton(onClick = viewModel::dismissDependencyDialog) { Text("取消") } },
        )
    }
    if (pendingDelete) {
        AlertDialog(
            onDismissRequest = { pendingDelete = false },
            title = { Text("删除任务") },
            text = { Text("确定删除该任务？此操作不可撤销。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = false
                    viewModel.delete(onBack)
                }) { Text("删除") }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = false }) { Text("取消") } },
        )
    }

    Scaffold(topBar = {
        TopAppBar(
            title = { Text(state.detail?.task?.title ?: "任务详情", maxLines = 1, overflow = TextOverflow.Ellipsis) },
            navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") } },
        )
    }) { insets ->
        Column(
            Modifier.fillMaxSize().padding(insets).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OutlinedTextField(value = title, onValueChange = { title = it }, label = { Text("标题") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(
                value = detailText,
                onValueChange = { detailText = it },
                label = { Text("详情") },
                minLines = 3,
                modifier = Modifier.fillMaxWidth(),
            )
            DueField(value = dueInput, onValueChange = { dueInput = it }, modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                FilterChip(selected = priority == "high", onClick = { priority = "high" }, label = { Text("高") })
                FilterChip(selected = priority == "normal", onClick = { priority = "normal" }, label = { Text("普通") })
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        val raw = dueInput.trim()
                        val due = if (raw.isEmpty()) null else runCatching { fromLocalInput(raw) }.getOrNull()
                        if (raw.isNotEmpty() && due == null) {
                            localError = "截止时间格式应为 yyyy-MM-ddTHH:mm"
                        } else {
                            localError = null
                            viewModel.patch(buildJsonObject {
                                put("title", JsonPrimitive(title))
                                put("detail", JsonPrimitive(detailText))
                                put("dueAt", due?.let { JsonPrimitive(it) } ?: JsonNull)
                                put("priority", JsonPrimitive(priority))
                            })
                        }
                    },
                    enabled = !state.busy,
                ) { Text("保存") }
                OutlinedButton(
                    onClick = { viewModel.patch(buildJsonObject { put("status", JsonPrimitive("done")) }) },
                    enabled = !state.busy && state.detail?.task?.status != "done",
                ) { Text("完成") }
                OutlinedButton(
                    onClick = { viewModel.patch(buildJsonObject { put("status", JsonPrimitive("cancelled")) }) },
                    enabled = !state.busy && state.detail?.task?.status != "done" && state.detail?.task?.status != "cancelled",
                ) { Text("取消任务") }
                OutlinedButton(onClick = viewModel::decompose, enabled = !state.busy) { Text("AI 拆解") }
            }
            state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            localError?.let { Text(it, color = MaterialTheme.colorScheme.error) }

            val detail = state.detail ?: return@Column
            Text("前置任务", style = MaterialTheme.typography.titleMedium)
            if (detail.dependsOn.isEmpty()) Text("暂无", color = MaterialTheme.colorScheme.onSurfaceVariant)
            detail.dependsOn.forEach { ref ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(ref.title, modifier = Modifier.weight(1f))
                    TextButton(onClick = { viewModel.setDeps(detail.dependsOn.filter { it.id != ref.id }.map { it.id }) }) { Text("移除") }
                }
            }
            val candidates = state.all.filter { t -> t.id != detail.task.id && detail.dependsOn.none { it.id == t.id } }
            if (candidates.isNotEmpty()) {
                Text("添加前置", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                candidates.take(10).forEach { t ->
                    TextButton(onClick = { viewModel.setDeps(detail.dependsOn.map { it.id } + t.id) }) { Text("+ ${t.title}") }
                }
            }

            Text("后置任务", style = MaterialTheme.typography.titleMedium)
            if (detail.blocks.isEmpty()) Text("暂无", color = MaterialTheme.colorScheme.onSurfaceVariant)
            detail.blocks.forEach { Text(it.title) }

            Text(
                "子任务 ${detail.children.count { it.status == "done" }}/${detail.children.size}",
                style = MaterialTheme.typography.titleMedium,
            )
            if (detail.children.isEmpty()) Text("暂无", color = MaterialTheme.colorScheme.onSurfaceVariant)
            detail.children.forEach { Text("${it.title} · ${it.status}") }

            Text("所属目标", style = MaterialTheme.typography.titleMedium)
            Text(detail.parent?.title ?: "无")

            if (state.drafts.isNotEmpty()) {
                Text("拆解草稿", style = MaterialTheme.typography.titleMedium)
                state.drafts.forEach { d -> Text("· ${d.title}") }
                Button(onClick = viewModel::applyDecompose, enabled = !state.busy) { Text("加入子任务") }
            }

            TextButton(onClick = { pendingDelete = true }, enabled = !state.busy) { Text("删除任务") }
        }
    }
}

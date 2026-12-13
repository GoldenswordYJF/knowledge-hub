package com.knowledgehub.feature.secretary

import androidx.compose.foundation.layout.Row
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

internal val dueEditorFormat: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")

/** 手写与选择器共用 yyyy-MM-ddTHH:mm；只有日期时按 09:00，留空表示无截止时间。 */
internal fun parseDueEditorValue(value: String): LocalDateTime? {
    val v = value.trim()
    if (v.isEmpty()) return null
    runCatching { LocalDateTime.parse(v, dueEditorFormat) }.getOrNull()?.let { return it }
    runCatching { LocalDate.parse(v).atTime(9, 0) }.getOrNull()?.let { return it }
    return null
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DueField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String = "截止",
) {
    val parsed = parseDueEditorValue(value)
    val baseDate = parsed?.toLocalDate() ?: LocalDate.now()
    val baseTime = parsed?.toLocalTime() ?: LocalTime.of(9, 0)
    var showDate by remember { mutableStateOf(false) }
    var showTime by remember { mutableStateOf(false) }
    var pickedDate by remember { mutableStateOf<LocalDate?>(null) }

    if (showDate) {
        val state = rememberDatePickerState(
            initialSelectedDateMillis = baseDate.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
        )
        DatePickerDialog(
            onDismissRequest = { showDate = false },
            confirmButton = {
                TextButton(onClick = {
                    pickedDate = state.selectedDateMillis
                        ?.let { Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate() }
                        ?: baseDate
                    showDate = false
                    showTime = true
                }) { Text("下一步") }
            },
            dismissButton = { TextButton(onClick = { showDate = false }) { Text("取消") } },
        ) { DatePicker(state = state) }
    }

    if (showTime) {
        val state = rememberTimePickerState(
            initialHour = baseTime.hour,
            initialMinute = baseTime.minute,
            is24Hour = true,
        )
        AlertDialog(
            onDismissRequest = {
                showTime = false
                pickedDate?.let { onValueChange(it.atTime(baseTime).format(dueEditorFormat)) }
            },
            title = { Text("选择时间") },
            text = { TimePicker(state = state) },
            confirmButton = {
                TextButton(onClick = {
                    showTime = false
                    pickedDate?.let { onValueChange(it.atTime(state.hour, state.minute).format(dueEditorFormat)) }
                }) { Text("确定") }
            },
            dismissButton = {
                TextButton(onClick = {
                    showTime = false
                    pickedDate?.let { onValueChange(it.atTime(baseTime).format(dueEditorFormat)) }
                }) { Text("只选日期") }
            },
        )
    }

    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier,
        singleLine = true,
        label = { Text("$label yyyy-MM-ddTHH:mm") },
        placeholder = { Text("可手写，或点右侧选日期") },
        trailingIcon = {
            Row {
                if (value.isNotBlank()) {
                    IconButton(onClick = { onValueChange("") }) { Icon(Icons.Filled.Clear, "清除日期") }
                }
                IconButton(onClick = { showDate = true }) { Icon(Icons.Filled.DateRange, "选择日期") }
            }
        },
    )
}

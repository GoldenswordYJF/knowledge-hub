package com.knowledgehub.core.data

import com.knowledgehub.core.network.SyncItemDto
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncMappingTest {

    private fun item(json: String): SyncItemDto {
        val obj = Json.parseToJsonElement(json).jsonObject
        return SyncItemDto(
            entityType = obj["entityType"]?.toString()?.trim('"') ?: "page",
            entityId = obj["entityId"]?.toString()?.trim('"') ?: "",
            op = obj["op"]?.toString()?.trim('"') ?: "upsert",
            data = obj["data"]?.jsonObject,
        )
    }

    @Test
    fun parsesUpsertPayloadIntoEntityAndContent() {
        val dto = item(
            """
            {"entityType":"page","entityId":"p1","op":"upsert","data":{
              "id":"p1","spaceId":"s1","parentId":null,"type":"note","title":"标题",
              "status":"active","slug":"note-1","position":3,"revision":7,
              "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-02-01T00:00:00.000Z",
              "content":{"schema":"markdown-v1","markdown":"# 你好","size":"12",
                "pages":[],"filename":null,"mime":null,"status":"ready"}
            }}
            """.trimIndent(),
        )
        val payload = dto.toPayload()!!
        val entity = payload.toEntity(existingLevel = "editor", fallbackLevel = "viewer")
        assertEquals("p1", entity.id)
        assertEquals("s1", entity.spaceId)
        assertEquals(7, entity.revision)
        assertEquals("editor", entity.myLevel)
        assertEquals(3, entity.position)

        val content = payload.toContentEntity()!!
        assertEquals("markdown-v1", content.schema)
        assertEquals("# 你好", content.markdown)
        assertEquals(12L, content.size)
        assertTrue(content.pageTextsJson.startsWith("["))
    }

    @Test
    fun newPageFallsBackToSpaceLevel() {
        val dto = item(
            """{"entityType":"page","entityId":"p2","op":"upsert","data":{
               "id":"p2","spaceId":"s1","type":"note","title":"t","revision":1}}""",
        )
        val payload = dto.toPayload()!!
        assertEquals("viewer", payload.toEntity(existingLevel = null, fallbackLevel = "viewer").myLevel)
        assertNull(payload.toContentEntity())
    }

    @Test
    fun deleteItemHasNoContentAndLevelsFollowRole() {
        val dto = item(
            """{"entityType":"page","entityId":"p3","op":"delete","data":{
               "id":"p3","spaceId":"s1","deletedAt":"2026-02-01T00:00:00.000Z"}}""",
        )
        assertEquals("delete", dto.op)
        assertEquals("p3", dto.entityId)
        assertEquals("editor", editorLevelOf("owner"))
        assertEquals("editor", editorLevelOf("editor"))
        assertEquals("viewer", editorLevelOf("viewer"))
        assertEquals("viewer", editorLevelOf(null))
    }

    @Test
    fun rejectsMalformedPayload() {
        assertNull(SyncItemDto(entityType = "page", entityId = "x").toPayload())
        assertNull(
            SyncItemDto(
                entityType = "page",
                entityId = "y",
                data = emptyMap<String, JsonElement>(),
            ).toPayload(),
        )
    }
}

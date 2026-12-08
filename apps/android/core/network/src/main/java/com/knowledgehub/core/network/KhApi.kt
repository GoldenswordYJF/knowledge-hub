package com.knowledgehub.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.MultipartBody
import okhttp3.RequestBody
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.Multipart
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Part
import retrofit2.http.Path
import retrofit2.http.Query

interface KhApi {
    @POST("auth/device/login")
    suspend fun deviceLogin(@Body body: DeviceLoginRequest): SessionDto

    @POST("auth/device/refresh")
    suspend fun deviceRefresh(@Body body: RefreshRequest): SessionDto

    @POST("auth/device/logout")
    suspend fun deviceLogout(@Body body: RefreshRequest)

    @GET("client/config")
    suspend fun clientConfig(): ClientConfigDto

    @GET("auth/devices")
    suspend fun devices(): List<DeviceDto>

    @DELETE("auth/devices/{id}")
    suspend fun revokeDevice(@Path("id") id: String)

    @DELETE("auth/devices")
    suspend fun revokeAllDevices()

    @GET("spaces")
    suspend fun spaces(): List<SpaceDto>

    @POST("spaces/inbox")
    suspend fun ensureInbox(): SpaceDto

    @GET("spaces/{id}/pages")
    suspend fun pages(
        @Path("id") spaceId: String,
        @Query("flat") flat: String = "1",
        @Query("limit") limit: Int = 100,
        @Query("cursor") cursor: String? = null,
        @Query("sort") sort: String? = null,
    ): PageListDto

    @POST("pages")
    suspend fun createPage(@Body body: CreatePageRequest): CreatedPageDto

    @GET("pages/{id}")
    suspend fun page(@Path("id") id: String): PageDto

    @GET("pages/{id}/trash-content")
    suspend fun trashedPage(@Path("id") id: String): PageDto

    @GET("spaces/{id}/trash")
    suspend fun trash(@Path("id") spaceId: String): List<TrashRowDto>

    @POST("pages/bulk-restore")
    suspend fun bulkRestorePages(@Body body: BulkIdsRequest): RestoreResultDto

    @POST("pages/bulk-purge")
    suspend fun bulkPurgePages(@Body body: BulkIdsRequest): PurgeResultDto

    @PUT("pages/{id}/content")
    suspend fun saveContent(
        @Path("id") id: String,
        @Header("If-Match") ifMatch: String,
        @Body body: SaveContentRequest,
    ): SaveContentResultDto

    @PATCH("pages/{id}")
    suspend fun patchPage(
        @Path("id") id: String,
        @Header("If-Match") ifMatch: String? = null,
        @Body body: PatchPageRequest,
    ): PatchResultDto

    @DELETE("pages/{id}")
    suspend fun deletePage(@Path("id") id: String)

    @POST("spaces/{id}/pages/bulk-delete")
    suspend fun bulkDeletePages(@Path("id") spaceId: String, @Body body: BulkIdsRequest): BulkDeleteResultDto

    @GET("search")
    suspend fun search(
        @Query("q") q: String,
        @Query("limit") limit: Int = 20,
        @Query("cursor") cursor: String? = null,
        @Query("spaceIds") spaceIds: String? = null,
    ): SearchResultDto

    @DELETE("ai/streams/{streamId}")
    suspend fun cancelStream(@Path("streamId") streamId: String)

    @GET("jobs")
    suspend fun jobs(
        @Query("limit") limit: Int = 20,
        @Query("cursor") cursor: String? = null,
        @Query("status") status: String? = null,
    ): JobListDto

    @GET("jobs/{id}")
    suspend fun job(@Path("id") id: String): JobDto

    @POST("jobs/{id}/retry")
    suspend fun retryJob(@Path("id") id: String): JobRetryDto

    @GET("notifications")
    suspend fun notifications(
        @Query("limit") limit: Int = 30,
        @Query("unread") unread: String? = null,
        @Query("cursor") cursor: String? = null,
    ): NotificationListDto

    @POST("notifications/{id}/read")
    suspend fun markNotificationRead(@Path("id") id: String): ReadResultDto

    @POST("clips")
    suspend fun clip(@Body body: ClipRequest): ClipResponseDto

    @POST("sync/bootstrap")
    suspend fun syncBootstrap(@Body body: SyncBootstrapRequest): SyncBootstrapResponse

    @GET("sync/changes")
    suspend fun syncChanges(
        @Query("spaceId") spaceId: String,
        @Query("cursor") cursor: String,
        @Query("limit") limit: Int = 100,
    ): SyncChangesResponse

    @Multipart
    @POST("uploads")
    suspend fun upload(
        @Part file: MultipartBody.Part,
        @Part("spaceId") spaceId: RequestBody,
        @Part("parentId") parentId: RequestBody? = null,
        @Part("description") description: RequestBody? = null,
        @Header("Idempotency-Key") idempotencyKey: String? = null,
    ): UploadResultDto
}

@Serializable
data class JobRetryDto(val jobId: String)

@Serializable
data class ReadResultDto(val ok: Boolean = true)

@Serializable
data class SyncBootstrapRequest(val spaceId: String, val cursor: String? = null, val limit: Int = 100)

@Serializable
data class SyncItemDto(
    val entityType: String = "page",
    val entityId: String = "",
    val op: String = "upsert",
    val revision: Int? = null,
    val contentVersion: Int? = null,
    val updatedAt: String? = null,
    val data: JsonMap? = null,
)

typealias JsonMap = Map<String, kotlinx.serialization.json.JsonElement>

@Serializable
data class SyncBootstrapResponse(
    val items: List<SyncItemDto> = emptyList(),
    val snapshotSeq: String = "",
    val aclVersion: String = "",
    val snapshotAt: String = "",
    val syncCursor: String = "",
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class SyncChangesResponse(
    val items: List<SyncItemDto> = emptyList(),
    val aclVersion: String = "",
    val syncCursor: String = "",
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class ApiErrorBody(val error: ApiErrorDetail? = null)

@Serializable
data class ChatRequest(
    val sessionId: String? = null,
    val spaceIds: List<String>? = null,
    val message: String,
    val mode: String = "qa",
    val clientRequestId: String? = null,
)

@Serializable
data class PageAskRequest(
    val pageId: String,
    val sessionId: String? = null,
    val message: String,
    val clientRequestId: String? = null,
)

@Serializable
data class ApiErrorDetail(
    val code: String = "ERROR",
    val message: String = "请求失败",
    @SerialName("requestId") val requestId: String? = null,
    val details: kotlinx.serialization.json.JsonElement? = null,
)

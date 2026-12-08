import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiProduces, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RateLimitGuard } from "../common/guards/rate-limit.guard";
import type { KhRequest } from "../common/request-context";
import { AiService } from "./ai.service";
import { ChatDto, PageAskDto } from "./ai.dto";

/** AI 10/分/用户（契约 04 §5.1），chat 与 page-ask 共享窗口，含同键重连。 */
const AiRateLimit = RateLimitGuard({ name: "ai", max: 10, windowSeconds: 60, keyBy: "user" });

const SSE_RESUME_DESC =
  "SSE 弱网续传（M2-A A.3）：请求体带 clientRequestId（UUID）时，同一回答唯一绑定一个 messageId/streamId。" +
  "每个业务事件带单调递增 id（16 位 hex）。断线后以相同请求体 + Last-Event-ID: <eventId> 重连，" +
  "服务端校验所有权与 ACL 后只补发其后事件再 live-tail；同键无 Last-Event-ID 从缓冲头补发。" +
  "事件仅在最近 1000 条且年龄 ≤5 分钟窗口内可补发，超窗返回开流前 410 STREAM_EXPIRED（details.messageId 指向预生成回答 id），" +
  "客户端应读取历史后明确重试。bearer 请求断连不取消生成；cookie 请求断连即取消（M1 语义）。" +
  "重连示例：POST /ai/chat {\"message\":\"...\",\"clientRequestId\":\"<同一 UUID>\"} + 头 Last-Event-ID: 0000000000000003。";

@ApiTags("ai")
@Controller("ai")
export class AiController {
  constructor(private readonly ai: AiService) {}

  /** SSE 裸响应：开流前失败仍走 HTTP 错误信封，开流后失败以 event:error 下发。 */
  @Post("chat")
  @UseGuards(AiRateLimit)
  @ApiProduces("text/event-stream")
  @ApiOperation({ summary: "全库/多空间问答（SSE 流式）", description: SSE_RESUME_DESC })
  @ApiHeader({ name: "Last-Event-ID", required: false, description: "断线重连时最后收到的事件 id；仅与 clientRequestId 配合生效" })
  async chat(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChatDto,
    @Req() req: KhRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.ai.chat(user, dto, res, {
      ...(req.authKind ? { authKind: req.authKind } : {}),
      ...(req.header("last-event-id") ? { lastEventId: req.header("last-event-id") } : {}),
    });
  }

  @Post("page-ask")
  @UseGuards(AiRateLimit)
  @ApiProduces("text/event-stream")
  @ApiOperation({ summary: "文档内问答（SSE 流式）", description: SSE_RESUME_DESC })
  @ApiHeader({ name: "Last-Event-ID", required: false, description: "断线重连时最后收到的事件 id；仅与 clientRequestId 配合生效" })
  async pageAsk(
    @CurrentUser() user: AuthUser,
    @Body() dto: PageAskDto,
    @Req() req: KhRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.ai.pageAsk(user, dto, res, {
      ...(req.authKind ? { authKind: req.authKind } : {}),
      ...(req.header("last-event-id") ? { lastEventId: req.header("last-event-id") } : {}),
    });
  }

  @Delete("streams/:streamId")
  @HttpCode(204)
  @ApiOperation({
    summary: "显式取消回答（M2）",
    description: "本人流 abort 并标记 cancelled_at；已生成内容保留，取消后不再补发生成事件。流不存在或属他人一律 404。",
  })
  async cancelStream(
    @CurrentUser() user: AuthUser,
    @Param("streamId", new ParseUUIDPipe()) streamId: string,
  ): Promise<void> {
    await this.ai.cancelStream(user, streamId);
  }

  @Get("sessions")
  listSessions(
    @CurrentUser() user: AuthUser,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
  ) {
    return this.ai.listSessions(user, {
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  @Get("sessions/:id/messages")
  sessionMessages(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
  ) {
    return this.ai.sessionMessages(user, id, {
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  @Delete("sessions/:id")
  @HttpCode(204)
  async deleteSession(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.ai.deleteSession(user, id);
  }
}
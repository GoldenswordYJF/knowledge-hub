import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { GraphQueryDto, GraphRebuildDto, RelatedQueryDto } from "./graph.dto";
import { GraphService, type PageEdgeKind } from "./graph.service";

@Controller()
export class GraphController {
  constructor(private readonly graph: GraphService) {}

  @Get("pages/:id/related")
  related(@CurrentUser() user: AuthUser, @Param("id") id: string, @Query() dto: RelatedQueryDto) {
    return this.graph.related(user, id, dto.limit ?? 5);
  }

  @Get("graph")
  view(@CurrentUser() user: AuthUser, @Query() dto: GraphQueryDto) {
    const spaceIds = dto.spaceIds?.split(",").map((s) => s.trim()).filter(Boolean);
    if (dto.mode === "topic") return this.graph.topicGraph(user, { spaceIds, limit: dto.limit });
    const kinds = dto.kinds
      ?.split(",")
      .map((k) => k.trim())
      .filter((k): k is PageEdgeKind => k === "link" || k === "semantic" || k === "topic");
    return this.graph.graph(user, {
      spaceIds,
      limit: dto.limit,
      kinds: kinds?.length ? kinds : undefined,
    });
  }

  /** 首个上线/换嵌入模型后跑一次；平时靠索引后的增量重算。 */
  @Post("admin/graph/rebuild")
  @RequireSysadmin()
  rebuild(@Body() dto: GraphRebuildDto) {
    return this.graph.rebuild(dto.spaceId);
  }
}
import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { KnowledgeQueryService } from "./knowledge-query.service";
import { KnowledgeReviewDto, validRelationKey } from "./knowledge.dto";

@Controller("knowledge")
export class KnowledgeController {
  constructor(private readonly query: KnowledgeQueryService) {}

  @Get("spaces/:spaceId/ontology")
  ontology(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string) {
    return this.query.ontology(user, spaceId);
  }

  @Put("spaces/:spaceId/ontology")
  saveOntology(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Body() body: { types: unknown; relationTypes: unknown; expectedVersion?: number }) {
    return this.query.saveOntology(user, spaceId, body as { types: import("./knowledge-ontology.service").OntologyTypeInput[]; relationTypes: import("./knowledge-ontology.service").OntologyRelationInput[] }, body.expectedVersion);
  }

  @Post("spaces/:spaceId/ontology/generate")
  generateOntology(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Body() body?: { expectedVersion?: number }) {
    return this.query.generateOntology(user, spaceId, body?.expectedVersion);
  }

  @Post("spaces/:spaceId/ontology/publish")
  publishOntology(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Body() body?: { expectedVersion?: number }) {
    return this.query.publishOntology(user, spaceId, body?.expectedVersion);
  }

  @Post("spaces/:spaceId/rollback")
  rollback(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Body() body: { runId: string; expectedRunId?: string }) {
    return this.query.rollback(user, spaceId, body.runId, body.expectedRunId);
  }

  @Get("spaces/:spaceId/status")
  status(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string) {
    return this.query.status(user, spaceId);
  }

  @Get("spaces/:spaceId/runs")
  runs(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Query("cursor") cursor?: string, @Query("limit") limit?: string) {
    return this.query.listRuns(user, spaceId, cursor, numberParam(limit, 30));
  }

  @Post("spaces/:spaceId/build")
  build(@CurrentUser() user: AuthUser, @Param("spaceId") spaceId: string, @Body() body?: { full?: boolean }) {
    return this.query.build(user, spaceId, body?.full === true);
  }

  @Get("spaces/:spaceId/graph")
  graph(
    @CurrentUser() user: AuthUser,
    @Param("spaceId") spaceId: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
    @Query("types") types?: string,
    @Query("relationTypes") relationTypes?: string,
  ) {
    return this.query.graph(user, spaceId, {
      cursor, limit: numberParam(limit, 120),
      types: csv(types), relationTypes: csv(relationTypes),
    });
  }

  @Get("spaces/:spaceId/relations")
  relations(@CurrentUser() user: AuthUser, @Param("spaceId", ParseUUIDPipe) spaceId: string, @Query("cursor") cursor?: string, @Query("limit") limit?: string, @Query("relationTypes") relationTypes?: string, @Query("expectedRunId") expectedRunId?: string) {
    return this.query.relations(user, spaceId, { cursor, limit: numberParam(limit, 200), relationTypes: csv(relationTypes), expectedRunId });
  }

  @Get("nodes/:nodeId")
  node(@CurrentUser() user: AuthUser, @Param("nodeId", ParseUUIDPipe) nodeId: string, @Query("cursor") cursor?: string, @Query("limit") limit?: string, @Query("expectedRunId") expectedRunId?: string) {
    return this.query.node(user, nodeId, cursor, numberParam(limit, 50), expectedRunId);
  }

  @Get("nodes/:nodeId/relations")
  nodeRelations(@CurrentUser() user: AuthUser, @Param("nodeId", ParseUUIDPipe) nodeId: string, @Query("cursor") cursor?: string, @Query("limit") limit?: string, @Query("expectedRunId") expectedRunId?: string) {
    return this.query.nodeRelations(user, nodeId, cursor, numberParam(limit, 50), expectedRunId);
  }

  @Post("nodes/:nodeId/review")
  reviewNode(@CurrentUser() user: AuthUser, @Param("nodeId", ParseUUIDPipe) nodeId: string, @Body() body: KnowledgeReviewDto) {
    return this.query.reviewNode(user, nodeId, body.status, body.note, body.expectedRunId);
  }

  @Post("relations/:relationKey/review")
  reviewRelation(@CurrentUser() user: AuthUser, @Param("relationKey") relationKey: string, @Body() body: KnowledgeReviewDto) {
    if (!validRelationKey(relationKey)) throw new BadRequestException("无效的关系标识");
    return this.query.reviewRelation(user, relationKey, body.status, body.note, body.expectedRunId);
  }
}

function numberParam(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new BadRequestException("limit 必须是数字");
  return n;
}
function csv(value?: string): string[] | undefined {
  const items = value?.split(",").map((v) => v.trim()).filter(Boolean);
  return items?.length ? items : undefined;
}

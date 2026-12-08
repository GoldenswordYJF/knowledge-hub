import { Body, Controller, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { GenerateDiagramDto, StoreDiagramDto } from "./document-diagram.dto";
import { DocumentDiagramService } from "./document-diagram.service";

@Controller("ai")
export class DocumentDiagramController {
  constructor(private readonly diagrams: DocumentDiagramService) {}

  @Post("document-diagram")
  async generate(
    @CurrentUser() user: AuthUser,
    @Body() dto: GenerateDiagramDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ctrl = new AbortController();
    const abort = () => { if (!res.writableEnded) ctrl.abort(); };
    res.on("close", abort);
    try {
      return await this.diagrams.generate(user, dto, ctrl.signal);
    } finally {
      res.off("close", abort);
    }
  }

  @Post("document-diagram/object")
  store(@CurrentUser() user: AuthUser, @Body() dto: StoreDiagramDto) {
    return this.diagrams.store(user, dto);
  }
}

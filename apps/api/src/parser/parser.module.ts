import { Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { ImageOcrService } from "./image-ocr.service";
import { ParserService } from "./parser.service";

/** 文本抽取能力：API（同步回退）与 Worker（异步解析）共用同一子进程契约。 */
@Module({
  imports: [StorageModule],
  providers: [ParserService, ImageOcrService],
  exports: [ParserService, ImageOcrService],
})
export class ParserModule {}

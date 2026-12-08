import { Module } from "@nestjs/common";
import { IngestProducer } from "./ingest.producer";
import { BackupProducer } from "./backup.producer";

@Module({
  providers: [IngestProducer, BackupProducer],
  exports: [IngestProducer, BackupProducer],
})
export class QueueModule {}

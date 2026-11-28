import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DocumentEntity } from '../entities/document.entity';
import { DocumentChunkEntity } from '../entities/document-chunk.entity';
import { ActivityLogEntity } from '../entities/activity-log.entity';
import { ProjectEntity } from '../entities/project.entity';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { RagService } from '../ai/rag.service';
import { OpenAiService } from '../ai/openai.service';
import { AgentDispatcher } from '../ai/subagents/agent-dispatcher';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      DocumentEntity,
      DocumentChunkEntity,
      ActivityLogEntity,
      ProjectEntity,
    ]),
  ],
  controllers: [DocumentsController],
  providers: [DocumentsService, RagService, OpenAiService, AgentDispatcher],
  exports: [DocumentsService, RagService, OpenAiService, AgentDispatcher],
})
export class DocumentsModule {}

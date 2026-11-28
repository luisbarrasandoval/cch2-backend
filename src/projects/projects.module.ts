import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProjectEntity } from '../entities/project.entity';
import { DocumentEntity } from '../entities/document.entity';
import { DocumentChunkEntity } from '../entities/document-chunk.entity';
import { WebhookConfigEntity } from '../entities/webhook-config.entity';
import { ActivityLogEntity } from '../entities/activity-log.entity';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { DocumentsModule } from '../documents/documents.module';
import { AgentsService } from '../ai/agents.service';
import { MindicadorService } from '../integrations/mindicador.service';
import { WebhookService } from '../integrations/webhook.service';
import { MercadoPublicoService } from '../integrations/mercado-publico.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ProjectEntity,
      DocumentEntity,
      DocumentChunkEntity,
      WebhookConfigEntity,
      ActivityLogEntity,
    ]),
    DocumentsModule,
  ],
  controllers: [ProjectsController],
  providers: [
    ProjectsService,
    AgentsService,
    MindicadorService,
    WebhookService,
    MercadoPublicoService,
  ],
})
export class ProjectsModule {}

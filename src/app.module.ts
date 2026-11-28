import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectEntity } from './entities/project.entity';
import { DocumentEntity } from './entities/document.entity';
import { DocumentChunkEntity } from './entities/document-chunk.entity';
import { WebhookConfigEntity } from './entities/webhook-config.entity';
import { ActivityLogEntity } from './entities/activity-log.entity';
import { ProjectsModule } from './projects/projects.module';
import { DocumentsModule } from './documents/documents.module';

const dbPath = path.resolve(process.cwd(), process.env.DATABASE_PATH || './data/licitai.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'sqljs',
      location: dbPath,
      autoSave: true,
      synchronize: true,
      entities: [
        ProjectEntity,
        DocumentEntity,
        DocumentChunkEntity,
        WebhookConfigEntity,
        ActivityLogEntity,
      ],
    }),
    ProjectsModule,
    DocumentsModule,
  ],
})
export class AppModule {}

import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import * as fs from 'fs';
import { DocumentsService, type UploadedFilePayload } from './documents.service';

@Controller('api/documents')
export class DocumentsController {
  constructor(private readonly docsService: DocumentsService) {}

  @Post('upload/:projectId')
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @Param('projectId') projectId: string,
    @UploadedFile() file: UploadedFilePayload,
    @Body()
    body: {
      name?: string;
      docType?: string;
      sourceOrigin?: string;
      specialty?: string;
      notes?: string;
    },
  ) {
    if (!file) throw new BadRequestException('Debes adjuntar un archivo.');
    return this.docsService.createFromUpload(projectId, file, body);
  }

  @Post('upload-batch/:projectId')
  @UseInterceptors(FilesInterceptor('files', 150))
  async uploadBatch(
    @Param('projectId') projectId: string,
    @UploadedFiles() files: UploadedFilePayload[],
    @Body()
    body: {
      metaList?: string;
      sourceOrigin?: string;
      specialty?: string;
    },
  ) {
    if (!files || files.length === 0) throw new BadRequestException('Debes adjuntar al menos un archivo.');
    return this.docsService.createBatchFromUpload(projectId, files, body);
  }

  @Patch('bulk')
  async bulkUpdate(
    @Body() body: { ids: string[]; docType?: string; specialty?: string },
  ) {
    if (!body.ids || body.ids.length === 0) {
      throw new BadRequestException('Debes seleccionar al menos un documento.');
    }
    return this.docsService.bulkUpdateMetadata(body.ids, {
      docType: body.docType,
      specialty: body.specialty,
    });
  }

  @Post('bulk-delete')
  async bulkDelete(@Body() body: { ids: string[] }) {
    if (!body.ids || body.ids.length === 0) {
      throw new BadRequestException('Debes seleccionar al menos un documento.');
    }
    return this.docsService.bulkRemove(body.ids);
  }

  @Post('reclassify/:projectId')
  async reclassifyProject(@Param('projectId') projectId: string) {
    return this.docsService.reclassifyAndRepairProject(projectId);
  }

  @Get(':id')
  async getOne(@Param('id') id: string) {
    return this.docsService.findOne(id);
  }

  @Get(':id/word-preview')
  async wordPreview(@Param('id') id: string) {
    return this.docsService.getWordPreview(id);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @Res() res: Response) {
    const doc = await this.docsService.findOne(id);
    if (!fs.existsSync(doc.storagePath)) {
      res.status(404).send('Archivo no encontrado en disco.');
      return;
    }
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.originalFilename)}"`);
    fs.createReadStream(doc.storagePath).pipe(res);
  }

  @Get(':id/preview')
  async preview(@Param('id') id: string, @Res() res: Response) {
    const doc = await this.docsService.findOne(id);
    if (!fs.existsSync(doc.storagePath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send(doc.extractedText || 'Archivo sin contenido disponible.');
      return;
    }
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.originalFilename)}"`);
    fs.createReadStream(doc.storagePath).pipe(res);
  }

  @Patch(':id')
  async updateMetadata(
    @Param('id') id: string,
    @Body()
    body: {
      name?: string;
      docType?: string;
      sourceOrigin?: string;
      specialty?: string;
      notes?: string;
    },
  ) {
    return this.docsService.updateMetadata(id, body);
  }

  @Post(':id/clone')
  async clone(@Param('id') id: string) {
    return this.docsService.cloneDocument(id);
  }

  @Post(':id/version')
  @UseInterceptors(FileInterceptor('file'))
  async newVersion(
    @Param('id') id: string,
    @UploadedFile() file: UploadedFilePayload,
    @Body() body: { notes?: string },
  ) {
    if (!file) throw new BadRequestException('Debes adjuntar la nueva versión del archivo.');
    return this.docsService.createNewVersion(id, file, body.notes);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.docsService.remove(id);
  }
}

import { Controller, Get, Post, Patch, Delete, Param, Body, Query } from '@nestjs/common';
import { ProjectsService } from './projects.service';

@Controller('api')
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get('search')
  globalSearch(@Query('q') q: string) {
    return this.projectsService.globalSearch(q);
  }

  @Get('subcontractors')
  listSubcontractorsMemory() {
    return this.projectsService.getSubcontractorsMemory();
  }

  @Get('projects')
  listProjects() {
    return this.projectsService.findAll();
  }

  @Post('projects')
  createProject(
    @Body()
    body: {
      name: string;
      clientName?: string;
      contractType?: string;
      specialty?: string;
      relatedProjectIds?: string[];
    },
  ) {
    return this.projectsService.create(body);
  }

  @Post('projects/import-mercado-publico')
  importMercadoPublico(@Body() body: { codigo: string }) {
    return this.projectsService.importFromMercadoPublico(body.codigo);
  }

  @Get('projects/:id')
  getProject(@Param('id') id: string) {
    return this.projectsService.getDetail(id);
  }

  @Get('projects/:id/itemizado')
  getItemizado(@Param('id') id: string) {
    return this.projectsService.getItemizado(id);
  }

  @Post('projects/:id/rfq-package')
  generateRfqPackage(
    @Param('id') id: string,
    @Body()
    body: {
      selectedPartidaIds: string[];
      dueDateLabel?: string;
      customNotes?: string;
      recipients?: string;
    },
  ) {
    return this.projectsService.generateRfqPackage(id, body);
  }

  @Patch('projects/:id/status')
  updateStatus(@Param('id') id: string, @Body() body: { status: string }) {
    return this.projectsService.updateStatus(id, body.status);
  }

  @Patch('projects/:id/relations')
  updateRelations(
    @Param('id') id: string,
    @Body() body: { relatedProjectIds: string[] },
  ) {
    return this.projectsService.updateRelatedProjects(id, body.relatedProjectIds ?? []);
  }

  @Post('projects/:id/workflow/audit')
  runAudit(@Param('id') id: string) {
    return this.projectsService.runAudit(id);
  }

  @Post('projects/:id/knowledge-base/generate')
  generateKnowledgeBase(@Param('id') id: string) {
    return this.projectsService.generateKnowledgeBase(id);
  }

  @Patch('projects/:id/knowledge-base/risks/:riskId')
  updateKnowledgeBaseRisk(
    @Param('id') id: string,
    @Param('riskId') riskId: string,
    @Body() body: { status: 'PENDIENTE' | 'REVISADO' | 'DESCARTADO' },
  ) {
    return this.projectsService.updateKnowledgeBaseRiskStatus(id, riskId, body.status);
  }

  @Post('projects/:id/knowledge-base/promote-question/:questionId')
  promoteQuestion(@Param('id') id: string, @Param('questionId') questionId: string) {
    return this.projectsService.promoteOpenQuestionToBases(id, questionId);
  }

  @Post('projects/:id/notes')
  addNote(
    @Param('id') id: string,
    @Body()
    body: {
      title: string;
      content: string;
      tag?: 'NOTA' | 'RIESGO' | 'PENDIENTE' | 'REVISADO';
      documentId?: string | null;
      documentName?: string | null;
    },
  ) {
    return this.projectsService.addNote(id, body);
  }

  @Patch('projects/:id/notes/:noteId')
  updateNote(
    @Param('id') id: string,
    @Param('noteId') noteId: string,
    @Body() body: { title?: string; content?: string; tag?: 'NOTA' | 'RIESGO' | 'PENDIENTE' | 'REVISADO' },
  ) {
    return this.projectsService.updateNote(id, noteId, body);
  }

  @Delete('projects/:id/notes/:noteId')
  deleteNote(@Param('id') id: string, @Param('noteId') noteId: string) {
    return this.projectsService.deleteNote(id, noteId);
  }

  @Post('projects/:id/workflow/approve-audit')
  approveAudit(
    @Param('id') id: string,
    @Body() body: { extraQuestion?: string },
  ) {
    return this.projectsService.approveAuditAndCompare(id, body.extraQuestion);
  }

  @Post('projects/:id/workflow/approve-selection')
  approveSelection(
    @Param('id') id: string,
    @Body() body: { provider: string; ggPct: number; utilityPct: number; notes?: string },
  ) {
    return this.projectsService.approveSelectionAndPropose(id, body);
  }

  @Post('projects/:id/ask')
  askDocuments(
    @Param('id') id: string,
    @Body()
    body: {
      question: string;
      selectedDocumentIds?: string[];
      includeRelated?: boolean;
    },
  ) {
    return this.projectsService.askDocuments(
      id,
      body.question,
      body.selectedDocumentIds,
      body.includeRelated ?? true,
    );
  }

  @Post('projects/:id/webhooks')
  addWebhook(
    @Param('id') id: string,
    @Body() body: { name: string; targetUrl: string; eventType?: string },
  ) {
    return this.projectsService.addWebhook(id, body);
  }

  @Delete('webhooks/:webhookId')
  deleteWebhook(@Param('webhookId') webhookId: string) {
    return this.projectsService.deleteWebhook(webhookId);
  }

  // Endpoint entrante para correos / n8n / Make / Zapier / ERPs
  @Post('inbound/email/:projectId')
  ingestInbound(
    @Param('projectId') projectId: string,
    @Body()
    body: {
      from?: string;
      subject?: string;
      content: string;
      docType?: string;
      specialty?: string;
    },
  ) {
    return this.projectsService.ingestInboundEmail(projectId, body);
  }
}

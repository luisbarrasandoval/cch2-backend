import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectEntity } from '../entities/project.entity';
import { DocumentEntity } from '../entities/document.entity';
import { WebhookConfigEntity } from '../entities/webhook-config.entity';
import { ActivityLogEntity } from '../entities/activity-log.entity';
import { DocumentsService } from '../documents/documents.service';
import {
  AgentsService,
  AuditOutput,
  ComparisonOutput,
  KnowledgeBaseSummary,
  ProposalOutput,
} from '../ai/agents.service';
import { RagService } from '../ai/rag.service';
import { MindicadorService } from '../integrations/mindicador.service';
import { WebhookService } from '../integrations/webhook.service';
import { MercadoPublicoService } from '../integrations/mercado-publico.service';
import { fixMojibake } from '../common/text-encoding';

export interface ProjectNote {
  id: string;
  title: string;
  content: string;
  tag: 'NOTA' | 'RIESGO' | 'PENDIENTE' | 'REVISADO';
  documentId: string | null;
  documentName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeBaseHistoryEntry {
  version: number;
  generatedAt: string;
  docCount: number;
  summaryNote: string;
  addedDocNames: string[];
}

export interface ProjectDeadline {
  label: string;
  dateIso: string;
  rawDate: string;
}

const MONTHS_ES: Record<string, string> = {
  enero: '01',
  febrero: '02',
  marzo: '03',
  abril: '04',
  mayo: '05',
  junio: '06',
  julio: '07',
  agosto: '08',
  septiembre: '09',
  octubre: '10',
  noviembre: '11',
  diciembre: '12',
};

function extractDeadlinesFromText(text: string): ProjectDeadline[] {
  const results: ProjectDeadline[] = [];
  const patterns: Array<{ label: string; regex: RegExp }> = [
    { label: 'Cierre de consultas', regex: /Consultas y Aclaraciones[^:\n]*:[^\n]*?(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i },
    { label: 'Respuestas del mandante', regex: /Respuesta a Consultas[^:\n]*:[^\n]*?(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i },
    { label: 'Entrega de ofertas', regex: /Entrega de Ofertas[^:\n]*:[^\n]*?(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i },
    { label: 'Apertura y BAFO', regex: /Apertura de Ofertas[^:\n]*:[^\n]*?(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i },
  ];

  for (const p of patterns) {
    const m = text.match(p.regex);
    if (m) {
      const day = m[1].padStart(2, '0');
      const month = MONTHS_ES[m[2].toLowerCase()];
      const year = m[3];
      if (month) {
        results.push({
          label: p.label,
          dateIso: `${year}-${month}-${day}`,
          rawDate: `${day}/${month}/${year}`,
        });
      }
    }
  }
  return results.sort((a, b) => a.dateIso.localeCompare(b.dateIso));
}

function computeDaysRemaining(dateIso: string | null): number | null {
  if (!dateIso) return null;
  const target = new Date(`${dateIso}T18:00:00`).getTime();
  const now = Date.now();
  return Math.ceil((target - now) / (1000 * 60 * 60 * 24));
}

export interface ProjectWorkflowState {
  stage: 'IDLE' | 'AUDIT_READY' | 'COMPARISON_READY' | 'PROPOSAL_APPROVED';
  audit: AuditOutput | null;
  comparison: ComparisonOutput | null;
  proposal: ProposalOutput | null;
  humanNotes: string[];
}

@Injectable()
export class ProjectsService implements OnModuleInit {
  constructor(
    @InjectRepository(ProjectEntity)
    private readonly projectRepo: Repository<ProjectEntity>,
    @InjectRepository(DocumentEntity)
    private readonly docRepo: Repository<DocumentEntity>,
    @InjectRepository(WebhookConfigEntity)
    private readonly webhookRepo: Repository<WebhookConfigEntity>,
    @InjectRepository(ActivityLogEntity)
    private readonly activityRepo: Repository<ActivityLogEntity>,
    private readonly docsService: DocumentsService,
    private readonly agentsService: AgentsService,
    private readonly ragService: RagService,
    private readonly mindicador: MindicadorService,
    private readonly webhookService: WebhookService,
    private readonly mercadoPublico: MercadoPublicoService,
  ) {}

  async onModuleInit(): Promise<void> {
    const count = await this.projectRepo.count();
    if (count === 0) {
      await this.seedInitialProjects();
    } else {
      // Backfill de fechas fatales para proyectos existentes que tengan Bases cargadas
      const all = await this.projectRepo.find({ relations: { documents: true } });
      for (const p of all) {
        if (!p.nextDeadlineDate) {
          const basesText = (p.documents ?? [])
            .filter((d) => d.docType === 'BASES')
            .map((d) => d.extractedText)
            .join('\n');
          const deadlines = extractDeadlinesFromText(basesText);
          if (deadlines.length > 0) {
            p.deadlinesJson = JSON.stringify(deadlines);
            p.nextDeadlineDate = deadlines[0].dateIso;
            p.nextDeadlineLabel = deadlines[0].label;
            await this.projectRepo.save(p);
          }
        }
      }
    }
  }

  private async seedInitialProjects(): Promise<void> {
    // 1. Proyecto histórico de referencia
    const refProj = await this.projectRepo.save(
      this.projectRepo.create({
        name: 'Clínica Cordillera — Etapa 1 (Referencia 2025)',
        clientName: 'Inmobiliaria Salud Sur S.A.',
        contractType: 'SUMA_ALZADA',
        specialty: 'Climatización y Ventilación',
        status: 'ADJUDICADA',
        relatedProjectIdsJson: '[]',
      }),
    );

    await this.docsService.createFromText(refProj.id, {
      name: 'Lecciones Aprendidas Clima 2025.md',
      filename: 'lecciones_clima_2025.md',
      docType: 'OTRO',
      sourceOrigin: 'Archivo Histórico Constructora',
      specialty: 'Climatización',
      content:
        '# Lecciones Aprendidas — Clínica Cordillera (2025)\n' +
        '- El izaje de equipos VRV a cubierta por sobre piso 10 costó $6.500.000 CLP con camión pluma y rigger certificado.\n' +
        '- AireTotal Climatización Ltda. cumplió sin atrasos los protocolos TAB y certificación SEC.\n' +
        '- Siempre verificar que la presurización de cajas de escala (OGUC Art. 4.3.24) esté explícita en el Itemizado Oficial.',
    });

    // 2. Proyecto activo principal
    const mainProj = await this.projectRepo.save(
      this.projectRepo.create({
        name: 'Edificio Alcázar Providencia',
        clientName: 'Inmobiliaria & Desarrollo Alcázar SpA',
        contractType: 'SUMA_ALZADA',
        specialty: 'Climatización y Ventilación',
        status: 'EN_ESTUDIO',
        relatedProjectIdsJson: JSON.stringify([refProj.id]),
      }),
    );

    const v1DatasetDir = path.resolve(process.cwd(), '../version1/dataset');
    const filesToSeed: Array<{
      relPath: string;
      name: string;
      docType: string;
      sourceOrigin: string;
    }> = [
      {
        relPath: 'licitacion_edificio_alcazar/01_bases_administrativas.md',
        name: 'Bases Administrativas Especiales',
        docType: 'BASES',
        sourceOrigin: 'Mandante (Portal Licitación)',
      },
      {
        relPath: 'licitacion_edificio_alcazar/02_especificaciones_tecnicas_clima.md',
        name: 'EETT Climatización y Ventilación (Cap. 4)',
        docType: 'EETT',
        sourceOrigin: 'Mandante (Arquitectura / Clima)',
      },
      {
        relPath: 'licitacion_edificio_alcazar/03_itemizado_oficial.json',
        name: 'Itemizado Oficial de Partidas (Cap. 4)',
        docType: 'ITEMIZADO',
        sourceOrigin: 'Mandante (Planilla Oficial)',
      },
      {
        relPath: 'cotizaciones_subcontratistas/subcontrato_01_termofrio_ingenieria.md',
        name: 'Cotización Termofrío Ingeniería SpA (UF)',
        docType: 'COTIZACION',
        sourceOrigin: 'Correo: propuestas@termofrio.cl',
      },
      {
        relPath: 'cotizaciones_subcontratistas/subcontrato_02_climachile_spa.md',
        name: 'Cotización ClimaChile SpA (Correo)',
        docType: 'COTIZACION',
        sourceOrigin: 'Correo: ventas@climachile.cl',
      },
      {
        relPath: 'cotizaciones_subcontratistas/subcontrato_03_airetotal_ltda.md',
        name: 'Cotización AireTotal Ltda. (Llave en Mano)',
        docType: 'COTIZACION',
        sourceOrigin: 'Correo: cotizaciones@airetotal.cl',
      },
    ];

    for (const item of filesToSeed) {
      const abs = path.join(v1DatasetDir, item.relPath);
      if (fs.existsSync(abs)) {
        const content = fs.readFileSync(abs, 'utf-8');
        await this.docsService.createFromText(mainProj.id, {
          name: item.name,
          filename: path.basename(abs),
          content,
          docType: item.docType,
          sourceOrigin: item.sourceOrigin,
          specialty: 'Climatización',
        });
        if (item.docType === 'BASES') {
          const deadlines = extractDeadlinesFromText(content);
          if (deadlines.length > 0) {
            mainProj.deadlinesJson = JSON.stringify(deadlines);
            mainProj.nextDeadlineDate = deadlines[0].dateIso;
            mainProj.nextDeadlineLabel = deadlines[0].label;
            await this.projectRepo.save(mainProj);
          }
        }
      }
    }

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: mainProj.id,
        actorType: 'ASSISTANT',
        title: 'Carpeta de licitación inicializada',
        description:
          'Se cargaron los antecedentes base del Edificio Alcázar Providencia y se vinculó la referencia histórica de Clínica Cordillera 2025.',
      }),
    );
  }

  async findAll() {
    const projects = await this.projectRepo.find({
      relations: { documents: true },
      order: { createdAt: 'DESC' },
    });
    const mapped = projects.map((p) => {
      const daysRemaining = computeDaysRemaining(p.nextDeadlineDate);
      const deadlines = this.safeParseDeadlines(p.deadlinesJson);
      return {
        id: p.id,
        name: p.name,
        clientName: p.clientName,
        contractType: p.contractType,
        specialty: p.specialty,
        status: p.status,
        documentCount: p.documents?.length ?? 0,
        relatedProjectIds: this.safeParseArray(p.relatedProjectIdsJson),
        nextDeadlineDate: p.nextDeadlineDate,
        nextDeadlineLabel: p.nextDeadlineLabel,
        daysRemaining,
        deadlines,
        createdAt: p.createdAt,
      };
    });

    // Ordenar carpetas por urgencia (menor cantidad de días restantes primero; sin fecha al final)
    mapped.sort((a, b) => {
      const da = a.daysRemaining ?? 9999;
      const db = b.daysRemaining ?? 9999;
      return da - db;
    });
    return mapped;
  }

  async create(body: {
    name: string;
    clientName?: string;
    contractType?: string;
    specialty?: string;
    relatedProjectIds?: string[];
  }) {
    const project = this.projectRepo.create({
      name: body.name.trim(),
      clientName: body.clientName?.trim() || 'Mandante por definir',
      contractType: body.contractType || 'SUMA_ALZADA',
      specialty: body.specialty?.trim() || 'General',
      status: 'EN_ESTUDIO',
      relatedProjectIdsJson: JSON.stringify(body.relatedProjectIds ?? []),
    });
    const saved = await this.projectRepo.save(project);
    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: saved.id,
        actorType: 'USER',
        title: 'Nueva carpeta de licitación creada',
        description: `Proyecto "${saved.name}" listo para subir bases, planos y cotizaciones.`,
      }),
    );
    return saved;
  }

  async getDetail(id: string) {
    const project = await this.projectRepo.findOne({
      where: { id },
      relations: { documents: true, webhooks: true, activities: true },
    });
    if (!project) throw new NotFoundException('Carpeta de licitación no encontrada');

    const indicators = await this.mindicador.getIndicators();
    const docs = [...(project.documents ?? [])].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const activities = [...(project.activities ?? [])].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const workflow: ProjectWorkflowState = project.workflowStateJson
      ? (JSON.parse(project.workflowStateJson) as ProjectWorkflowState)
      : { stage: 'IDLE', audit: null, comparison: null, proposal: null, humanNotes: [] };

    const knowledgeBase = this.safeParseJson<KnowledgeBaseSummary | null>(project.knowledgeBaseJson, null);
    const knowledgeBaseHistory = this.safeParseJson<KnowledgeBaseHistoryEntry[]>(project.knowledgeBaseHistoryJson, []);
    const notes = this.safeParseJson<ProjectNote[]>(project.notesJson, []);

    const analyzedSet = new Set(knowledgeBase?.analyzedDocumentIds ?? []);
    const currentIdSet = new Set(docs.map((d) => d.id));
    const addedDocs = knowledgeBase
      ? docs
          .filter((d) => !analyzedSet.has(d.id))
          .map((d) => ({
            id: d.id,
            name: fixMojibake(d.name),
            docType: d.docType,
            createdAt: d.createdAt,
          }))
      : [];
    const removedCount = knowledgeBase
      ? (knowledgeBase.analyzedDocumentIds ?? []).filter((docId) => !currentIdSet.has(docId)).length
      : 0;
    const knowledgeBaseStatus: 'EMPTY' | 'UP_TO_DATE' | 'STALE' = !knowledgeBase
      ? 'EMPTY'
      : addedDocs.length > 0 || removedCount > 0
        ? 'STALE'
        : 'UP_TO_DATE';

    return {
      id: project.id,
      name: fixMojibake(project.name),
      clientName: fixMojibake(project.clientName),
      contractType: project.contractType,
      specialty: fixMojibake(project.specialty),
      status: project.status,
      nextDeadlineDate: project.nextDeadlineDate,
      nextDeadlineLabel: project.nextDeadlineLabel,
      daysRemaining: computeDaysRemaining(project.nextDeadlineDate),
      deadlines: this.safeParseDeadlines(project.deadlinesJson),
      relatedProjectIds: this.safeParseArray(project.relatedProjectIdsJson),
      documents: docs.map((d) => ({
        id: d.id,
        name: fixMojibake(d.name),
        originalFilename: fixMojibake(d.originalFilename),
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        docType: d.docType,
        sourceOrigin: fixMojibake(d.sourceOrigin),
        specialty: fixMojibake(d.specialty),
        notes: fixMojibake(d.notes),
        version: d.version,
        parentDocumentId: d.parentDocumentId,
        versionDiffSummary: d.versionDiffSummary ? fixMojibake(d.versionDiffSummary) : null,
        indexedForRag: d.indexedForRag,
        createdAt: d.createdAt,
      })),
      webhooks: project.webhooks ?? [],
      activities: activities.map((a) => ({
        ...a,
        title: fixMojibake(a.title),
        description: fixMojibake(a.description),
      })),
      workflow,
      knowledgeBase,
      knowledgeBaseStatus,
      knowledgeBaseUpdatedAt: project.knowledgeBaseUpdatedAt,
      knowledgeBasePendingChanges: {
        addedCount: addedDocs.length,
        removedCount,
        addedDocs,
      },
      knowledgeBaseHistory,
      notes,
      indicators,
      inboundEndpoint: `/api/inbound/email/${project.id}`,
    };
  }

  async updateRelatedProjects(id: string, relatedProjectIds: string[]) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.relatedProjectIdsJson = JSON.stringify(relatedProjectIds.filter((r) => r !== id));
    await this.projectRepo.save(project);
    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: 'Proyectos relacionados actualizados',
        description: `Se vincularon ${relatedProjectIds.length} carpeta(s) de referencia para las consultas del asistente.`,
      }),
    );
    return this.getDetail(id);
  }

  // --- WORKFLOW HUMANO + AGENTES ---

  async runAudit(id: string) {
    const project = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    const audit = await this.agentsService.runAuditAgent(project.documents ?? []);
    // Actualizar fechas fatales desde las Bases Administrativas cargadas
    const basesText = (project.documents ?? [])
      .filter((d) => d.docType === 'BASES')
      .map((d) => d.extractedText)
      .join('\n');
    const deadlines = extractDeadlinesFromText(basesText);
    if (deadlines.length > 0) {
      project.deadlinesJson = JSON.stringify(deadlines);
      project.nextDeadlineDate = deadlines[0].dateIso;
      project.nextDeadlineLabel = deadlines[0].label;
    }

    const state: ProjectWorkflowState = {
      stage: 'AUDIT_READY',
      audit,
      comparison: null,
      proposal: null,
      humanNotes: [],
    };
    project.workflowStateJson = JSON.stringify(state);
    if (audit.questions.length > 0 && project.status === 'EN_ESTUDIO') {
      project.status = 'CONSULTAS_ENVIADAS';
    }
    await this.projectRepo.save(project);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'ASSISTANT',
        title: 'Revisión de Bases y EETT completada',
        description: `Se detectaron ${audit.findings.length} inconsistencia(s) crítica(s) y se redactaron ${audit.questions.length} consulta(s) sugeridas. Esperando tu aprobación.`,
        technicalDetailJson: JSON.stringify({ engine: audit.engine }),
      }),
    );

    await this.webhookService.dispatchEvent(id, 'AUDIT_COMPLETED', {
      projectName: project.name,
      findingsCount: audit.findings.length,
      questionsCount: audit.questions.length,
    });

    return this.getDetail(id);
  }

  async approveAuditAndCompare(id: string, extraQuestion?: string) {
    const project = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    const state: ProjectWorkflowState = project.workflowStateJson
      ? (JSON.parse(project.workflowStateJson) as ProjectWorkflowState)
      : { stage: 'IDLE', audit: null, comparison: null, proposal: null, humanNotes: [] };

    if (state.audit && extraQuestion?.trim()) {
      state.audit.questions.push({
        number: state.audit.questions.length + 1,
        reference: 'Consulta agregada por Jefe de Estudio',
        question: extraQuestion.trim(),
        purpose: 'Revisión directa del equipo de propuestas.',
        addedByHuman: true,
      });
    }

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: 'Aprobaste las consultas al Mandante',
        description: extraQuestion?.trim()
          ? 'Agregaste una consulta propia y autorizaste continuar al cuadro comparativo de subcontratos.'
          : 'Aprobaste el borrador de consultas y autorizaste comparar cotizaciones.',
      }),
    );

    const indicators = await this.mindicador.getIndicators();
    const comparison = await this.agentsService.runComparisonAndChallengerAgents(
      project.documents ?? [],
      state.audit,
      indicators,
    );

    state.comparison = comparison;
    state.stage = 'COMPARISON_READY';
    project.workflowStateJson = JSON.stringify(state);
    await this.projectRepo.save(project);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'ASSISTANT',
        title: 'Cuadro comparativo y doble chequeo listos',
        description: `Se homologaron ${comparison.quotes.length} cotización(es) con UF $${indicators.uf.toLocaleString('es-CL')} y se detectaron ${comparison.challengerAlerts.length} alerta(s) contractuales. Esperando tu selección.`,
      }),
    );

    await this.webhookService.dispatchEvent(id, 'COMPARISON_COMPLETED', {
      projectName: project.name,
      quotesCount: comparison.quotes.length,
      recommendedProvider: comparison.recommendedProvider,
    });

    return this.getDetail(id);
  }

  async approveSelectionAndPropose(
    id: string,
    body: { provider: string; ggPct: number; utilityPct: number; notes?: string },
  ) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project || !project.workflowStateJson) {
      throw new NotFoundException('Primero debes ejecutar la comparación de subcontratos.');
    }

    const state = JSON.parse(project.workflowStateJson) as ProjectWorkflowState;
    const chosen =
      state.comparison?.quotes.find((q) => q.provider === body.provider) ??
      state.comparison?.quotes[0];
    if (!chosen) throw new NotFoundException('No hay cotizaciones disponibles para seleccionar.');

    const indicators = await this.mindicador.getIndicators();
    const proposal = this.agentsService.buildFinalProposal(
      chosen,
      Number(body.ggPct || 12),
      Number(body.utilityPct || 8),
      indicators.uf,
    );

    state.proposal = proposal;
    state.stage = 'PROPOSAL_APPROVED';
    if (body.notes?.trim()) state.humanNotes.push(body.notes.trim());
    project.workflowStateJson = JSON.stringify(state);
    project.status = 'OFERTADA';
    await this.projectRepo.save(project);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: `Aprobaste subcontrato con ${chosen.provider}`,
        description: `Presupuesto cerrado: $${proposal.subtotalNetClp.toLocaleString('es-CL')} neto (UF ${proposal.subtotalNetUf}). ${body.notes ? `Nota: "${body.notes}"` : ''}`,
      }),
    );

    await this.webhookService.dispatchEvent(id, 'PROPOSAL_APPROVED', {
      projectName: project.name,
      selectedProvider: proposal.selectedProvider,
      subtotalNetClp: proposal.subtotalNetClp,
      subtotalNetUf: proposal.subtotalNetUf,
      iconstruyeOrder: proposal.iconstruyeOrder,
    });

    return this.getDetail(id);
  }

  // --- NOTEBOOKLM RAG CHAT ---

  async askDocuments(
    id: string,
    question: string,
    selectedDocumentIds?: string[],
    includeRelated = true,
  ) {
    return this.ragService.queryProject(id, question, selectedDocumentIds, includeRelated);
  }

  // --- WEBHOOKS & INGESTA ENTRANTE ---

  async addWebhook(
    projectId: string,
    body: { name: string; targetUrl: string; eventType?: string },
  ) {
    const hook = this.webhookRepo.create({
      projectId,
      name: body.name.trim(),
      targetUrl: body.targetUrl.trim(),
      eventType: body.eventType || 'ALL',
      active: true,
    });
    const saved = await this.webhookRepo.save(hook);
    await this.activityRepo.save(
      this.activityRepo.create({
        projectId,
        actorType: 'USER',
        title: `Aviso automático configurado: ${saved.name}`,
        description: `Se notificará a ${saved.targetUrl} ante eventos (${saved.eventType}).`,
      }),
    );
    return saved;
  }

  async deleteWebhook(webhookId: string) {
    await this.webhookRepo.delete({ id: webhookId });
    return { deleted: true };
  }

  async ingestInboundEmail(
    projectId: string,
    body: {
      from?: string;
      subject?: string;
      content: string;
      docType?: string;
      specialty?: string;
    },
  ) {
    const project = await this.projectRepo.findOne({ where: { id: projectId } });
    if (!project) throw new NotFoundException('Carpeta de proyecto no encontrada');

    const title = body.subject?.trim() || `Correo recibido (${new Date().toLocaleDateString('es-CL')})`;
    const doc = await this.docsService.createFromText(projectId, {
      name: title,
      filename: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.md`,
      content: `DE: ${body.from || 'remitente@externo.cl'}\nASUNTO: ${title}\n\n${body.content}`,
      docType: body.docType || 'COTIZACION',
      sourceOrigin: `Correo entrante (${body.from || 'Webhook'})`,
      specialty: body.specialty || project.specialty,
    });

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId,
        actorType: 'INTEGRATION',
        title: `Documento recibido automáticamente: ${doc.name}`,
        description: `Ingresó desde "${doc.sourceOrigin}" y ya quedó disponible para consultas y comparaciones.`,
      }),
    );

    await this.webhookService.dispatchEvent(projectId, 'INBOUND_RECEIVED', {
      documentId: doc.id,
      documentName: doc.name,
      sourceOrigin: doc.sourceOrigin,
    });

    return { received: true, document: doc };
  }

  async getItemizado(id: string) {
    const project = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    return this.agentsService.extractItemizadoPartidas(project.documents ?? []);
  }

  async generateRfqPackage(
    id: string,
    body: { selectedPartidaIds: string[]; dueDateLabel?: string; customNotes?: string; recipients?: string },
  ) {
    const project = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    const rfq = await this.agentsService.generateRfqPackage(
      project.name,
      project.specialty,
      project.documents ?? [],
      body.selectedPartidaIds ?? [],
      body.dueDateLabel,
      body.customNotes,
    );

    if (project.status === 'EN_ESTUDIO' || project.status === 'CONSULTAS_ENVIADAS') {
      project.status = 'COTIZANDO';
      await this.projectRepo.save(project);
    }

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: `Solicitud de cotización (RFQ) generada (${rfq.selectedPartidas.length} partidas)`,
        description: body.recipients?.trim()
          ? `Paquete armado para enviar a: ${body.recipients.trim()}.`
          : 'Paquete de solicitud de cotización listo para enviar a subcontratistas.',
      }),
    );

    await this.webhookService.dispatchEvent(id, 'RFQ_GENERATED', {
      projectName: project.name,
      subject: rfq.subject,
      partidasCount: rfq.selectedPartidas.length,
      recipients: body.recipients || '',
    });

    return rfq;
  }

  async importFromMercadoPublico(codigo: string) {
    const imported = await this.mercadoPublico.fetchByCode(codigo);

    const project = await this.projectRepo.save(
      this.projectRepo.create({
        name: imported.nombre,
        clientName: imported.organismo,
        contractType: 'SUMA_ALZADA',
        specialty: 'Licitación Pública (MP)',
        status: 'EN_ESTUDIO',
        relatedProjectIdsJson: '[]',
        deadlinesJson: JSON.stringify(imported.deadlines),
        nextDeadlineDate: imported.deadlines[0]?.dateIso ?? null,
        nextDeadlineLabel: imported.deadlines[0]?.label ?? null,
      }),
    );

    await this.docsService.createFromText(project.id, {
      name: `Ficha Oficial ${imported.codigoExterno}`,
      filename: `ficha_mp_${imported.codigoExterno}.md`,
      content: imported.rawSummaryMarkdown,
      docType: 'BASES',
      sourceOrigin:
        imported.mode === 'LIVE_API'
          ? `Mercado Público LIVE (${imported.codigoExterno})`
          : `Mercado Público (${imported.codigoExterno})`,
      specialty: 'Licitación Pública',
    });

    if (imported.items.length > 0) {
      const itemizadoJson = JSON.stringify(
        {
          proyecto: imported.nombre,
          codigo_licitacion: imported.codigoExterno,
          partidas: imported.items.map((it) => ({
            id_partida: it.codigo,
            descripcion: it.nombre,
            unidad: it.unidad,
            cantidad: it.cantidad,
          })),
        },
        null,
        2,
      );
      await this.docsService.createFromText(project.id, {
        name: `Itemizado Publicado ${imported.codigoExterno}`,
        filename: `itemizado_${imported.codigoExterno}.json`,
        content: itemizadoJson,
        docType: 'ITEMIZADO',
        sourceOrigin: `Mercado Público (${imported.codigoExterno})`,
        specialty: 'Licitación Pública',
        mimeType: 'application/json',
      });
    }

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: project.id,
        actorType: 'INTEGRATION',
        title: `Licitación importada desde Mercado Público (${imported.codigoExterno})`,
        description: `Organismo: ${imported.organismo}. Se cargaron ${imported.deadlines.length} fecha(s) clave y ${imported.items.length} partida(s).`,
      }),
    );

    return {
      mode: imported.mode,
      project: await this.getDetail(project.id),
    };
  }

  async updateStatus(id: string, status: string) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.status = status;
    await this.projectRepo.save(project);
    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: `Estado actualizado a ${status.replace('_', ' ')}`,
        description: `Moviste esta licitación en tu embudo de seguimiento.`,
      }),
    );
    return this.getDetail(id);
  }

  async globalSearch(query: string) {
    const q = (query || '').trim().toLowerCase();
    if (!q) return { projects: [], documents: [] };

    const projects = await this.projectRepo.find({ relations: { documents: true } });
    const matchedProjects = projects
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.clientName.toLowerCase().includes(q) ||
          p.specialty.toLowerCase().includes(q),
      )
      .map((p) => ({
        id: p.id,
        name: p.name,
        clientName: p.clientName,
        status: p.status,
      }));

    const matchedDocs: Array<{
      documentId: string;
      documentName: string;
      docType: string;
      projectId: string;
      projectName: string;
      snippet: string;
    }> = [];

    for (const p of projects) {
      for (const d of p.documents ?? []) {
        const hay = `${d.name} ${d.sourceOrigin} ${d.extractedText || ''}`.toLowerCase();
        const idx = hay.indexOf(q);
        if (idx !== -1) {
          const textSrc = d.extractedText || d.name;
          const pos = textSrc.toLowerCase().indexOf(q);
          const snippet =
            pos >= 0
              ? textSrc.slice(Math.max(0, pos - 40), pos + 120).replace(/\s+/g, ' ')
              : d.sourceOrigin;
          matchedDocs.push({
            documentId: d.id,
            documentName: d.name,
            docType: d.docType,
            projectId: p.id,
            projectName: p.name,
            snippet,
          });
        }
      }
    }

    return {
      projects: matchedProjects.slice(0, 8),
      documents: matchedDocs.slice(0, 12),
    };
  }

  async getSubcontractorsMemory() {
    const projects = await this.projectRepo.find({ relations: { documents: true } });
    const indicators = await this.mindicador.getIndicators();
    const map = new Map<
      string,
      {
        provider: string;
        rut: string;
        projects: string[];
        currencies: string[];
        lastNetClp: number;
        recurringExclusions: Set<string>;
        complianceStatus: 'CUMPLE_BASES' | 'RIESGO_CONTRACTUAL';
        quotesCount: number;
      }
    >();

    for (const p of projects) {
      const quoteDocs = (p.documents ?? []).filter((d) => d.docType === 'COTIZACION');
      if (quoteDocs.length === 0) continue;
      const comp = await this.agentsService.runComparisonAndChallengerAgents(
        p.documents ?? [],
        null,
        indicators,
      );
      for (const q of comp.quotes) {
        const existing = map.get(q.provider) ?? {
          provider: q.provider,
          rut: q.rut,
          projects: [],
          currencies: [],
          lastNetClp: q.nominalNetClp,
          recurringExclusions: new Set<string>(),
          complianceStatus: q.contractStatus,
          quotesCount: 0,
        };
        if (!existing.projects.includes(p.name)) existing.projects.push(p.name);
        if (!existing.currencies.includes(q.originalCurrency)) existing.currencies.push(q.originalCurrency);
        existing.lastNetClp = q.nominalNetClp;
        existing.quotesCount += 1;
        if (q.contractStatus === 'RIESGO_CONTRACTUAL') existing.complianceStatus = 'RIESGO_CONTRACTUAL';
        for (const e of q.exclusionsSummary) existing.recurringExclusions.add(e);
        map.set(q.provider, existing);
      }
    }

    return [...map.values()].map((entry) => ({
      ...entry,
      recurringExclusions: [...entry.recurringExclusions],
    }));
  }

  // --- VISTA GENERAL / BASE DE CONOCIMIENTO VIVA ---

  async generateKnowledgeBase(id: string) {
    const project = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    // Auto-sanea encoding, Word (.doc/.docx) y clasifica archivos OTRO antes de analizar
    await this.docsService.reclassifyAndRepairProject(id);

    const refreshed = await this.projectRepo.findOne({ where: { id }, relations: { documents: true } });
    if (!refreshed) throw new NotFoundException('Proyecto no encontrado');

    const docs = refreshed.documents ?? [];
    const prevKb = this.safeParseJson<KnowledgeBaseSummary | null>(refreshed.knowledgeBaseJson, null);
    const prevIds = new Set(prevKb?.analyzedDocumentIds ?? []);
    const addedDocNames = prevKb
      ? docs.filter((d) => !prevIds.has(d.id)).map((d) => fixMojibake(d.name))
      : docs.slice(0, 6).map((d) => fixMojibake(d.name));

    const kb = await this.agentsService.generateKnowledgeBase(
      refreshed.name,
      docs,
      prevKb?.version ?? 0,
    );

    // Enriquecer metadata del proyecto si estaba "por definir"
    if (
      kb.inferredMetadata.clientName &&
      (!refreshed.clientName || /por definir/i.test(refreshed.clientName))
    ) {
      refreshed.clientName = kb.inferredMetadata.clientName.slice(0, 190);
    }
    if (
      kb.inferredMetadata.specialty &&
      (!refreshed.specialty || refreshed.specialty === 'General')
    ) {
      refreshed.specialty = kb.inferredMetadata.specialty.slice(0, 115);
    }
    if (!refreshed.nextDeadlineDate) {
      const allText = docs.map((d) => d.extractedText || '').join('\n');
      const deadlines = extractDeadlinesFromText(allText);
      if (deadlines.length > 0) {
        refreshed.deadlinesJson = JSON.stringify(deadlines);
        refreshed.nextDeadlineDate = deadlines[0].dateIso;
        refreshed.nextDeadlineLabel = deadlines[0].label;
      }
    }

    const history = this.safeParseJson<KnowledgeBaseHistoryEntry[]>(refreshed.knowledgeBaseHistoryJson, []);
    const summaryNote = prevKb
      ? addedDocNames.length > 0
        ? `Actualizado con ${addedDocNames.length} archivo(s) nuevo(s) (${docs.length} totales).`
        : `Regenerado manualmente sobre ${docs.length} archivo(s).`
      : `Resumen inicial generado sobre ${docs.length} archivo(s).`;

    history.unshift({
      version: kb.version,
      generatedAt: kb.generatedAt,
      docCount: docs.length,
      summaryNote,
      addedDocNames: addedDocNames.slice(0, 10),
    });

    refreshed.knowledgeBaseJson = JSON.stringify(kb);
    refreshed.knowledgeBaseUpdatedAt = kb.generatedAt;
    refreshed.knowledgeBaseHistoryJson = JSON.stringify(history.slice(0, 20));
    await this.projectRepo.save(refreshed);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'ASSISTANT',
        title: `Vista General actualizada (v${kb.version})`,
        description: `${summaryNote} Detectados ${kb.keyRisks.length} riesgo(s), ${kb.answeredQuestions.length} FAQ(s) y ${kb.openQuestions.length} pregunta(s) abierta(s).`,
      }),
    );

    return this.getDetail(id);
  }

  async updateKnowledgeBaseRiskStatus(
    id: string,
    riskId: string,
    status: 'PENDIENTE' | 'REVISADO' | 'DESCARTADO',
  ) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    const kb = this.safeParseJson<KnowledgeBaseSummary | null>(project.knowledgeBaseJson, null);
    if (!kb) throw new NotFoundException('Aún no existe un resumen generado para esta licitación.');

    kb.keyRisks = kb.keyRisks.map((r) => (r.id === riskId ? { ...r, status } : r));
    project.knowledgeBaseJson = JSON.stringify(kb);
    await this.projectRepo.save(project);
    return this.getDetail(id);
  }

  async promoteOpenQuestionToBases(id: string, questionId: string) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    const kb = this.safeParseJson<KnowledgeBaseSummary | null>(project.knowledgeBaseJson, null);
    if (!kb) throw new NotFoundException('Aún no existe un resumen generado.');

    const target = kb.openQuestions.find((q) => q.id === questionId);
    if (!target) throw new NotFoundException('Pregunta no encontrada.');

    const state: ProjectWorkflowState = project.workflowStateJson
      ? (JSON.parse(project.workflowStateJson) as ProjectWorkflowState)
      : { stage: 'IDLE', audit: null, comparison: null, proposal: null, humanNotes: [] };

    if (!state.audit) {
      state.audit = {
        engine: 'LOCAL_DYNAMIC_AGENT',
        contractType: project.contractType,
        requiresBankGuarantee: false,
        adminClauses: [],
        findings: [],
        questions: [],
      };
      state.stage = 'AUDIT_READY';
    }

    const alreadyAdded = state.audit.questions.some((q) => q.question === target.question);
    if (!alreadyAdded) {
      state.audit.questions.push({
        number: state.audit.questions.length + 1,
        reference: `Vista General (${target.sourceDoc})`,
        question: target.question,
        purpose: target.reason,
        addedByHuman: true,
      });
    }

    target.promotedToBases = true;
    project.knowledgeBaseJson = JSON.stringify(kb);
    project.workflowStateJson = JSON.stringify(state);
    await this.projectRepo.save(project);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: 'Pregunta promovida a Serie de Consultas',
        description: `"${target.question.slice(0, 120)}" agregada al borrador de /bases.`,
      }),
    );

    return this.getDetail(id);
  }

  // --- CUADERNO DE NOTAS DEL ESTUDIO ---

  async addNote(
    id: string,
    body: {
      title: string;
      content: string;
      tag?: 'NOTA' | 'RIESGO' | 'PENDIENTE' | 'REVISADO';
      documentId?: string | null;
      documentName?: string | null;
    },
  ) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    const notes = this.safeParseJson<ProjectNote[]>(project.notesJson, []);
    const now = new Date().toISOString();
    const note: ProjectNote = {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: (body.title || '').trim() || 'Nota de estudio',
      content: (body.content || '').trim(),
      tag: body.tag || 'NOTA',
      documentId: body.documentId || null,
      documentName: body.documentName || null,
      createdAt: now,
      updatedAt: now,
    };
    notes.unshift(note);
    project.notesJson = JSON.stringify(notes);
    await this.projectRepo.save(project);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: id,
        actorType: 'USER',
        title: `Nota agregada: ${note.title}`,
        description: note.documentName
          ? `Vinculada a ${note.documentName} · [${note.tag}]`
          : `Etiqueta: ${note.tag}`,
      }),
    );

    return this.getDetail(id);
  }

  async updateNote(
    id: string,
    noteId: string,
    patch: { title?: string; content?: string; tag?: 'NOTA' | 'RIESGO' | 'PENDIENTE' | 'REVISADO' },
  ) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    const notes = this.safeParseJson<ProjectNote[]>(project.notesJson, []);
    const now = new Date().toISOString();
    const next = notes.map((n) =>
      n.id === noteId
        ? {
            ...n,
            title: patch.title !== undefined ? patch.title.trim() || n.title : n.title,
            content: patch.content !== undefined ? patch.content.trim() : n.content,
            tag: patch.tag ?? n.tag,
            updatedAt: now,
          }
        : n,
    );
    project.notesJson = JSON.stringify(next);
    await this.projectRepo.save(project);
    return this.getDetail(id);
  }

  async deleteNote(id: string, noteId: string) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    const notes = this.safeParseJson<ProjectNote[]>(project.notesJson, []);
    project.notesJson = JSON.stringify(notes.filter((n) => n.id !== noteId));
    await this.projectRepo.save(project);
    return this.getDetail(id);
  }

  private safeParseJson<T>(raw: string | null, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private safeParseDeadlines(raw: string | null): ProjectDeadline[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private safeParseArray(raw: string | null): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
}

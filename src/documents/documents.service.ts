import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { DocumentEntity } from '../entities/document.entity';
import { ActivityLogEntity } from '../entities/activity-log.entity';
import { RagService } from '../ai/rag.service';
import { OpenAiService } from '../ai/openai.service';
import { fixMojibake, sanitizeFilename } from '../common/text-encoding';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mammoth = require('mammoth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const WordExtractor = require('word-extractor');

export const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');

export interface UploadedFilePayload {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

@Injectable()
export class DocumentsService {
  constructor(
    @InjectRepository(DocumentEntity)
    private readonly docRepo: Repository<DocumentEntity>,
    @InjectRepository(ActivityLogEntity)
    private readonly activityRepo: Repository<ActivityLogEntity>,
    private readonly ragService: RagService,
    private readonly openai: OpenAiService,
  ) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  async extractTextFromFile(
    buffer: Buffer,
    mimeType: string,
    filename: string,
    options?: { deferVision?: boolean },
  ): Promise<string> {
    const lower = filename.toLowerCase();
    if (mimeType === 'application/pdf' || lower.endsWith('.pdf')) {
      try {
        if (typeof pdfParse === 'function') {
          let pageCounter = 0;
          const parsed = await pdfParse(buffer, {
            pagerender: async (pageData: {
              getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
            }) => {
              pageCounter += 1;
              const textContent = await pageData.getTextContent();
              const pageText = textContent.items
                .map((item) => item.str || '')
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim();
              return `\n--- PÁGINA ${pageCounter} ---\n${pageText}\n`;
            },
          });
          if (parsed?.text && parsed.text.trim().length > 0) {
            return parsed.text.trim();
          }
        } else if (pdfParse?.PDFParse) {
          const p = new pdfParse.PDFParse({ data: buffer });
          const res = await p.getText();
          if (res?.text && res.text.trim().length > 0) {
            return res.text.trim();
          }
        }
        return `[PDF cargado: ${filename}. No contenía texto seleccionable; se recomienda revisar en el previsualizador.]`;
      } catch {
        return `[PDF cargado: ${filename}. Disponible para previsualización.]`;
      }
    }

    if (mimeType.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(lower)) {
      if (options?.deferVision) {
        return `[Plano / Imagen cargada: ${filename}. Disponible en previsualizador${this.openai.isConfigured() ? '; analizando viñeta y notas en segundo plano...' : '.'}]`;
      }
      const b64 = `data:${mimeType || 'image/png'};base64,${buffer.toString('base64')}`;
      const visionSummary = await this.openai.analyzePlanImage(b64, filename);
      if (visionSummary) {
        return `[Análisis visual de plano ${filename}]\n${visionSummary}`;
      }
      return `[Plano / Imagen cargada: ${filename}. Disponible en previsualizador; configura OPENAI_API_KEY para lectura automática de notas y viñetas.]`;
    }

    if (
      lower.endsWith('.docx') ||
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      try {
        const res = await mammoth.extractRawText({ buffer });
        const text = fixMojibake((res?.value || '').trim());
        if (text.length > 0) return text;
        return `[Documento Word (.docx) cargado: ${filename}. Sin texto extraíble.]`;
      } catch {
        return `[Documento Word (.docx) cargado: ${filename}. Disponible para previsualización y descarga.]`;
      }
    }

    if (lower.endsWith('.doc') || mimeType === 'application/msword') {
      try {
        const extractor = new WordExtractor();
        const extracted = await extractor.extract(buffer);
        const parts = [
          extracted.getHeaders?.() || '',
          extracted.getBody?.() || '',
          extracted.getFootnotes?.() || '',
        ]
          .map((s: string) => s.trim())
          .filter(Boolean);
        const text = fixMojibake(parts.join('\n\n'));
        if (text.length > 0) return text;
        return `[Documento Word (.doc) cargado: ${filename}. Sin texto extraíble.]`;
      } catch {
        return `[Documento Word (.doc) cargado: ${filename}. Disponible para descarga.]`;
      }
    }

    // Avoid dumping raw binary bytes into extractedText for non-text binary files
    if (/\.(dwg|dxf|zip|rar|7z|xls|xlsx|ppt|pptx|exe|bin)$/i.test(lower)) {
      return `[Archivo binario cargado: ${filename}. Disponible para descarga.]`;
    }

    return fixMojibake(buffer.toString('utf-8'));
  }

  private async enrichImageInBackground(
    docId: string,
    buffer: Buffer,
    mimeType: string,
    filename: string,
  ): Promise<void> {
    if (!this.openai.isConfigured()) return;
    try {
      const b64 = `data:${mimeType || 'image/png'};base64,${buffer.toString('base64')}`;
      const visionSummary = await this.openai.analyzePlanImage(b64, filename);
      if (!visionSummary) return;
      const doc = await this.docRepo.findOne({ where: { id: docId } });
      if (!doc) return;
      doc.extractedText = `[Análisis visual de plano ${filename}]\n${visionSummary}`;
      const updated = await this.docRepo.save(doc);
      await this.ragService.indexDocumentFast(updated);
    } catch {
      // Background vision enrichment should never disrupt uploads
    }
  }

  async createFromUpload(
    projectId: string,
    file: UploadedFilePayload,
    meta: {
      name?: string;
      docType?: string;
      sourceOrigin?: string;
      specialty?: string;
      notes?: string;
      parentDocumentId?: string | null;
      version?: number;
      skipActivityLog?: boolean;
    },
  ): Promise<DocumentEntity> {
    await fs.promises.mkdir(UPLOADS_DIR, { recursive: true });
    const cleanOriginalName = sanitizeFilename(file.originalname);
    const safeName = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${cleanOriginalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const fullPath = path.join(UPLOADS_DIR, safeName);
    await fs.promises.writeFile(fullPath, file.buffer);

    const isImg =
      file.mimetype.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(cleanOriginalName.toLowerCase());

    const extractedText = await this.extractTextFromFile(
      file.buffer,
      file.mimetype,
      cleanOriginalName,
      { deferVision: isImg },
    );

    const cleanName = sanitizeFilename(meta.name?.trim() || cleanOriginalName);
    const cleanOrigin = fixMojibake(meta.sourceOrigin || 'Carga manual');
    const cleanNotes = fixMojibake(meta.notes || '');

    const doc = this.docRepo.create({
      projectId,
      name: cleanName,
      originalFilename: cleanOriginalName,
      mimeType: file.mimetype || 'application/octet-stream',
      sizeBytes: file.size,
      storagePath: fullPath,
      docType: meta.docType || this.inferDocType(cleanOriginalName, cleanOrigin),
      sourceOrigin: cleanOrigin,
      specialty: meta.specialty || 'General',
      notes: cleanNotes,
      version: meta.version ?? 1,
      parentDocumentId: meta.parentDocumentId ?? null,
      extractedText,
      indexedForRag: false,
    });

    const saved = await this.docRepo.save(doc);
    await this.ragService.indexDocumentFast(saved);

    if (isImg && this.openai.isConfigured()) {
      void this.enrichImageInBackground(saved.id, file.buffer, file.mimetype, file.originalname);
    }

    if (!meta.skipActivityLog) {
      await this.activityRepo.save(
        this.activityRepo.create({
          projectId,
          actorType: 'USER',
          title: `Documento agregado: ${saved.name} (v${saved.version})`,
          description: `Tipo: ${saved.docType} · Origen: ${saved.sourceOrigin}. Indexado automáticamente para consultas.`,
        }),
      );
    }

    return saved;
  }

  async createFromText(
    projectId: string,
    params: {
      name: string;
      filename: string;
      content: string;
      docType: string;
      sourceOrigin: string;
      specialty?: string;
      notes?: string;
      mimeType?: string;
    },
  ): Promise<DocumentEntity> {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const safeName = `${Date.now()}-${params.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const fullPath = path.join(UPLOADS_DIR, safeName);
    fs.writeFileSync(fullPath, params.content, 'utf-8');

    const doc = this.docRepo.create({
      projectId,
      name: params.name,
      originalFilename: params.filename,
      mimeType: params.mimeType || 'text/plain; charset=utf-8',
      sizeBytes: Buffer.byteLength(params.content, 'utf-8'),
      storagePath: fullPath,
      docType: params.docType,
      sourceOrigin: params.sourceOrigin,
      specialty: params.specialty || 'Climatización',
      notes: params.notes || '',
      version: 1,
      parentDocumentId: null,
      extractedText: params.content,
      indexedForRag: false,
    });

    const saved = await this.docRepo.save(doc);
    await this.ragService.indexDocument(saved);
    return saved;
  }

  inferDocType(filename: string, contextPath = ''): string {
    const f = sanitizeFilename(filename).toLowerCase();
    const ctx = fixMojibake(contextPath).toLowerCase();
    const combined = `${ctx} ${f}`;

    // Itemizados & presupuestos
    if (
      f.includes('itemizado') ||
      f.includes('ppto') ||
      f.includes('presupuesto') ||
      f.includes('cubica') ||
      /^crc[\s_-]/i.test(f) ||
      ctx.includes('presupuesto') ||
      f.endsWith('.csv') ||
      f.endsWith('.xlsx') ||
      f.endsWith('.xls')
    ) {
      return 'ITEMIZADO';
    }

    // Cotizaciones de subcontratistas
    if (f.includes('cotiz') || f.includes('subcontrat') || f.includes('oferta')) {
      return 'COTIZACION';
    }

    // Bases Administrativas (BAE, BAG, decretos, resoluciones, anexos administrativos)
    if (
      f.includes('base') ||
      /\bbae\b/.test(f) ||
      /\bbag\b/.test(f) ||
      f.startsWith('bae.') ||
      f.startsWith('bag.') ||
      f.includes('anexo') ||
      f.includes('resoluc') ||
      f.includes('decreto') ||
      /^d\.a[\s._-]/.test(f) ||
      f.includes('ficha_mp') ||
      f.includes('ficha oficial')
    ) {
      return 'BASES';
    }

    // Especificaciones Técnicas (EETT, memorias de cálculo, informes técnicos)
    if (
      f.includes('eett') ||
      f.includes('especif') ||
      f.includes('memoria') ||
      /^mc[\s_-]/.test(f) ||
      f.includes('informe_tecnico') ||
      f.includes('informe tecnico') ||
      f.includes('informe técnico')
    ) {
      return 'EETT';
    }

    // Aclaraciones, adendas y actas
    if (
      f.includes('aclarac') ||
      f.includes('adenda') ||
      f.includes('enmienda') ||
      f.includes('consulta') ||
      f.includes('respuesta') ||
      f.includes('acta')
    ) {
      return 'ACLARACION';
    }

    // Planos y láminas
    if (
      f.includes('plano') ||
      f.includes('lamina') ||
      f.includes('lámina') ||
      f.includes('planta') ||
      f.includes('detalle') ||
      f.includes('arquitectura') ||
      f.includes('estructura') ||
      f.includes('proyecto_electrico') ||
      f.includes('proyecto electrico') ||
      f.includes('agua_servida') ||
      f.includes('alcantarillado') ||
      f.includes('recinto') ||
      /^casa[\s_-]/.test(f) ||
      /^a\.\d+/.test(f) ||
      combined.includes('arquitectura') ||
      combined.includes('estructura') ||
      combined.includes('electrico') ||
      combined.includes('eléctrico') ||
      combined.includes('sanitario') ||
      /\.(png|jpe?g|webp|dwg|dxf)$/i.test(f)
    ) {
      return 'PLANO';
    }

    return 'OTRO';
  }

  async createBatchFromUpload(
    projectId: string,
    files: UploadedFilePayload[],
    body: {
      metaList?: string;
      sourceOrigin?: string;
      specialty?: string;
    },
  ): Promise<DocumentEntity[]> {
    let metaArr: Array<{
      name?: string;
      docType?: string;
      sourceOrigin?: string;
      specialty?: string;
      notes?: string;
      relativePath?: string;
    }> = [];

    if (body.metaList) {
      try {
        metaArr = JSON.parse(body.metaList);
      } catch {
        metaArr = [];
      }
    }

    const created: DocumentEntity[] = [];
    const concurrency = 4;

    for (let i = 0; i < files.length; i += concurrency) {
      const slice = files.slice(i, i + concurrency);
      const batchDocs = await Promise.all(
        slice.map((file, offset) => {
          const idx = i + offset;
          const m = metaArr[idx] || {};
          const relPath = sanitizeFilename(m.relativePath || file.originalname);
          const folder = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
          return this.createFromUpload(projectId, file, {
            name: m.name || file.originalname,
            docType: m.docType || this.inferDocType(file.originalname, folder || relPath),
            sourceOrigin:
              m.sourceOrigin || (folder ? `Carpeta: ${folder}` : (body.sourceOrigin || 'Carga manual')),
            specialty: m.specialty || body.specialty || 'General',
            notes: m.notes || (folder ? `Ruta en carpeta: ${relPath}` : ''),
            skipActivityLog: true,
          });
        }),
      );
      created.push(...batchDocs);
    }

    if (created.length > 0) {
      const sampleNames = created
        .slice(0, 3)
        .map((d) => d.name)
        .join(', ');
      const extra = created.length > 3 ? ` y ${created.length - 3} más` : '';
      await this.activityRepo.save(
        this.activityRepo.create({
          projectId,
          actorType: 'USER',
          title:
            created.length === 1
              ? `Documento agregado: ${created[0].name} (v${created[0].version})`
              : `${created.length} documentos agregados en lote`,
          description: `${sampleNames}${extra}. Indexados automáticamente para consultas.`,
        }),
      );
    }

    return created;
  }

  async findOne(id: string): Promise<DocumentEntity> {
    const doc = await this.docRepo.findOne({ where: { id } });
    if (!doc) throw new NotFoundException('Documento no encontrado');
    return doc;
  }

  async updateMetadata(
    id: string,
    patch: {
      name?: string;
      docType?: string;
      sourceOrigin?: string;
      specialty?: string;
      notes?: string;
    },
  ): Promise<DocumentEntity> {
    const doc = await this.findOne(id);
    if (patch.name !== undefined) doc.name = patch.name.trim() || doc.name;
    if (patch.docType !== undefined) doc.docType = patch.docType;
    if (patch.sourceOrigin !== undefined) doc.sourceOrigin = patch.sourceOrigin;
    if (patch.specialty !== undefined) doc.specialty = patch.specialty;
    if (patch.notes !== undefined) doc.notes = patch.notes;
    const saved = await this.docRepo.save(doc);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: doc.projectId,
        actorType: 'USER',
        title: `Ficha actualizada: ${saved.name}`,
        description: `Clasificado como ${saved.docType} · Origen: ${saved.sourceOrigin}.`,
      }),
    );

    return saved;
  }

  async cloneDocument(id: string): Promise<DocumentEntity> {
    const orig = await this.findOne(id);
    const copyPath = path.join(UPLOADS_DIR, `${Date.now()}-copy-${path.basename(orig.storagePath)}`);
    if (fs.existsSync(orig.storagePath)) {
      fs.copyFileSync(orig.storagePath, copyPath);
    }

    const cloned = this.docRepo.create({
      projectId: orig.projectId,
      name: `${orig.name} (Copia)`,
      originalFilename: orig.originalFilename,
      mimeType: orig.mimeType,
      sizeBytes: orig.sizeBytes,
      storagePath: copyPath,
      docType: orig.docType,
      sourceOrigin: orig.sourceOrigin,
      specialty: orig.specialty,
      notes: orig.notes,
      version: 1,
      parentDocumentId: orig.id,
      extractedText: orig.extractedText,
      indexedForRag: false,
    });
    const saved = await this.docRepo.save(cloned);
    await this.ragService.indexDocument(saved);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: orig.projectId,
        actorType: 'USER',
        title: `Documento clonado: ${saved.name}`,
        description: `Se creó una copia independiente a partir de "${orig.name}".`,
      }),
    );
    return saved;
  }

  async computeVersionDiff(prevText: string, nextText: string, docName: string, nextVersion: number): Promise<string> {
    if (this.openai.isConfigured()) {
      const aiDiff = await this.openai.chatText(
        'Eres un experto en licitaciones de construcción en Chile. Compara la versión anterior y la nueva versión de un documento (ej: Adenda o EETT v2) y resume en máximo 4 viñetas qué cambió y si impacta precios, plazos o alcances.',
        `DOCUMENTO: ${docName} (v${nextVersion})\n\n--- VERSIÓN ANTERIOR ---\n${prevText.slice(0, 6000)}\n\n--- NUEVA VERSIÓN ---\n${nextText.slice(0, 6000)}`,
      );
      if (aiDiff) return aiDiff;
    }

    const prevLines = new Set(prevText.split('\n').map((l) => l.trim()).filter(Boolean));
    const nextLines = new Set(nextText.split('\n').map((l) => l.trim()).filter(Boolean));
    const added = [...nextLines].filter((l) => !prevLines.has(l)).slice(0, 4);
    const removed = [...prevLines].filter((l) => !nextLines.has(l)).slice(0, 3);

    if (added.length === 0 && removed.length === 0) {
      return `Sin cambios de texto detectados respecto a v${nextVersion - 1}.`;
    }

    const parts: string[] = [];
    if (added.length > 0) {
      parts.push(`Agregado/Modificado (${added.length} líneas): ${added.map((a) => `"${a.slice(0, 90)}"`).join(' · ')}`);
    }
    if (removed.length > 0) {
      parts.push(`Eliminado (${removed.length} líneas): ${removed.map((r) => `"${r.slice(0, 80)}"`).join(' · ')}`);
    }
    return parts.join('\n');
  }

  async createNewVersion(id: string, file: UploadedFilePayload, notes?: string): Promise<DocumentEntity> {
    const prev = await this.findOne(id);
    const created = await this.createFromUpload(prev.projectId, file, {
      name: prev.name,
      docType: prev.docType,
      sourceOrigin: prev.sourceOrigin,
      specialty: prev.specialty,
      notes: notes || `Nueva versión basada en v${prev.version}`,
      parentDocumentId: prev.parentDocumentId || prev.id,
      version: prev.version + 1,
    });

    created.versionDiffSummary = await this.computeVersionDiff(
      prev.extractedText || '',
      created.extractedText || '',
      prev.name,
      created.version,
    );
    await this.docRepo.save(created);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: prev.projectId,
        actorType: 'ASSISTANT',
        title: `Alerta de cambios: ${created.name} (v${prev.version} → v${created.version})`,
        description: created.versionDiffSummary,
      }),
    );

    return created;
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    const doc = await this.findOne(id);
    if (fs.existsSync(doc.storagePath)) {
      try {
        fs.unlinkSync(doc.storagePath);
      } catch {
        // ignore fs error
      }
    }
    await this.docRepo.delete({ id });
    return { deleted: true };
  }

  async bulkUpdateMetadata(
    ids: string[],
    patch: { docType?: string; specialty?: string },
  ): Promise<{ updated: number }> {
    if (!ids || ids.length === 0) return { updated: 0 };
    const docs = await this.docRepo.find({ where: { id: In(ids) } });
    if (docs.length === 0) return { updated: 0 };

    for (const d of docs) {
      if (patch.docType) d.docType = patch.docType;
      if (patch.specialty) d.specialty = patch.specialty;
    }
    await this.docRepo.save(docs);

    await this.activityRepo.save(
      this.activityRepo.create({
        projectId: docs[0].projectId,
        actorType: 'USER',
        title: `Clasificación masiva (${docs.length} archivos)`,
        description: patch.docType
          ? `Se actualizaron ${docs.length} documento(s) a tipo ${patch.docType}.`
          : `Se actualizaron los metadatos de ${docs.length} documento(s).`,
      }),
    );
    return { updated: docs.length };
  }

  async bulkRemove(ids: string[]): Promise<{ deleted: number }> {
    if (!ids || ids.length === 0) return { deleted: 0 };
    const docs = await this.docRepo.find({ where: { id: In(ids) } });
    for (const doc of docs) {
      if (fs.existsSync(doc.storagePath)) {
        try {
          fs.unlinkSync(doc.storagePath);
        } catch {
          // ignore
        }
      }
    }
    if (docs.length > 0) {
      await this.docRepo.delete({ id: In(docs.map((d) => d.id)) });
    }
    return { deleted: docs.length };
  }

  async getWordPreview(id: string): Promise<{
    kind: 'docx-html' | 'doc-text' | 'fallback';
    html?: string;
    text: string;
  }> {
    const doc = await this.findOne(id);
    const lower = doc.originalFilename.toLowerCase();

    if (!fs.existsSync(doc.storagePath)) {
      return { kind: 'fallback', text: doc.extractedText || 'Archivo no disponible en disco.' };
    }

    const buffer = await fs.promises.readFile(doc.storagePath);

    if (lower.endsWith('.docx')) {
      try {
        const htmlRes = await mammoth.convertToHtml({ buffer });
        const rawRes = await mammoth.extractRawText({ buffer });
        const cleanText = fixMojibake((rawRes?.value || '').trim());
        // Repair stored extractedText if it previously contained binary garbage
        if (cleanText && (!doc.extractedText || doc.extractedText.includes('\uFFFD') || doc.extractedText.startsWith('PK'))) {
          doc.extractedText = cleanText;
          await this.docRepo.save(doc);
          await this.ragService.indexDocumentFast(doc);
        }
        return { kind: 'docx-html', html: htmlRes?.value || '', text: cleanText };
      } catch {
        return { kind: 'fallback', text: doc.extractedText || '' };
      }
    }

    if (lower.endsWith('.doc')) {
      try {
        const extractor = new WordExtractor();
        const extracted = await extractor.extract(buffer);
        const parts = [
          extracted.getHeaders?.() || '',
          extracted.getBody?.() || '',
          extracted.getFootnotes?.() || '',
        ]
          .map((s: string) => s.trim())
          .filter(Boolean);
        const cleanText = fixMojibake(parts.join('\n\n'));
        if (cleanText && (!doc.extractedText || doc.extractedText.includes('\uFFFD') || /[\x00-\x08]/.test(doc.extractedText))) {
          doc.extractedText = cleanText;
          await this.docRepo.save(doc);
          await this.ragService.indexDocumentFast(doc);
        }
        return { kind: 'doc-text', text: cleanText || 'Documento Word sin texto extraíble.' };
      } catch {
        return { kind: 'fallback', text: 'No se pudo extraer texto de este archivo .doc. Puedes descargarlo para abrirlo en Word.' };
      }
    }

    return { kind: 'fallback', text: doc.extractedText || '' };
  }

  async reclassifyAndRepairProject(projectId: string): Promise<{
    reclassified: number;
    repairedEncoding: number;
    repairedWord: number;
  }> {
    const docs = await this.docRepo.find({ where: { projectId } });
    let reclassified = 0;
    let repairedEncoding = 0;
    let repairedWord = 0;

    for (const doc of docs) {
      let changed = false;
      const cleanName = sanitizeFilename(doc.name);
      const cleanOrig = sanitizeFilename(doc.originalFilename);
      const cleanOrigin = fixMojibake(doc.sourceOrigin || '');
      const cleanNotes = fixMojibake(doc.notes || '');

      if (cleanName !== doc.name || cleanOrig !== doc.originalFilename || cleanOrigin !== doc.sourceOrigin || cleanNotes !== doc.notes) {
        doc.name = cleanName;
        doc.originalFilename = cleanOrig;
        doc.sourceOrigin = cleanOrigin;
        doc.notes = cleanNotes;
        repairedEncoding += 1;
        changed = true;
      }

      if (doc.docType === 'OTRO') {
        const inferred = this.inferDocType(doc.originalFilename, `${doc.sourceOrigin} ${doc.notes}`);
        if (inferred !== 'OTRO') {
          doc.docType = inferred;
          reclassified += 1;
          changed = true;
        }
      }

      const lower = doc.originalFilename.toLowerCase();
      const needsWordRepair =
        (lower.endsWith('.doc') || lower.endsWith('.docx')) &&
        fs.existsSync(doc.storagePath) &&
        (!doc.extractedText ||
          doc.extractedText.includes('\uFFFD') ||
          doc.extractedText.startsWith('PK') ||
          // eslint-disable-next-line no-control-regex
          /[\x00-\x08]/.test(doc.extractedText));

      if (needsWordRepair) {
        const buffer = await fs.promises.readFile(doc.storagePath);
        const extracted = await this.extractTextFromFile(buffer, doc.mimeType, doc.originalFilename);
        if (extracted && extracted !== doc.extractedText) {
          doc.extractedText = extracted;
          repairedWord += 1;
          changed = true;
        }
      }

      if (changed) {
        const saved = await this.docRepo.save(doc);
        if (needsWordRepair) {
          await this.ragService.indexDocumentFast(saved);
        }
      }
    }

    if (reclassified > 0 || repairedEncoding > 0 || repairedWord > 0) {
      await this.activityRepo.save(
        this.activityRepo.create({
          projectId,
          actorType: 'ASSISTANT',
          title: 'Auto-clasificación y saneamiento del expediente',
          description: `Clasificados: ${reclassified} · Nombres saneados: ${repairedEncoding} · Documentos Word re-indexados: ${repairedWord}.`,
        }),
      );
    }

    return { reclassified, repairedEncoding, repairedWord };
  }
}

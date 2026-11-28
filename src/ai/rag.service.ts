import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { DocumentEntity } from '../entities/document.entity';
import { DocumentChunkEntity } from '../entities/document-chunk.entity';
import { ProjectEntity } from '../entities/project.entity';
import { OpenAiService } from './openai.service';
import { fixMojibake } from '../common/text-encoding';

export interface RagCitation {
  documentId: string;
  documentName: string;
  docType: string;
  sectionRef: string;
  excerpt: string;
  score: number;
}

export interface RagAnswer {
  answer: string;
  citations: RagCitation[];
  mode: 'OPENAI_RAG' | 'LOCAL_HYBRID_RAG';
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9.\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

@Injectable()
export class RagService {
  constructor(
    @InjectRepository(DocumentChunkEntity)
    private readonly chunkRepo: Repository<DocumentChunkEntity>,
    @InjectRepository(DocumentEntity)
    private readonly docRepo: Repository<DocumentEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projectRepo: Repository<ProjectEntity>,
    private readonly openai: OpenAiService,
  ) {}

  chunkText(text: string): Array<{ sectionRef: string; content: string }> {
    const clean = text.trim();
    if (!clean) return [];

    // Si el texto viene de un PDF con marcadores --- PÁGINA N ---, preservar número de página exacto
    if (/---\s*PÁGINA\s+\d+\s*---/i.test(clean)) {
      const pageBlocks = clean.split(/(?=---\s*PÁGINA\s+\d+\s*---)/i);
      const pdfChunks: Array<{ sectionRef: string; content: string }> = [];
      for (const block of pageBlocks) {
        const pageMatch = block.match(/---\s*PÁGINA\s+(\d+)\s*---/i);
        const pageNum = pageMatch ? pageMatch[1] : '1';
        const body = block.replace(/---\s*PÁGINA\s+\d+\s*---/i, '').trim();
        if (!body) continue;
        if (body.length <= 1050) {
          pdfChunks.push({ sectionRef: `Pág. ${pageNum}`, content: body });
        } else {
          let start = 0;
          let part = 1;
          while (start < body.length) {
            pdfChunks.push({
              sectionRef: `Pág. ${pageNum} (parte ${part})`,
              content: body.slice(start, start + 950),
            });
            start += 800;
            part++;
          }
        }
      }
      return pdfChunks;
    }

    // Split by markdown headings or legal articles if present
    const rawBlocks = clean.split(/\n(?=#{1,4}\s+|ART[ÍI]CULO\s+\d+|PARTIDA\s+\d+)/i);
    const chunks: Array<{ sectionRef: string; content: string }> = [];

    for (let i = 0; i < rawBlocks.length; i++) {
      const block = rawBlocks[i].trim();
      if (!block) continue;
      const firstLine = block.split('\n')[0].replace(/^#+\s*/, '').trim().slice(0, 80);
      const sectionRef = firstLine || `Sección ${i + 1}`;

      if (block.length <= 1000) {
        chunks.push({ sectionRef, content: block });
      } else {
        let start = 0;
        let part = 1;
        while (start < block.length) {
          const slice = block.slice(start, start + 950);
          chunks.push({
            sectionRef: `${sectionRef} (parte ${part})`,
            content: slice,
          });
          start += 800;
          part++;
        }
      }
    }

    return chunks;
  }

  async indexDocument(doc: DocumentEntity): Promise<number> {
    await this.chunkRepo.delete({ documentId: doc.id });
    const pieces = this.chunkText(doc.extractedText || '');
    if (pieces.length === 0) {
      doc.indexedForRag = false;
      await this.docRepo.save(doc);
      return 0;
    }

    const inputs = pieces.map((p) => `${doc.name} | ${p.sectionRef}\n${p.content}`);
    const embeddings = await this.openai.createEmbeddingsBatch(inputs);

    const entities = pieces.map((p, idx) =>
      this.chunkRepo.create({
        documentId: doc.id,
        chunkIndex: idx,
        sectionRef: p.sectionRef,
        content: p.content,
        embeddingJson: embeddings[idx] ? JSON.stringify(embeddings[idx]) : null,
      }),
    );

    await this.chunkRepo.save(entities, { chunk: 50 });
    doc.indexedForRag = true;
    await this.docRepo.save(doc);
    return entities.length;
  }

  /**
   * Guarda los chunks de texto de forma inmediata (búsqueda por palabras clave al instante)
   * y enriquece con embeddings semánticos en segundo plano sin bloquear la subida.
   */
  async indexDocumentFast(doc: DocumentEntity): Promise<number> {
    await this.chunkRepo.delete({ documentId: doc.id });
    const pieces = this.chunkText(doc.extractedText || '');
    if (pieces.length === 0) {
      doc.indexedForRag = false;
      await this.docRepo.save(doc);
      return 0;
    }

    const entities = pieces.map((p, idx) =>
      this.chunkRepo.create({
        documentId: doc.id,
        chunkIndex: idx,
        sectionRef: p.sectionRef,
        content: p.content,
        embeddingJson: null,
      }),
    );

    const savedChunks = await this.chunkRepo.save(entities, { chunk: 50 });
    doc.indexedForRag = true;
    await this.docRepo.save(doc);

    if (this.openai.isConfigured()) {
      void this.enrichEmbeddingsInBackground(doc.name, savedChunks);
    }

    return savedChunks.length;
  }

  private async enrichEmbeddingsInBackground(
    docName: string,
    chunks: DocumentChunkEntity[],
  ): Promise<void> {
    try {
      const inputs = chunks.map((c) => `${docName} | ${c.sectionRef}\n${c.content}`);
      const embeddings = await this.openai.createEmbeddingsBatch(inputs);
      const toUpdate: DocumentChunkEntity[] = [];
      for (let i = 0; i < chunks.length; i++) {
        if (embeddings[i]) {
          chunks[i].embeddingJson = JSON.stringify(embeddings[i]);
          toUpdate.push(chunks[i]);
        }
      }
      if (toUpdate.length > 0) {
        await this.chunkRepo.save(toUpdate, { chunk: 50 });
      }
    } catch {
      // Background enrichment failure should never disrupt uploads
    }
  }

  async queryProject(
    projectId: string,
    question: string,
    selectedDocumentIds?: string[],
    includeRelatedProjects = true,
  ): Promise<RagAnswer> {
    const project = await this.projectRepo.findOne({ where: { id: projectId } });
    if (!project) {
      return {
        answer: 'No se encontró la carpeta del proyecto.',
        citations: [],
        mode: 'LOCAL_HYBRID_RAG',
      };
    }

    const projectIds = [projectId];
    if (includeRelatedProjects && project.relatedProjectIdsJson) {
      try {
        const rel = JSON.parse(project.relatedProjectIdsJson) as string[];
        for (const r of rel) {
          if (r && !projectIds.includes(r)) projectIds.push(r);
        }
      } catch {
        // ignore invalid json
      }
    }

    const docs = await this.docRepo.find({
      where:
        selectedDocumentIds && selectedDocumentIds.length > 0
          ? { id: In(selectedDocumentIds) }
          : { projectId: In(projectIds) },
    });

    if (docs.length === 0) {
      return {
        answer: 'Esta carpeta aún no tiene documentos cargados para consultar. Sube tus bases, EETT, planos o cotizaciones primero.',
        citations: [],
        mode: this.openai.isConfigured() ? 'OPENAI_RAG' : 'LOCAL_HYBRID_RAG',
      };
    }

    const docMap = new Map(docs.map((d) => [d.id, d]));
    const chunks = await this.chunkRepo.find({
      where: { documentId: In(docs.map((d) => d.id)) },
    });

    const qEmb = await this.openai.createEmbedding(question);
    const qTokens = new Set(tokenize(question));

    const scored = chunks.map((chunk) => {
      const doc = docMap.get(chunk.documentId)!;
      let semanticScore = 0;
      if (qEmb && chunk.embeddingJson) {
        try {
          const cEmb = JSON.parse(chunk.embeddingJson) as number[];
          semanticScore = cosineSimilarity(qEmb, cEmb);
        } catch {
          semanticScore = 0;
        }
      }

      const cTokens = tokenize(`${doc.name} ${chunk.sectionRef} ${chunk.content}`);
      let hits = 0;
      for (const t of qTokens) {
        if (cTokens.includes(t)) hits++;
      }
      const keywordScore = qTokens.size > 0 ? hits / qTokens.size : 0;

      const finalScore = qEmb && chunk.embeddingJson
        ? semanticScore * 0.72 + keywordScore * 0.28
        : keywordScore;

      return { chunk, doc, score: finalScore };
    });

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, 5).filter((item) => item.score > 0.05 || scored[0]?.score === 0);
    const selectedTop = top.length > 0 ? top : scored.slice(0, 3);

    const citations: RagCitation[] = selectedTop.map(({ chunk, doc, score }) => ({
      documentId: doc.id,
      documentName: fixMojibake(doc.name),
      docType: doc.docType,
      sectionRef: fixMojibake(chunk.sectionRef),
      excerpt: fixMojibake(chunk.content.slice(0, 220).replace(/\n+/g, ' ')),
      score: Number(score.toFixed(3)),
    }));

    // Try OpenAI grounded synthesis
    if (this.openai.isConfigured()) {
      const contextBlock = selectedTop
        .map(
          ({ chunk, doc }, i) =>
            `[Fuente ${i + 1}: ${doc.name} (${doc.docType}) — ${chunk.sectionRef}]\n${chunk.content}`,
        )
        .join('\n\n---\n\n');

      const systemPrompt =
        'Eres un asistente experto en licitaciones y construcción en Chile. ' +
        'Responde en español claro y directo para un Jefe de Estudio de Propuestas (sin jerga de IA ni programación). ' +
        'Basa tu respuesta ÚNICAMENTE en las fuentes entregadas y cita el nombre del documento y sección cuando afirmes montos, plazos o exigencias. ' +
        'Si la información no aparece en los documentos, dilo explícitamente.';

      const userPrompt = `PREGUNTA DEL USUARIO:\n${question}\n\nFRAGMENTOS RECUPERADOS DEL EXPEDIENTE:\n${contextBlock}`;
      const aiText = await this.openai.chatText(systemPrompt, userPrompt);
      if (aiText) {
        return { answer: aiText, citations, mode: 'OPENAI_RAG' };
      }
    }

    // Local transparent grounded synthesis when OPENAI_API_KEY is not yet configured
    const summaryLines = selectedTop.slice(0, 3).map(
      ({ doc, chunk }) =>
        `• **${doc.name}** (${chunk.sectionRef}): ${chunk.content.replace(/\n+/g, ' ').slice(0, 260)}...`,
    );

    const localAnswer =
      `Encontré ${selectedTop.length} respaldo(s) en los documentos de esta licitación relacionados con tu consulta:\n\n` +
      summaryLines.join('\n\n') +
      `\n\n_(Nota: configura OPENAI_API_KEY en el archivo .env para activar respuestas redactadas con GPT-4o y búsqueda semántica con embeddings)._`;

    return {
      answer: localAnswer,
      citations,
      mode: 'LOCAL_HYBRID_RAG',
    };
  }
}

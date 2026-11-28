import { Injectable, Logger } from '@nestjs/common';
import { DocumentEntity } from '../entities/document.entity';
import { OpenAiService } from './openai.service';
import { ChileIndicators } from '../integrations/mindicador.service';
import { AgentDispatcher, SubagentTask } from './subagents/agent-dispatcher';
import {
  SUBAGENT_BASES_PROMPT,
  SUBAGENT_EETT_CROSS_PROMPT,
  SUBAGENT_CHALLENGER_QUOTES_PROMPT,
  LICIT_MARKERS,
} from './templates/prompt-templates';

export interface AuditFinding {
  id: string;
  severity: 'CRITICA' | 'ALTA' | 'MEDIA';
  title: string;
  description: string;
  financialRisk: string;
  sourceDoc: string;
  sourceSection: string;
  sourceExcerpt: string;
}

export interface ClarificationQuestion {
  number: number;
  reference: string;
  question: string;
  purpose: string;
  addedByHuman?: boolean;
}

export interface AuditOutput {
  engine: 'OPENAI_AGENT' | 'LOCAL_DYNAMIC_AGENT' | 'OPENAI_SUBAGENT_FLEET';
  contractType: string;
  requiresBankGuarantee: boolean;
  adminClauses: Array<{ title: string; value: string; source: string; risk: string }>;
  findings: AuditFinding[];
  questions: ClarificationQuestion[];
}

export interface HomologatedQuote {
  documentId: string;
  provider: string;
  rut: string;
  originalCurrency: 'CLP' | 'UF';
  includedIva: boolean;
  nominalNetClp: number;
  exclusionsCostClp: number;
  missingItemsCostClp: number;
  missingItems: string[];
  realAdjustedClp: number;
  validityDays: number;
  contractStatus: 'CUMPLE_BASES' | 'RIESGO_CONTRACTUAL';
  exclusionsSummary: string[];
  challengerNotes: string[];
}

export interface ComparisonOutput {
  engine: 'OPENAI_AGENT' | 'LOCAL_DYNAMIC_AGENT' | 'OPENAI_SUBAGENT_FLEET';
  ufApplied: number;
  ufDate: string;
  quotes: HomologatedQuote[];
  recommendedProvider: string;
  challengerAlerts: Array<{ severity: 'ALTA' | 'MEDIA' | 'INFO'; provider: string; message: string }>;
}

export interface ItemizadoPartida {
  id: string;
  description: string;
  unit: string;
  quantity: number;
}

export interface RfqPackageOutput {
  subject: string;
  emailBody: string;
  selectedPartidas: ItemizadoPartida[];
  mandatoryChecklist: string[];
  generatedAt: string;
}

export interface ProposalOutput {
  selectedProvider: string;
  directCostClp: number;
  ggPct: number;
  ggClp: number;
  utilityPct: number;
  utilityClp: number;
  subtotalNetClp: number;
  subtotalNetUf: number;
  ivaClp: number;
  totalGrossClp: number;
  ufApplied: number;
  iconstruyeOrder: {
    providerName: string;
    providerRut: string;
    costCenter: string;
    netAmountClp: number;
    retentionPct: number;
    guaranteePct: number;
    endpointRef: string;
  };
}

export interface KnowledgeBaseFaq {
  id: string;
  question: string;
  answer: string;
  sourceDoc: string;
  category: string;
}

export interface KnowledgeBaseOpenQuestion {
  id: string;
  question: string;
  reason: string;
  sourceDoc: string;
  priority: 'ALTA' | 'MEDIA' | 'BAJA';
  promotedToBases?: boolean;
}

export interface KnowledgeBaseRisk {
  id: string;
  severity: 'CRITICA' | 'ALTA' | 'MEDIA';
  title: string;
  detail: string;
  sourceDoc: string;
  status: 'PENDIENTE' | 'REVISADO' | 'DESCARTADO';
}

export interface KnowledgeBaseSummary {
  version: number;
  generatedAt: string;
  engine: 'OPENAI_AGENT' | 'LOCAL_DYNAMIC_AGENT';
  documentCountAnalyzed: number;
  analyzedDocumentIds: string[];
  executiveSummary: string;
  inferredMetadata: {
    clientName?: string;
    location?: string;
    specialty?: string;
    contractType?: string;
    estimatedBudget?: string;
    scopeHighlights: string[];
  };
  documentCoverage: {
    byType: Record<string, number>;
    folders: string[];
    missingRecommendations: string[];
  };
  keyRisks: KnowledgeBaseRisk[];
  answeredQuestions: KnowledgeBaseFaq[];
  openQuestions: KnowledgeBaseOpenQuestion[];
  suggestedPrompts: string[];
}

function parseChileanNumber(raw: string): number {
  let cleaned = raw.replace(/\$|UF|CLP/gi, '').trim();
  if (cleaned.includes(',') && cleaned.includes('.')) {
    cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (cleaned.includes(',')) {
    cleaned = cleaned.replace(',', '.');
  } else if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.slice(1).every((p) => p.length === 3)) {
      cleaned = parts.join('');
    }
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

interface BasesSubagentOutput {
  contractType?: 'SUMA_ALZADA' | 'PRECIOS_UNITARIOS';
  requiresBankGuarantee?: boolean;
  adminClauses?: Array<{ title: string; value: string; source: string; risk: string }>;
  deadlines?: Array<{ label: string; dateIso: string; daysRemaining: number }>;
}

interface EettCrossSubagentOutput {
  findings?: AuditFinding[];
  questions?: ClarificationQuestion[];
}

interface ChallengerSubagentOutput {
  exclusionsDetected?: Array<{
    description: string;
    estimatedCostClp: number;
    severity: 'ALTA' | 'MEDIA' | 'INFO';
    matchedCategory: 'IZAJE' | 'ELECTRICA' | 'MONTAJE' | 'DAMPERS' | 'TAB_SEC' | 'OTRO';
  }>;
  contractualRisks?: Array<{
    severity: 'ALTA' | 'MEDIA' | 'INFO';
    message: string;
  }>;
  rejectsBankGuarantee?: boolean;
  requiresAbusiveAdvance?: boolean;
  validityDays?: number;
}

@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    private readonly openai: OpenAiService,
    private readonly dispatcher: AgentDispatcher,
  ) {}

  /**
   * AGENTE 1 (Track 01): Auditoría de Bases, EETT e Itemizado Oficial
   * Inspirado en Crush: usa subagentes especializados (Bases Auditor + EETT Cross-Check)
   * ejecutados concurrentemente con Loop Detection y Request Guard.
   */
  async runAuditAgent(docs: DocumentEntity[]): Promise<AuditOutput> {
    let basesDocs = docs.filter((d) => d.docType === 'BASES');
    let eettDocs = docs.filter((d) => d.docType === 'EETT');
    const itemDocs = docs.filter((d) => d.docType === 'ITEMIZADO');

    // Fallback agnóstico al formato: si los documentos aún no están tipificados, analizar antecedentes disponibles
    if (basesDocs.length === 0 && eettDocs.length === 0 && docs.length > 0) {
      const textDocs = docs.filter(
        (d) =>
          d.docType !== 'COTIZACION' &&
          (d.extractedText || '').trim().length > 120 &&
          !(d.extractedText || '').startsWith('[Plano / Imagen'),
      );
      basesDocs = textDocs.filter((d) => /base|bae|bag|resoluc|decreto|anexo/i.test(d.name));
      eettDocs = textDocs.filter((d) => !basesDocs.includes(d)).slice(0, 8);
      if (basesDocs.length === 0 && textDocs.length > 0) {
        basesDocs = textDocs.slice(0, 4);
      }
    }

    const basesText = basesDocs.map((d) => `[${d.name}]\n${d.extractedText}`).join('\n\n');
    const eettText = eettDocs.map((d) => `[${d.name}]\n${d.extractedText}`).join('\n\n');
    const itemText = itemDocs.map((d) => `[${d.name}]\n${d.extractedText}`).join('\n\n');

    let aiBasesRes: BasesSubagentOutput | null = null;
    let aiEettRes: EettCrossSubagentOutput | null = null;

    if (this.openai.isConfigured() && (basesText || eettText)) {
      const tasks: SubagentTask[] = [];

      if (basesText) {
        tasks.push({
          id: 'subagent-bases',
          name: 'Bases Legal & Admin Auditor',
          role: 'BASES_AUDITOR',
          execute: async () => {
            const userPrompt = `DOCUMENTOS DE BASES ADMINISTRATIVAS:\n${basesText.slice(0, 16000)}`;
            return await this.openai.chatJson<BasesSubagentOutput>(
              SUBAGENT_BASES_PROMPT,
              userPrompt,
            );
          },
        });
      }

      if (eettText || itemText) {
        tasks.push({
          id: 'subagent-eett-cross',
          name: 'EETT vs Itemizado Technical Auditor',
          role: 'EETT_CROSS_CHECK',
          execute: async () => {
            const userPrompt = `ESPECIFICACIONES TÉCNICAS (EETT):\n${eettText.slice(0, 16000)}\n\nITEMIZADO OFICIAL:\n${itemText.slice(0, 12000)}`;
            return await this.openai.chatJson<EettCrossSubagentOutput>(
              SUBAGENT_EETT_CROSS_PROMPT,
              userPrompt,
            );
          },
        });
      }

      try {
        const reports = await this.dispatcher.dispatchParallel(tasks, 2);
        for (const rep of reports) {
          if (rep.role === 'BASES_AUDITOR' && rep.data) {
            aiBasesRes = rep.data as BasesSubagentOutput;
          } else if (rep.role === 'EETT_CROSS_CHECK' && rep.data) {
            aiEettRes = rep.data as EettCrossSubagentOutput;
          }
        }
      } catch (err: any) {
        this.logger.warn(`Error en despacho de subagentes: ${err?.message}`);
      }
    }

    // Dynamic deterministic parser over the real uploaded documents (siempre activo como safety net)
    const localFindings: AuditFinding[] = [];
    const localQuestions: ClarificationQuestion[] = [];
    const localAdminClauses: AuditOutput['adminClauses'] = [];

    // Parse itemizado IDs
    const itemIds = new Set<string>();
    const idMatches = itemText.matchAll(/"id_partida"\s*:\s*"(\d+\.\d+)"|^(\d+\.\d+),/gm);
    for (const m of idMatches) {
      const code = m[1] || m[2];
      if (code) itemIds.add(code);
    }

    // Parse EETT partidas
    const eettMatches = eettText.matchAll(/###\s+PARTIDA\s+(\d+\.\d+):\s*(.+)/gi);
    let idx = 1;
    for (const m of eettMatches) {
      const code = m[1].trim();
      const title = m[2].trim();
      if (itemIds.size > 0 && !itemIds.has(code)) {
        const blockRegex = new RegExp(
          `###\\s+PARTIDA\\s+${code.replace('.', '\\.')}:[\\s\\S]*?(?=\\n###\\s+PARTIDA|$)`,
          'i',
        );
        const block = eettText.match(blockRegex)?.[0] ?? title;
        localFindings.push({
          id: `INC-${String(idx).padStart(2, '0')}`,
          severity: 'CRITICA',
          title: `Partida ${code} — ${title}`,
          description: `Exigida en las Especificaciones Técnicas pero omitida en el Itemizado Oficial.`,
          financialRisk:
            'En contrato a Suma Alzada, si no se aclara antes del cierre, la constructora deberá ejecutarla a su propio costo.',
          sourceDoc: eettDocs[0]?.name ?? 'Especificaciones Técnicas',
          sourceSection: `Partida ${code}`,
          sourceExcerpt: block.replace(/\s+/g, ' ').slice(0, 220),
        });
        localQuestions.push({
          number: idx,
          reference: `EETT Partida ${code} vs. Itemizado Oficial`,
          question: `Se solicita al Mandante confirmar si la Partida ${code} (${title}), descrita en las EETT, debe agregarse como nueva línea en el Itemizado Oficial o si queda fuera del alcance.`,
          purpose: 'Proteger el margen y evitar sobrecosto en Suma Alzada.',
        });
        idx++;
      }
    }

    // Parse administrative guarantees & penalties
    const seriedadMatch = basesText.match(
      /UF\s*([\d.]+)[\s\S]*?vigencia mínima de\s*\*\*(\d+\s*días[^*]*)\*\*/i,
    );
    if (seriedadMatch) {
      localAdminClauses.push({
        title: 'Boleta de Seriedad de la Oferta',
        value: `UF ${seriedadMatch[1]} (${seriedadMatch[2]})`,
        source: basesDocs[0]?.name ?? 'Bases Administrativas',
        risk: 'Error en glosa o monto descalifica la oferta de inmediato.',
      });
    }
    const fielMatch = basesText.match(/(\d+%)\s*del monto total del contrato/i);
    const requiresBankGuaranteeLocal = Boolean(fielMatch || /Boleta Bancaria/i.test(basesText));
    if (fielMatch) {
      localAdminClauses.push({
        title: 'Boleta de Fiel Cumplimiento',
        value: `${fielMatch[1]} del contrato`,
        source: basesDocs[0]?.name ?? 'Bases Administrativas',
        risk: 'Exigir respaldo equivalente a subcontratistas críticos.',
      });
    }
    const multaMatch = basesText.match(/multa de\s*\*\*UF\s*(\d+)\s*por día/i);
    if (multaMatch) {
      localAdminClauses.push({
        title: 'Multa por atraso',
        value: `UF ${multaMatch[1]} / día corrido`,
        source: basesDocs[0]?.name ?? 'Bases Administrativas',
        risk: 'Controlar plazos de entrega de equipos importados.',
      });
    }

    // Merge resultados de subagentes con safety net local
    const finalFindings: AuditFinding[] = [...(aiEettRes?.findings ?? [])];
    const finalQuestions: ClarificationQuestion[] = [...(aiEettRes?.questions ?? [])];
    const finalAdminClauses: AuditOutput['adminClauses'] = [
      ...(aiBasesRes?.adminClauses ?? []),
    ];

    // Asegurar que ninguna partida detectada por el parser determinista falte
    for (const lf of localFindings) {
      if (!finalFindings.some((f) => f.title.includes(lf.id) || f.sourceSection === lf.sourceSection)) {
        finalFindings.push(lf);
      }
    }
    for (const lq of localQuestions) {
      if (!finalQuestions.some((q) => q.reference === lq.reference)) {
        finalQuestions.push({
          ...lq,
          number: finalQuestions.length + 1,
        });
      }
    }
    for (const lac of localAdminClauses) {
      if (!finalAdminClauses.some((ac) => ac.title === lac.title)) {
        finalAdminClauses.push(lac);
      }
    }

    const isSubagentEngine = Boolean(aiBasesRes || aiEettRes);
    const contractType =
      aiBasesRes?.contractType ??
      (/Suma Alzada/i.test(basesText) ? 'SUMA_ALZADA' : 'PRECIOS_UNITARIOS');
    const requiresBankGuarantee =
      aiBasesRes?.requiresBankGuarantee ?? requiresBankGuaranteeLocal;

    return {
      engine: isSubagentEngine ? 'OPENAI_SUBAGENT_FLEET' : 'LOCAL_DYNAMIC_AGENT',
      contractType,
      requiresBankGuarantee,
      adminClauses: finalAdminClauses,
      findings: finalFindings,
      questions: finalQuestions,
    };
  }

  /**
   * AGENTES 2 + 3 (Track 03 + Challenger): Homologación Determinista + Subagente Challenger
   * Las cotizaciones se auditan en paralelo buscando exclusiones ocultas y riesgos de contrato,
   * combinando el razonamiento del LLM con cálculos matemáticos deterministas en CLP/UF.
   */
  async runComparisonAndChallengerAgents(
    docs: DocumentEntity[],
    audit: AuditOutput | null,
    indicators: ChileIndicators,
  ): Promise<ComparisonOutput> {
    const quoteDocs = docs.filter((d) => d.docType === 'COTIZACION');
    const itemDocs = docs.filter((d) => d.docType === 'ITEMIZADO');
    const itemText = itemDocs.map((d) => d.extractedText).join('\n');

    // Official items list
    const officialItems: string[] = [];
    for (const m of itemText.matchAll(/"id_partida"\s*:\s*"(\d+\.\d+)"|^(\d+\.\d+),/gm)) {
      const code = m[1] || m[2];
      if (code && !officialItems.includes(code)) officialItems.push(code);
    }

    const ufVal = indicators.uf;
    const quotes: HomologatedQuote[] = [];
    const challengerAlerts: ComparisonOutput['challengerAlerts'] = [];
    const requiresBankGuarantee = audit?.requiresBankGuarantee ?? true;

    // Despacho de subagentes Challenger si OpenAI está activo
    const challengerMap = new Map<string, ChallengerSubagentOutput>();
    if (this.openai.isConfigured() && quoteDocs.length > 0) {
      const challengerTasks: SubagentTask[] = quoteDocs.map((qDoc) => ({
        id: `challenger-${qDoc.id}`,
        name: `Challenger: ${qDoc.name}`,
        role: 'CHALLENGER_QUOTES',
        execute: async () => {
          const userPrompt = `COTIZACIÓN (${qDoc.name}):\n${(qDoc.extractedText || '').slice(0, 10000)}`;
          return await this.openai.chatJson<ChallengerSubagentOutput>(
            SUBAGENT_CHALLENGER_QUOTES_PROMPT,
            userPrompt,
          );
        },
      }));

      try {
        const reports = await this.dispatcher.dispatchParallel(challengerTasks, 3);
        for (const rep of reports) {
          if (rep.data) {
            const docId = rep.taskId.replace('challenger-', '');
            challengerMap.set(docId, rep.data as ChallengerSubagentOutput);
          }
        }
      } catch (err: any) {
        this.logger.warn(`Error en subagentes Challenger: ${err?.message}`);
      }
    }

    for (const qDoc of quoteDocs) {
      const text = qDoc.extractedText || '';
      const lower = text.toLowerCase();
      const aiChallenger = challengerMap.get(qDoc.id);

      let provider = qDoc.name;
      const provMatch = text.match(/(?:\*\*PROVEEDOR:\*\*|PROVEEDOR:)\s*([^\n(]+)/i);
      const rutHeaderMatch = text.match(/^([A-ZÁÉÍÓÚÑa-záéíóúñ0-9.,\s]+?)\s*\((?:RUT|rut)/im);
      if (provMatch && provMatch[1]?.trim()) {
        provider = provMatch[1].replace(/\*\*/g, '').trim();
      } else if (rutHeaderMatch && rutHeaderMatch[1]?.trim()) {
        provider = rutHeaderMatch[1].trim();
      } else {
        const emailMatch = text.match(/([a-zA-Z0-9._%+-]+)@([a-z0-9_-]+)\./i);
        if (emailMatch) {
          provider = `${emailMatch[2].charAt(0).toUpperCase()}${emailMatch[2].slice(1)} SpA`;
        }
      }

      const rutMatch = text.match(/(?:\*\*RUT:\*\*|RUT[:\s*]+)([\d.\-kK]+)/i);
      const rut = rutMatch ? rutMatch[1].trim() : 'Sin RUT';

      const isUf =
        /\*\*Moneda:\*\*.*UF|\(UF\)|SUBTOTAL NETO OFERTA:\*\*\s*\*\*UF|MONTO TOTAL NETO:[^\n]*UF|- Moneda:\s*Unidades de Fomento/i.test(
          text,
        );
      const originalCurrency: 'CLP' | 'UF' = isUf ? 'UF' : 'CLP';
      const includedIva = /IVA INCLUIDO|MONTO TOTAL BRUTO/i.test(text);

      // Parse quoted rows
      const quotedIds = new Set<string>();
      let sumItems = 0;
      for (const line of text.split('\n')) {
        const row = line.match(
          /^\|\s*(\d+\.\d+)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)(?:\|\s*([^|]+))?\|/,
        );
        if (row) {
          quotedIds.add(row[1].trim());
          const totalRaw = row[6] ?? row[5];
          sumItems += parseChileanNumber(totalRaw);
        }
      }

      let nominalAmount = sumItems;
      if (nominalAmount === 0) {
        const netMatch = text.match(
          /(?:MONTO TOTAL NETO|Monto Neto Total|TOTAL NETO|TOTAL PRESUPUESTO|VALOR PROPUESTA|VALOR TOTAL NETO|VALOR OFERTA|VALOR NETO)[\s:$UF]*([0-9.,]+)/i,
        );
        if (netMatch) {
          nominalAmount = parseChileanNumber(netMatch[1]);
        }
      }
      if (includedIva) {
        const brutoMatch = text.match(/MONTO TOTAL BRUTO[^$]*\$\s*([\d.]+)/i);
        if (brutoMatch) nominalAmount = parseChileanNumber(brutoMatch[1]);
      }

      let nominalNetClp = includedIva ? nominalAmount / 1.19 : nominalAmount;
      if (originalCurrency === 'UF') nominalNetClp *= ufVal;
      nominalNetClp = Math.round(nominalNetClp);

      // Missing items vs Itemizado Oficial
      const missingItems = officialItems.filter((id) => !quotedIds.has(id));
      let missingItemsCostClp = missingItems.length > 0 ? missingItems.length * 8500000 : 0;

      // Exclusions detection (fusión de reglas deterministas con el subagente Challenger)
      const exclusionsSummary: string[] = [];
      let exclusionsCostClp = 0;
      let hasCommExclusion = false;
      let rejectsBankGuarantee = false;

      // Izaje y grúa
      const hasIzaje =
        ((lower.includes('izaje') || lower.includes('grúa') || lower.includes('grua')) &&
          (lower.includes('por cuenta') ||
            lower.includes('constructora') ||
            lower.includes('no incluye') ||
            lower.includes('excluido'))) ||
        aiChallenger?.exclusionsDetected?.some((e) => e.matchedCategory === 'IZAJE');

      if (hasIzaje) {
        exclusionsSummary.push('No incluye grúa ni izaje a cubierta (+$6.500.000)');
        exclusionsCostClp += 6500000;
      }

      // Acometida eléctrica
      const hasElectrica =
        ((lower.includes('alimentación eléctrica') ||
          lower.includes('líneas de fuerza') ||
          lower.includes('acometida')) &&
          (lower.includes('por cuenta') ||
            lower.includes('no incluye') ||
            lower.includes('excluido'))) ||
        aiChallenger?.exclusionsDetected?.some((e) => e.matchedCategory === 'ELECTRICA');

      if (hasElectrica) {
        exclusionsSummary.push('No incluye acometida eléctrica ni tableros (+$4.800.000)');
        exclusionsCostClp += 4800000;
      }

      // Montaje y mano de obra
      const hasMontaje =
        lower.includes('no incluye montaje') ||
        lower.includes('no incluye mano de obra') ||
        lower.includes('solo suministro') ||
        aiChallenger?.exclusionsDetected?.some((e) => e.matchedCategory === 'MONTAJE');

      if (hasMontaje) {
        exclusionsSummary.push('No incluye montaje ni mano de obra de instalación (+$14.500.000)');
        exclusionsCostClp += 14500000;
      }

      // Compuertas cortafuego / dampers
      const hasDampers =
        ((lower.includes('damper') ||
          lower.includes('compuertas cortafuego') ||
          lower.includes('sellos intumescentes')) &&
          (lower.includes('no incluye') ||
            lower.includes('excluido') ||
            lower.includes('especialista contra incendio'))) ||
        aiChallenger?.exclusionsDetected?.some((e) => e.matchedCategory === 'DAMPERS');

      if (hasDampers) {
        exclusionsSummary.push(
          'No incluye compuertas cortafuego (dampers) en pasadas de losa (+$8.200.000)',
        );
        exclusionsCostClp += 8200000;
      }

      // Puesta en marcha / SEC
      const hasTabSec =
        lower.includes('no incluye protocolos tab') ||
        lower.includes('no incluye certificación sec') ||
        lower.includes('no incluye puesta en marcha') ||
        lower.includes('no incluye pruebas de presión') ||
        aiChallenger?.exclusionsDetected?.some((e) => e.matchedCategory === 'TAB_SEC');

      if (hasTabSec) {
        exclusionsSummary.push(
          'No incluye puesta en marcha TAB ni certificación SEC (+$8.500.000)',
        );
        exclusionsCostClp += 8500000;
        hasCommExclusion = true;
      }

      // Boletas y retenciones
      if (
        lower.includes('no incluye boletas') ||
        lower.includes('no se emiten boletas') ||
        lower.includes('sin boleta de garantía') ||
        lower.includes('no se aceptan retenciones') ||
        aiChallenger?.rejectsBankGuarantee
      ) {
        exclusionsSummary.push('Rechaza boletas bancarias de garantía y retenciones');
        rejectsBankGuarantee = true;
      }

      const valMatch = text.match(/Validez de la oferta:\*?\*?\s*(\d+)\s*días/i);
      const validityDays = valMatch
        ? Number(valMatch[1])
        : aiChallenger?.validityDays ?? 30;

      // CHALLENGER CROSS-CHECK AGENT
      const challengerNotes: string[] = [];
      let contractStatus: 'CUMPLE_BASES' | 'RIESGO_CONTRACTUAL' = 'CUMPLE_BASES';

      const hasAbusiveAdvance =
        lower.includes('50% anticipo') ||
        lower.includes('anticipo en efectivo') ||
        lower.includes('transferencia inmediata') ||
        aiChallenger?.requiresAbusiveAdvance;

      if (hasAbusiveAdvance) {
        const msg =
          'Exige anticipo del 50% contado sin boleta de garantía, representando un riesgo financiero severo para la constructora.';
        challengerNotes.push(msg);
        challengerAlerts.push({ severity: 'ALTA', provider, message: msg });
        contractStatus = 'RIESGO_CONTRACTUAL';
      }

      if (hasMontaje) {
        const msg =
          'Esta cotización es solo venta de materiales puesto en obra; no incluye montaje de equipos ni ductos.';
        challengerNotes.push(msg);
        challengerAlerts.push({ severity: 'ALTA', provider, message: msg });
        contractStatus = 'RIESGO_CONTRACTUAL';
      }

      // Anti double-counting (missing 4.06 + commissioning exclusion)
      if (missingItems.includes('4.06') && hasCommExclusion && missingItemsCostClp > 0) {
        const adj = missingItemsCostClp;
        missingItemsCostClp = 0;
        const msg = `Se evitó duplicar el costo de la Partida 4.06 (Puesta en marcha/SEC): ya estaba contabilizada como exclusión (-$${adj.toLocaleString('es-CL')}).`;
        challengerNotes.push(msg);
        challengerAlerts.push({ severity: 'INFO', provider, message: msg });
      }

      if (requiresBankGuarantee && rejectsBankGuarantee) {
        contractStatus = 'RIESGO_CONTRACTUAL';
        const msg = `Rechaza entregar boleta bancaria y retenciones, incumpliendo lo exigido en las Bases Administrativas.`;
        challengerNotes.push(msg);
        challengerAlerts.push({ severity: 'ALTA', provider, message: msg });
      }

      if (validityDays < 30) {
        const msg = `Su oferta vence en solo ${validityDays} días: si el mandante demora la adjudicación, podría reajustar el precio.`;
        challengerNotes.push(msg);
        challengerAlerts.push({ severity: 'MEDIA', provider, message: msg });
      }

      // Incorporar alertas del subagente Challenger que aporten nuevo valor
      if (aiChallenger?.contractualRisks) {
        for (const r of aiChallenger.contractualRisks) {
          if (!challengerNotes.some((n) => n.includes(r.message.slice(0, 30)))) {
            challengerNotes.push(r.message);
            challengerAlerts.push({ severity: r.severity, provider, message: r.message });
            if (r.severity === 'ALTA') {
              contractStatus = 'RIESGO_CONTRACTUAL';
            }
          }
        }
      }

      const realAdjustedClp = Math.round(nominalNetClp + exclusionsCostClp + missingItemsCostClp);

      quotes.push({
        documentId: qDoc.id,
        provider,
        rut,
        originalCurrency,
        includedIva,
        nominalNetClp,
        exclusionsCostClp,
        missingItemsCostClp,
        missingItems,
        realAdjustedClp,
        validityDays,
        contractStatus,
        exclusionsSummary,
        challengerNotes,
      });
    }

    quotes.sort((a, b) => a.realAdjustedClp - b.realAdjustedClp);
    const compliant = quotes.filter((q) => q.contractStatus === 'CUMPLE_BASES');
    const recommended = compliant[0] ?? quotes[0];

    const engineType =
      challengerMap.size > 0
        ? 'OPENAI_SUBAGENT_FLEET'
        : this.openai.isConfigured()
          ? 'OPENAI_AGENT'
          : 'LOCAL_DYNAMIC_AGENT';

    return {
      engine: engineType,
      ufApplied: ufVal,
      ufDate: indicators.ufDate,
      quotes,
      recommendedProvider: recommended?.provider ?? 'Sin cotizaciones',
      challengerAlerts,
    };
  }

  /**
   * Extrae las partidas del Itemizado Oficial (JSON o CSV) para selección de paquetes RFQ
   */
  extractItemizadoPartidas(docs: DocumentEntity[]): ItemizadoPartida[] {
    const itemDocs = docs.filter((d) => d.docType === 'ITEMIZADO');
    const partidas: ItemizadoPartida[] = [];

    for (const d of itemDocs) {
      const text = (d.extractedText || '').trim();
      if (!text) continue;
      // Intentar JSON oficial
      try {
        const parsed = JSON.parse(text) as {
          partidas?: Array<{
            id_partida?: string;
            descripcion?: string;
            unidad?: string;
            cantidad?: number;
          }>;
        };
        if (Array.isArray(parsed.partidas)) {
          for (const p of parsed.partidas) {
            if (p.id_partida) {
              partidas.push({
                id: String(p.id_partida),
                description: p.descripcion || '',
                unit: p.unidad || 'GL',
                quantity: Number(p.cantidad ?? 1),
              });
            }
          }
          continue;
        }
      } catch {
        // continuar con CSV / texto
      }

      // Intentar CSV (con ; o ,) o tablas Markdown (|)
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (
          !line ||
          line.startsWith('Item;') ||
          line.startsWith('ITEM,') ||
          line.startsWith('| Item')
        )
          continue;
        const parts = line.includes(';')
          ? line.split(';')
          : line.includes(',')
            ? line.split(',')
            : line.includes('|')
              ? line.split('|').map((s) => s.trim()).filter(Boolean)
              : [];
        if (parts.length >= 4) {
          const id = parts[0].trim();
          if (/^\d+(\.\d+)+$/.test(id)) {
            partidas.push({
              id,
              description: parts[1].trim(),
              unit: parts[2].trim() || 'GL',
              quantity: parseChileanNumber(parts[3]) || 1,
            });
          }
        }
      }
    }

    return partidas;
  }

  /**
   * PUENTE TRACK 1 -> TRACK 3: Genera Solicitud Formal de Cotización (RFQ)
   * combinando las partidas seleccionadas del Itemizado + alcance exacto de EETT + exigencias de Bases.
   */
  async generateRfqPackage(
    projectName: string,
    specialty: string,
    docs: DocumentEntity[],
    selectedPartidaIds: string[],
    dueDateLabel?: string,
    customNotes?: string,
  ): Promise<RfqPackageOutput> {
    const allPartidas = this.extractItemizadoPartidas(docs);
    const chosen =
      selectedPartidaIds.length > 0
        ? allPartidas.filter((p) => selectedPartidaIds.includes(p.id))
        : allPartidas;

    const eettText = docs
      .filter((d) => d.docType === 'EETT')
      .map((d) => d.extractedText)
      .join('\n\n');

    // Extraer extractos técnicos de cada partida desde EETT
    const scopeDetails = chosen.map((p) => {
      const rx = new RegExp(
        `###\\s+PARTIDA\\s+${p.id.replace('.', '\\.')}:[\\s\\S]*?(?=\\n###\\s+PARTIDA|$)`,
        'i',
      );
      const match = eettText.match(rx)?.[0]?.trim();
      return {
        partida: p,
        eettExcerpt: match ? match.replace(/\s+/g, ' ').slice(0, 320) : p.description,
      };
    });

    const mandatoryChecklist = [
      'Indicar moneda (CLP o UF) y desglose explícito de Valores Netos vs. IVA (19%).',
      'Validez mínima de oferta de 30 días corridos (idealmente 45 días para cubrir etapa BAFO).',
      'Confirmar explícitamente si incluye descarga e izaje vertical de equipos a cubierta.',
      'Confirmar si incluye acometida eléctrica/tableros, obras civiles menores y pruebas TAB + certificación SEC.',
      'Confirmar aceptación de retenciones (5%) y entrega de Boleta de Fiel Cumplimiento (10% del contrato).',
    ];

    const subject = `Solicitud de Cotización Formal (RFQ) — ${specialty} | Proyecto ${projectName}`;

    if (this.openai.isConfigured() && scopeDetails.length > 0) {
      const aiBody = await this.openai.chatText(
        'Eres un Jefe de Estudio de Propuestas en una constructora chilena. Redacta un correo formal, claro y ejecutivo de Solicitud de Cotización (RFQ) para subcontratistas, incluyendo las partidas exactas, su alcance técnico y los requisitos obligatorios para evitar exclusiones ocultas.',
        `PROYECTO: ${projectName}\nESPECIALIDAD: ${specialty}\nPLAZO ENTREGA COTIZACIÓN: ${dueDateLabel || 'A la brevedad (máx. 5 días hábiles)'}\nPARTIDAS:\n${JSON.stringify(scopeDetails, null, 2)}\nREQUISITOS OBLIGATORIOS:\n${mandatoryChecklist.join('\n')}\nNOTAS ADICIONALES: ${customNotes || 'Ninguna'}`,
      );
      if (aiBody) {
        return {
          subject,
          emailBody: aiBody,
          selectedPartidas: chosen,
          mandatoryChecklist,
          generatedAt: new Date().toISOString(),
        };
      }
    }

    const partidasLines = scopeDetails
      .map(
        ({ partida, eettExcerpt }) =>
          `- Partida ${partida.id} | ${partida.description} (${partida.quantity} ${partida.unit})\n  Alcance EETT: ${eettExcerpt}`,
      )
      .join('\n\n');

    const emailBody =
      `Estimados,\n\n` +
      `Junto con saludar, invitamos a su empresa a presentar cotización formal para la especialidad de ${specialty} del proyecto "${projectName}".\n\n` +
      `1. PARTIDAS Y ALCANCE TÉCNICO A COTIZAR:\n${partidasLines || '- Según antecedentes técnicos adjuntos.'}\n\n` +
      `2. REQUISITOS OBLIGATORIOS DE LA OFERTA (para homologación):\n` +
      mandatoryChecklist.map((c, i) => `   ${i + 1}. ${c}`).join('\n') +
      `\n\n` +
      (customNotes?.trim() ? `3. OBSERVACIONES ADICIONALES:\n   ${customNotes.trim()}\n\n` : '') +
      `Plazo de recepción de ofertas: ${dueDateLabel || 'dentro de los próximos 5 días hábiles'}.\n\n` +
      `Quedamos atentos a sus consultas.\nAtentamente,\nEquipo de Estudio de Propuestas`;

    return {
      subject,
      emailBody,
      selectedPartidas: chosen,
      mandatoryChecklist,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * AGENTE 4: Síntesis de Presupuesto Final + Orden preparada para iConstruye
   */
  buildFinalProposal(
    chosenQuote: HomologatedQuote,
    ggPct: number,
    utilityPct: number,
    ufVal: number,
  ): ProposalOutput {
    const directCostClp = chosenQuote.realAdjustedClp;
    const ggClp = Math.round(directCostClp * (ggPct / 100));
    const utilityClp = Math.round((directCostClp + ggClp) * (utilityPct / 100));
    const subtotalNetClp = directCostClp + ggClp + utilityClp;
    const ivaClp = Math.round(subtotalNetClp * 0.19);
    const totalGrossClp = subtotalNetClp + ivaClp;
    const subtotalNetUf = Number((subtotalNetClp / ufVal).toFixed(2));

    return {
      selectedProvider: chosenQuote.provider,
      directCostClp,
      ggPct,
      ggClp,
      utilityPct,
      utilityClp,
      subtotalNetClp,
      subtotalNetUf,
      ivaClp,
      totalGrossClp,
      ufApplied: ufVal,
      iconstruyeOrder: {
        providerName: chosenQuote.provider,
        providerRut: chosenQuote.rut,
        costCenter: 'CC-04-CLIMATIZACION',
        netAmountClp: chosenQuote.nominalNetClp,
        retentionPct: 5,
        guaranteePct: 10,
        endpointRef: 'POST /subcontratos/v1/solicitudes',
      },
    };
  }

  /**
   * AGENTE 5 (Vista General / Base de Conocimiento Viva):
   * Analiza TODO el expediente sin depender de un formato único, genera resumen ejecutivo,
   * mapa documental, riesgos clave, preguntas con respuesta (FAQ), preguntas abiertas para el mandante
   * y sugerencias contextuales para el Asistente de Estudio.
   */
  async generateKnowledgeBase(
    projectName: string,
    docs: DocumentEntity[],
    previousVersion = 0,
  ): Promise<KnowledgeBaseSummary> {
    const byType: Record<string, number> = {};
    const folderSet = new Set<string>();
    for (const d of docs) {
      byType[d.docType] = (byType[d.docType] || 0) + 1;
      if (d.sourceOrigin?.startsWith('Carpeta: ')) {
        folderSet.add(d.sourceOrigin.replace('Carpeta: ', '').split('/')[0]);
      }
    }
    const folders = Array.from(folderSet).sort((a, b) => a.localeCompare(b, 'es'));

    const missingRecommendations: string[] = [];
    if (!byType['BASES']) {
      missingRecommendations.push('No se identificaron Bases Administrativas (marca BAE/BAG o sube las bases).');
    }
    if (!byType['EETT']) {
      missingRecommendations.push('No se identificaron Especificaciones Técnicas (EETT).');
    }
    if (!byType['ITEMIZADO']) {
      missingRecommendations.push('No se identificó un Itemizado Oficial o Presupuesto base.');
    }
    if (!byType['COTIZACION']) {
      missingRecommendations.push('Aún no hay cotizaciones de subcontratistas cargadas para cuadro comparativo.');
    }

    // Prioritize rich text documents for LLM context (Bases -> EETT -> Itemizado -> Aclaraciones -> Otros -> Planos)
    const priorityOrder: Record<string, number> = {
      BASES: 1,
      ACLARACION: 2,
      EETT: 3,
      ITEMIZADO: 4,
      OTRO: 5,
      COTIZACION: 6,
      PLANO: 7,
    };

    const sortedDocs = [...docs].sort((a, b) => {
      const pa = priorityOrder[a.docType] ?? 9;
      const pb = priorityOrder[b.docType] ?? 9;
      if (pa !== pb) return pa - pb;
      return (b.extractedText?.length || 0) - (a.extractedText?.length || 0);
    });

    const catalogLines = sortedDocs
      .map((d) => `- [${d.docType}] ${d.name} (${d.sourceOrigin || 'Raíz'}, ${(d.extractedText || '').length} chars)`)
      .join('\n');

    // Build balanced excerpt bundle up to ~28k chars across diverse docs
    const excerpts: string[] = [];
    let budgetChars = 26000;
    for (const d of sortedDocs) {
      const txt = (d.extractedText || '').trim();
      if (txt.length < 40 || txt.startsWith('[Archivo binario') || txt.startsWith('[PDF cargado:')) {
        continue;
      }
      const sliceLen = Math.min(2600, budgetChars);
      if (sliceLen < 300) break;
      excerpts.push(`=== [${d.docType}] ${d.name} ===\n${txt.slice(0, sliceLen)}`);
      budgetChars -= sliceLen;
    }

    const version = previousVersion + 1;
    const generatedAt = new Date().toISOString();

    if (this.openai.isConfigured() && docs.length > 0) {
      const systemPrompt = `Eres un Jefe de Estudio de Propuestas senior especializado en licitaciones de construcción en Chile (públicas, SERVIU, MOP, municipales y privadas).
Analizas expedientes heterogéneos con múltiples formatos (bases, decretos, resoluciones, EETT, informes técnicos, presupuestos, planos, anexos).
Debes devolver EXCLUSIVAMENTE un objeto JSON válido en español con la siguiente estructura:
{
  "executiveSummary": "Resumen ejecutivo claro de 2 a 3 párrafos explicando qué se licita, quién es el mandante, alcance técnico, ubicación/financiamiento si aparece y aspectos críticos para ofertar.",
  "inferredMetadata": {
    "clientName": "Nombre del organismo o mandante detectado (o vacío si no aparece)",
    "location": "Comuna / Región / localidad detectada (o vacío)",
    "specialty": "Especialidad principal de la obra (ej: Vivienda Rural, Edificación, Climatización, Obras Civiles)",
    "contractType": "SUMA_ALZADA | PRECIOS_UNITARIOS | ADMINISTRACION_DELEGADA",
    "estimatedBudget": "Monto referencial, subsidio o UF detectado (o 'No especificado en extractos')",
    "scopeHighlights": ["4 a 6 puntos concretos del alcance de la obra"]
  },
  "keyRisks": [
    {
      "severity": "CRITICA | ALTA | MEDIA",
      "title": "Título breve del riesgo o hallazgo",
      "detail": "Explicación práctica de impacto en costo, plazo o admisibilidad",
      "sourceDoc": "Nombre exacto del documento fuente"
    }
  ],
  "answeredQuestions": [
    {
      "category": "Administrativo | Técnico | Plazos | Financiero | Legal",
      "question": "Pregunta clave que un jefe de estudio se hace sobre esta licitación",
      "answer": "Respuesta concreta basada estrictamente en los documentos",
      "sourceDoc": "Nombre exacto del documento fuente"
    }
  ],
  "openQuestions": [
    {
      "priority": "ALTA | MEDIA | BAJA",
      "question": "Pregunta abierta o aclaración recomendada para enviar al mandante o investigar internamente",
      "reason": "Por qué es importante resolverla antes de ofertar",
      "sourceDoc": "Documento relacionado o 'Expediente general'"
    }
  ],
  "suggestedPrompts": ["3 preguntas cortas y útiles específicas para esta licitación para el chat del Asistente"]
}
Genera entre 4 y 6 keyRisks, entre 5 y 7 answeredQuestions (preguntas con respuesta verificada en los textos), entre 4 y 6 openQuestions (preguntas abiertas / vacíos / dudas al mandante) y exactamente 3 suggestedPrompts.`;

      const userPrompt = `PROYECTO: ${projectName}
TOTAL DE DOCUMENTOS: ${docs.length}
CARPETAS DETECTADAS: ${folders.join(', ') || 'Ninguna'}

CATÁLOGO COMPLETO DEL EXPEDIENTE:
${catalogLines.slice(0, 5000)}

EXTRACTOS DE DOCUMENTOS CLAVE:
${excerpts.join('\n\n')}`;

      const aiRes = await this.openai.chatJson<{
        executiveSummary?: string;
        inferredMetadata?: KnowledgeBaseSummary['inferredMetadata'];
        keyRisks?: Array<{ severity?: string; title?: string; detail?: string; sourceDoc?: string }>;
        answeredQuestions?: Array<{ category?: string; question?: string; answer?: string; sourceDoc?: string }>;
        openQuestions?: Array<{ priority?: string; question?: string; reason?: string; sourceDoc?: string }>;
        suggestedPrompts?: string[];
      }>(systemPrompt, userPrompt);

      if (aiRes && aiRes.executiveSummary) {
        return {
          version,
          generatedAt,
          engine: 'OPENAI_AGENT',
          documentCountAnalyzed: docs.length,
          analyzedDocumentIds: docs.map((d) => d.id),
          executiveSummary: aiRes.executiveSummary,
          inferredMetadata: {
            clientName: aiRes.inferredMetadata?.clientName || '',
            location: aiRes.inferredMetadata?.location || '',
            specialty: aiRes.inferredMetadata?.specialty || '',
            contractType: aiRes.inferredMetadata?.contractType || '',
            estimatedBudget: aiRes.inferredMetadata?.estimatedBudget || '',
            scopeHighlights: (aiRes.inferredMetadata?.scopeHighlights || []).slice(0, 8),
          },
          documentCoverage: {
            byType,
            folders,
            missingRecommendations,
          },
          keyRisks: (aiRes.keyRisks || []).map((r, i) => ({
            id: `RISK-${i + 1}`,
            severity: (['CRITICA', 'ALTA', 'MEDIA'].includes((r.severity || '').toUpperCase())
              ? (r.severity || '').toUpperCase()
              : 'MEDIA') as 'CRITICA' | 'ALTA' | 'MEDIA',
            title: r.title || `Riesgo ${i + 1}`,
            detail: r.detail || '',
            sourceDoc: r.sourceDoc || 'Expediente general',
            status: 'PENDIENTE',
          })),
          answeredQuestions: (aiRes.answeredQuestions || []).map((q, i) => ({
            id: `FAQ-${i + 1}`,
            category: q.category || 'General',
            question: q.question || '',
            answer: q.answer || '',
            sourceDoc: q.sourceDoc || 'Expediente general',
          })),
          openQuestions: (aiRes.openQuestions || []).map((q, i) => ({
            id: `OPEN-${i + 1}`,
            priority: (['ALTA', 'MEDIA', 'BAJA'].includes((q.priority || '').toUpperCase())
              ? (q.priority || '').toUpperCase()
              : 'MEDIA') as 'ALTA' | 'MEDIA' | 'BAJA',
            question: q.question || '',
            reason: q.reason || '',
            sourceDoc: q.sourceDoc || 'Expediente general',
            promotedToBases: false,
          })),
          suggestedPrompts:
            aiRes.suggestedPrompts && aiRes.suggestedPrompts.length > 0
              ? aiRes.suggestedPrompts.slice(0, 3)
              : [
                  `¿Cuáles son los requisitos administrativos y garantías clave en ${projectName}?`,
                  `¿Qué partidas o especialidades presentan mayor riesgo técnico?`,
                  `¿Qué plazos, multas o hitos críticos aparecen en los documentos?`,
                ],
        };
      }
    }

    // Local deterministic fallback (when OpenAI is unavailable)
    const docNamesSample = sortedDocs
      .slice(0, 6)
      .map((d) => d.name)
      .join(', ');
    const allText = excerpts.join('\n');
    const hasUf = /UF\s*[\d.,]+/i.test(allText);
    const hasGarantia = /boleta|garant[ií]a|p[oó]liza/i.test(allText);
    const hasMulta = /multa/i.test(allText);

    return {
      version,
      generatedAt,
      engine: 'LOCAL_DYNAMIC_AGENT',
      documentCountAnalyzed: docs.length,
      analyzedDocumentIds: docs.map((d) => d.id),
      executiveSummary:
        docs.length === 0
          ? `La licitación "${projectName}" aún no cuenta con documentos cargados. Sube bases, especificaciones, planos o carpetas completas para generar el análisis.`
          : `Expediente "${projectName}" compuesto por ${docs.length} documento(s)` +
            (folders.length > 0 ? ` organizados en ${folders.length} carpeta(s): ${folders.join(', ')}. ` : '. ') +
            `Antecedentes principales detectados: ${docNamesSample}. ` +
            `Se indexó el contenido disponible para consultas en el Asistente de Estudio.`,
      inferredMetadata: {
        clientName: '',
        location: '',
        specialty: folders.length > 0 ? folders.slice(0, 3).join(' / ') : 'General',
        contractType: '',
        estimatedBudget: hasUf ? 'Montos en UF detectados en antecedentes' : 'Por verificar en presupuestos',
        scopeHighlights: [
          `${docs.length} archivo(s) indexado(s) en el expediente`,
          ...(folders.length > 0 ? [`Especialidades/carpetas presentes: ${folders.join(', ')}`] : []),
          ...(byType['BASES'] ? [`${byType['BASES']} documento(s) de Bases / Resoluciones`] : []),
          ...(byType['EETT'] ? [`${byType['EETT']} Especificación(es) Técnica(s) / Informes`] : []),
          ...(byType['ITEMIZADO'] ? [`${byType['ITEMIZADO']} Presupuesto(s) / Itemizado(s)`] : []),
        ],
      },
      documentCoverage: {
        byType,
        folders,
        missingRecommendations,
      },
      keyRisks: [
        ...(missingRecommendations.length > 0
          ? [
              {
                id: 'RISK-1',
                severity: 'ALTA' as const,
                title: 'Documentos clave sin identificar o faltantes',
                detail: missingRecommendations.join(' '),
                sourceDoc: 'Expediente general',
                status: 'PENDIENTE' as const,
              },
            ]
          : []),
        ...(hasGarantia
          ? [
              {
                id: 'RISK-2',
                severity: 'MEDIA' as const,
                title: 'Exigencias de garantías detectadas',
                detail: 'Se mencionan boletas o pólizas de garantía en los antecedentes; verificar montos, glosas y vigencias antes del cierre.',
                sourceDoc: sortedDocs[0]?.name || 'Bases',
                status: 'PENDIENTE' as const,
              },
            ]
          : []),
      ],
      answeredQuestions: [
        {
          id: 'FAQ-1',
          category: 'Expediente',
          question: '¿Qué estructura documental contiene esta licitación?',
          answer: `Cuenta con ${docs.length} archivo(s)` + (folders.length > 0 ? ` distribuidos en las carpetas: ${folders.join(', ')}.` : '.'),
          sourceDoc: 'Expediente general',
        },
        ...(hasMulta
          ? [
              {
                id: 'FAQ-2',
                category: 'Administrativo',
                question: '¿Existen cláusulas de multas mencionadas en los antecedentes?',
                answer: 'Sí, se detectaron referencias a multas en los textos indexados. Usa el Asistente de Estudio para consultar el detalle exacto por artículo.',
                sourceDoc: sortedDocs[0]?.name || 'Bases',
              },
            ]
          : []),
      ],
      openQuestions: [
        {
          id: 'OPEN-1',
          priority: 'ALTA',
          question: '¿Existen aclaraciones o adendas posteriores que modifiquen los plazos o presupuestos base?',
          reason: 'Asegura que el estudio trabaje con la última versión oficial del mandante.',
          sourceDoc: 'Expediente general',
          promotedToBases: false,
        },
        {
          id: 'OPEN-2',
          priority: 'MEDIA',
          question: '¿Cuál es el orden de prelación entre planos, especificaciones técnicas y presupuestos en caso de discrepancia?',
          reason: 'Clave para definir responsabilidades y costos en contratos de obra.',
          sourceDoc: sortedDocs[0]?.name || 'Bases',
          promotedToBases: false,
        },
      ],
      suggestedPrompts: [
        `¿Cuáles son los requisitos administrativos y garantías en ${projectName}?`,
        `¿Qué especialidades y partidas principales incluye este expediente?`,
        `¿Qué plazos, multas o fechas clave aparecen en los documentos?`,
      ],
    };
  }
}

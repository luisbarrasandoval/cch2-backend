import { AgentsService } from './agents.service';
import { OpenAiService } from './openai.service';
import { AgentDispatcher } from './subagents/agent-dispatcher';
import { DocumentEntity } from '../entities/document.entity';

describe('AgentsService (Fleet agéntica inspirada en Crush)', () => {
  let service: AgentsService;
  let mockOpenai: jest.Mocked<OpenAiService>;
  let dispatcher: AgentDispatcher;

  beforeEach(() => {
    mockOpenai = {
      isConfigured: jest.fn().mockReturnValue(false),
      chatJson: jest.fn(),
      chatText: jest.fn(),
      createEmbedding: jest.fn(),
      analyzePlanImage: jest.fn(),
      getChatModel: jest.fn().mockReturnValue('gpt-4o-mini'),
      getVisionModel: jest.fn().mockReturnValue('gpt-4o'),
      getEmbeddingModel: jest.fn().mockReturnValue('text-embedding-3-small'),
    } as any;

    dispatcher = new AgentDispatcher();
    service = new AgentsService(mockOpenai, dispatcher);
  });

  it('debe auditar bases y detectar partidas faltantes con el motor determinista local si OpenAI no está configurado', async () => {
    const docs: DocumentEntity[] = [
      {
        id: 'doc-1',
        name: 'Bases_Administrativas.pdf',
        docType: 'BASES',
        extractedText: 'Contrato a Suma Alzada. Boleta de Seriedad de la Oferta por UF 500 con vigencia mínima de **90 días corridos**. Boleta Bancaria del 10% del monto total del contrato. Multa de **UF 20 por día** de atraso.',
      } as any,
      {
        id: 'doc-2',
        name: 'EETT_Clima.pdf',
        docType: 'EETT',
        extractedText: '### PARTIDA 4.01: Equipos Chiller\nSuministro de Chillers.\n### PARTIDA 4.06: Puesta en Marcha y Pruebas TAB\nProtocolos TAB y certificación.',
      } as any,
      {
        id: 'doc-3',
        name: 'Itemizado_Oficial.json',
        docType: 'ITEMIZADO',
        extractedText: JSON.stringify({
          partidas: [{ id_partida: '4.01', descripcion: 'Equipos Chiller', unidad: 'UN', cantidad: 2 }],
        }),
      } as any,
    ];

    const result = await service.runAuditAgent(docs);

    expect(result.contractType).toBe('SUMA_ALZADA');
    expect(result.requiresBankGuarantee).toBe(true);
    expect(result.engine).toBe('LOCAL_DYNAMIC_AGENT');
    // Partida 4.06 está en EETT pero falta en el Itemizado
    expect(result.findings.some((f) => f.title.includes('4.06'))).toBe(true);
    expect(result.questions.length).toBeGreaterThan(0);
  });

  it('debe homologar cotizaciones aplicando conversión UF y detectando exclusiones y alertas', async () => {
    const docs: DocumentEntity[] = [
      {
        id: 'item-1',
        name: 'Itemizado.json',
        docType: 'ITEMIZADO',
        extractedText: JSON.stringify({
          partidas: [
            { id_partida: '4.01', descripcion: 'Chillers', unidad: 'UN', cantidad: 2 },
            { id_partida: '4.06', descripcion: 'Puesta en marcha', unidad: 'GL', cantidad: 1 },
          ],
        }),
      } as any,
      {
        id: 'quote-1',
        name: 'Cotizacion_TermoAndina.txt',
        docType: 'COTIZACION',
        extractedText: `PROVEEDOR: TermoAndina SpA\nRUT: 76.543.210-K\nMONTO TOTAL NETO: $85.000.000 CLP\nValidez de la oferta: 45 días\nIncluye todas las partidas, montaje y puesta en marcha. Entrega boleta de garantía.`,
      } as any,
      {
        id: 'quote-2',
        name: 'Cotizacion_ClimaBarato.txt',
        docType: 'COTIZACION',
        extractedText: `PROVEEDOR: ClimaBarato Ltda\nRUT: 77.888.999-1\nMONTO TOTAL NETO: $60.000.000 CLP\nValidez de la oferta: 15 días\nNota: No incluye grúa ni izaje a cubierta. No incluye acometida eléctrica. Exige 50% anticipo en efectivo. Rechaza boletas de garantía.`,
      } as any,
    ];

    const audit = {
      engine: 'LOCAL_DYNAMIC_AGENT' as const,
      contractType: 'SUMA_ALZADA',
      requiresBankGuarantee: true,
      adminClauses: [],
      findings: [],
      questions: [],
    };

    const indicators = {
      uf: 38000,
      ufDate: '2026-11-22',
      dolar: 950,
      utm: 66000,
    };

    const comp = await service.runComparisonAndChallengerAgents(docs, audit, indicators);

    expect(comp.quotes.length).toBe(2);
    // ClimaBarato parece más barato nominalmente pero tiene exclusiones graves (grúa + acometida) y riesgo contractual
    const climaBarato = comp.quotes.find((q) => q.provider.includes('ClimaBarato'))!;
    expect(climaBarato.contractStatus).toBe('RIESGO_CONTRACTUAL');
    expect(climaBarato.exclusionsCostClp).toBeGreaterThan(0);
    expect(climaBarato.realAdjustedClp).toBeGreaterThan(climaBarato.nominalNetClp);

    // TermoAndina cumple bases
    const termoAndina = comp.quotes.find((q) => q.provider.includes('TermoAndina'))!;
    expect(termoAndina.contractStatus).toBe('CUMPLE_BASES');
    expect(comp.recommendedProvider).toContain('TermoAndina');
  });
});

import { LoopDetector } from './loop-detector';

describe('LoopDetector', () => {
  let detector: LoopDetector;

  beforeEach(() => {
    detector = new LoopDetector({ windowSize: 5, maxRepeats: 3 });
  });

  it('debe generar el mismo hash sin importar el orden de las llaves en los objetos', () => {
    const sig1 = detector.computeSignature('searchTool', { query: 'acometida', page: 1 }, { found: true });
    const sig2 = detector.computeSignature('searchTool', { page: 1, query: 'acometida' }, { found: true });
    expect(sig1).toEqual(sig2);
  });

  it('debe generar hashes distintos ante herramientas o inputs diferentes', () => {
    const sig1 = detector.computeSignature('toolA', { id: 1 }, { ok: true });
    const sig2 = detector.computeSignature('toolB', { id: 1 }, { ok: true });
    const sig3 = detector.computeSignature('toolA', { id: 2 }, { ok: true });
    expect(sig1).not.toEqual(sig2);
    expect(sig1).not.toEqual(sig3);
  });

  it('debe detectar un bucle al alcanzar maxRepeats en la ventana', () => {
    const res1 = detector.recordInteraction('audit_tool', { doc: 'eett.pdf' }, { partidas: 10 });
    expect(res1.isLoop).toBe(false);
    expect(res1.count).toBe(1);

    const res2 = detector.recordInteraction('audit_tool', { doc: 'eett.pdf' }, { partidas: 10 });
    expect(res2.isLoop).toBe(false);
    expect(res2.count).toBe(2);

    const res3 = detector.recordInteraction('audit_tool', { doc: 'eett.pdf' }, { partidas: 10 });
    expect(res3.isLoop).toBe(true);
    expect(res3.count).toBe(3);
    expect(detector.isLoopDetected()).toBe(true);
  });

  it('debe resetear el historial correctamente', () => {
    detector.recordInteraction('tool', { x: 1 }, { y: 2 });
    detector.recordInteraction('tool', { x: 1 }, { y: 2 });
    detector.recordInteraction('tool', { x: 1 }, { y: 2 });
    expect(detector.isLoopDetected()).toBe(true);

    detector.reset();
    expect(detector.isLoopDetected()).toBe(false);
    expect(detector.getHistoryLength()).toBe(0);
  });
});

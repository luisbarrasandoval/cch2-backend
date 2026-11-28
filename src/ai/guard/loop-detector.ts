import * as crypto from 'crypto';

export interface LoopDetectorOptions {
  windowSize?: number;
  maxRepeats?: number;
}

export interface InteractionRecord {
  signature: string;
  toolName: string;
  timestamp: number;
}

/**
 * LoopDetector inspirado en `loop_detection.go` de Charmbracelet Crush.
 * Calcula un hash SHA-256 canónico de (toolName + input + output) y mantiene una ventana
 * deslizante para detectar si el LLM está en un bucle cerrado repitiendo las mismas
 * consultas o llamadas con resultados idénticos.
 */
export class LoopDetector {
  private readonly windowSize: number;
  private readonly maxRepeats: number;
  private history: InteractionRecord[] = [];

  constructor(options?: LoopDetectorOptions) {
    this.windowSize = options?.windowSize ?? 10;
    this.maxRepeats = options?.maxRepeats ?? 3;
  }

  private stableStringify(obj: any): string {
    if (obj === null || obj === undefined) return '';
    if (typeof obj !== 'object') return String(obj);
    if (Array.isArray(obj)) {
      return '[' + obj.map((item) => this.stableStringify(item)).join(',') + ']';
    }
    const keys = Object.keys(obj).sort();
    return '{' + keys.map((k) => `"${k}":${this.stableStringify(obj[k])}`).join(',') + '}';
  }

  computeSignature(toolName: string, input: any, output: any): string {
    const hash = crypto.createHash('sha256');
    hash.update(toolName || 'unknown_tool');
    hash.update('\x00');
    hash.update(this.stableStringify(input));
    hash.update('\x00');
    hash.update(this.stableStringify(output));
    return hash.digest('hex');
  }

  recordInteraction(
    toolName: string,
    input: any,
    output: any,
  ): { isLoop: boolean; signature: string; count: number } {
    const signature = this.computeSignature(toolName, input, output);
    this.history.push({
      signature,
      toolName,
      timestamp: Date.now(),
    });

    if (this.history.length > this.windowSize * 2) {
      this.history = this.history.slice(-this.windowSize);
    }

    const window = this.history.slice(-this.windowSize);
    let count = 0;
    for (const item of window) {
      if (item.signature === signature) {
        count++;
      }
    }

    const isLoop = count >= this.maxRepeats;
    return { isLoop, signature, count };
  }

  isLoopDetected(): boolean {
    if (this.history.length < 2) return false;
    const window = this.history.slice(-this.windowSize);
    const counts = new Map<string, number>();
    for (const item of window) {
      const c = (counts.get(item.signature) ?? 0) + 1;
      counts.set(item.signature, c);
      if (c >= this.maxRepeats) {
        return true;
      }
    }
    return false;
  }

  reset(): void {
    this.history = [];
  }

  getHistoryLength(): number {
    return this.history.length;
  }
}

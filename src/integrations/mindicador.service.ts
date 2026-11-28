import { Injectable } from '@nestjs/common';

export interface ChileIndicators {
  status: 'LIVE' | 'FALLBACK';
  uf: number;
  ufDate: string;
  dolar: number;
}

@Injectable()
export class MindicadorService {
  private cached: { at: number; data: ChileIndicators } | null = null;

  async getIndicators(): Promise<ChileIndicators> {
    if (this.cached && Date.now() - this.cached.at < 1000 * 60 * 30) {
      return this.cached.data;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch('https://mindicador.cl/api', {
        signal: controller.signal,
        headers: { 'User-Agent': 'LICIT-AI-NestJS/0.2' },
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, { valor: number; fecha: string }>;
      const data: ChileIndicators = {
        status: 'LIVE',
        uf: Number(json.uf?.valor ?? 41371.05),
        ufDate: (json.uf?.fecha ?? new Date().toISOString()).slice(0, 10),
        dolar: Number(json.dolar?.valor ?? 1008.79),
      };
      this.cached = { at: Date.now(), data };
      return data;
    } catch {
      return {
        status: 'FALLBACK',
        uf: 41371.05,
        ufDate: new Date().toISOString().slice(0, 10),
        dolar: 1008.79,
      };
    }
  }
}

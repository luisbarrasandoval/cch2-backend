import { Injectable, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import { RequestGuard } from './guard/request-guard';

@Injectable()
export class OpenAiService {
  private readonly logger = new Logger(OpenAiService.name);
  private client: OpenAI | null = null;
  private readonly guard = new RequestGuard({
    timeoutMs: 35000,
    maxRetries: 2,
    initialBackoffMs: 500,
    maxBackoffMs: 3000,
  });

  constructor() {
    const key = (process.env.OPENAI_API_KEY ?? '').trim();
    if (key.length > 10) {
      this.client = new OpenAI({ apiKey: key });
    }
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  getChatModel(): string {
    return process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';
  }

  getVisionModel(): string {
    return process.env.OPENAI_VISION_MODEL || 'gpt-4o';
  }

  getEmbeddingModel(): string {
    return process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
  }

  async createEmbedding(text: string): Promise<number[] | null> {
    if (!this.client) return null;
    return this.guard.execute(async () => {
      try {
        const resp = await this.client!.embeddings.create({
          model: this.getEmbeddingModel(),
          input: text.slice(0, 7500),
        });
        return resp.data[0]?.embedding ?? null;
      } catch (err: any) {
        if (this.guard.isRetryableError(err)) {
          throw err;
        }
        this.logger.warn(`Error al generar embeddings: ${err.message}`);
        return null;
      }
    });
  }

  async createEmbeddingsBatch(texts: string[]): Promise<Array<number[] | null>> {
    if (!this.client || texts.length === 0) return texts.map(() => null);
    const results: Array<number[] | null> = new Array(texts.length).fill(null);
    const chunkSize = 64;

    for (let i = 0; i < texts.length; i += chunkSize) {
      const slice = texts.slice(i, i + chunkSize).map((t) => t.slice(0, 7500));
      const batchEmbeddings = await this.guard.execute(async () => {
        try {
          const resp = await this.client!.embeddings.create({
            model: this.getEmbeddingModel(),
            input: slice,
          });
          return resp.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
        } catch (err: any) {
          if (this.guard.isRetryableError(err)) {
            throw err;
          }
          this.logger.warn(`Error en batch embeddings: ${err.message}`);
          return null;
        }
      });

      if (batchEmbeddings) {
        for (let j = 0; j < batchEmbeddings.length; j++) {
          results[i + j] = batchEmbeddings[j] ?? null;
        }
      }
    }

    return results;
  }

  async chatText(systemPrompt: string, userPrompt: string): Promise<string | null> {
    if (!this.client) return null;
    return this.guard.execute(async () => {
      try {
        const resp = await this.client!.chat.completions.create({
          model: this.getChatModel(),
          temperature: 0.15,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        });
        return resp.choices[0]?.message?.content ?? null;
      } catch (err: any) {
        if (this.guard.isRetryableError(err)) {
          throw err;
        }
        this.logger.warn(`Error en chatText: ${err.message}`);
        return null;
      }
    });
  }

  async chatJson<T>(systemPrompt: string, userPrompt: string): Promise<T | null> {
    if (!this.client) return null;
    return this.guard.execute(async () => {
      try {
        const resp = await this.client!.chat.completions.create({
          model: this.getChatModel(),
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        });
        const raw = resp.choices[0]?.message?.content;
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch (err: any) {
        if (this.guard.isRetryableError(err)) {
          throw err;
        }
        this.logger.warn(`Error en chatJson: ${err.message}`);
        return null;
      }
    });
  }

  async analyzePlanImage(base64DataUrl: string, filename: string): Promise<string | null> {
    if (!this.client) return null;
    return this.guard.execute(async () => {
      try {
        const resp = await this.client!.chat.completions.create({
          model: this.getVisionModel(),
          max_tokens: 900,
          messages: [
            {
              role: 'system',
              content:
                'Eres un ingeniero de construcción chileno experto en lectura de planos técnicos. Extrae viñeta, especialidad, notas generales, equipos listados y posibles alertas técnicas en español claro.',
            },
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: `Analiza este plano/imagen (${filename}) y resume sus elementos clave para el equipo de Estudio de Propuestas.`,
                },
                { type: 'image_url', image_url: { url: base64DataUrl } },
              ],
            },
          ],
        });
        return resp.choices[0]?.message?.content ?? null;
      } catch (err: any) {
        if (this.guard.isRetryableError(err)) {
          throw err;
        }
        this.logger.warn(`Error en analyzePlanImage: ${err.message}`);
        return null;
      }
    });
  }
}

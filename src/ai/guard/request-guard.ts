export interface RequestGuardOptions {
  timeoutMs?: number;
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

export class RequestTimeoutError extends Error {
  constructor(message: string, public readonly timeoutMs: number) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

export class RequestGuard {
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRetries: number;
  private readonly defaultInitialBackoffMs: number;
  private readonly defaultMaxBackoffMs: number;

  constructor(options?: RequestGuardOptions) {
    this.defaultTimeoutMs = options?.timeoutMs ?? 30000;
    this.defaultMaxRetries = options?.maxRetries ?? 2;
    this.defaultInitialBackoffMs = options?.initialBackoffMs ?? 500;
    this.defaultMaxBackoffMs = options?.maxBackoffMs ?? 3000;
  }

  isRetryableError(error: any): boolean {
    if (!error) return false;
    const msg = String(error.message || error).toLowerCase();
    const status = error.status || error.statusCode || error.response?.status;

    // Rate limits y errores 5xx transitorios
    if (status === 429 || status === 502 || status === 503 || status === 504) {
      return true;
    }

    // Errores de socket / conexión caída
    if (
      msg.includes('rate limit') ||
      msg.includes('timeout') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('fetch failed') ||
      msg.includes('overloaded') ||
      msg.includes('socket hang up')
    ) {
      return true;
    }

    return false;
  }

  async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Ejecuta una llamada asíncrona con guardias de timeout y reintentos exponenciales.
   */
  async execute<T>(
    operation: (signal?: AbortSignal) => Promise<T>,
    options?: RequestGuardOptions,
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const maxRetries = options?.maxRetries ?? this.defaultMaxRetries;
    const initialBackoff = options?.initialBackoffMs ?? this.defaultInitialBackoffMs;
    const maxBackoff = options?.maxBackoffMs ?? this.defaultMaxBackoffMs;

    let attempt = 0;
    let lastError: any = null;

    while (attempt <= maxRetries) {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | null = null;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              new RequestTimeoutError(
                `La solicitud al LLM excedió el tiempo límite de ${timeoutMs}ms.`,
                timeoutMs,
              ),
            );
          }, timeoutMs);
        });

        const opPromise = operation(controller.signal);
        const result = await Promise.race([opPromise, timeoutPromise]);
        if (timer) clearTimeout(timer);
        return result;
      } catch (err: any) {
        if (timer) clearTimeout(timer);
        lastError = err;

        const isRetryable = this.isRetryableError(err);
        attempt++;

        if (attempt <= maxRetries && isRetryable) {
          // Backoff exponencial con jitter
          const jitter = Math.random() * 200;
          const backoff = Math.min(initialBackoff * Math.pow(2, attempt - 1) + jitter, maxBackoff);
          await this.sleep(backoff);
          continue;
        }

        break;
      }
    }

    throw lastError;
  }
}

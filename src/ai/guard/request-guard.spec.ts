import { RequestGuard, RequestTimeoutError } from './request-guard';

describe('RequestGuard', () => {
  let guard: RequestGuard;

  beforeEach(() => {
    guard = new RequestGuard({
      timeoutMs: 100,
      maxRetries: 2,
      initialBackoffMs: 10,
      maxBackoffMs: 50,
    });
  });

  it('debe ejecutar exitosamente una promesa normal sin reintentos', async () => {
    const result = await guard.execute(async () => 'OK');
    expect(result).toBe('OK');
  });

  it('debe abortar con RequestTimeoutError si la operación excede el timeout', async () => {
    await expect(
      guard.execute(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return 'tardío';
        },
        { timeoutMs: 50, maxRetries: 0 },
      ),
    ).rejects.toThrow(RequestTimeoutError);
  });

  it('debe reintentar ante errores transitorios y finalmente tener éxito', async () => {
    let attempts = 0;
    const result = await guard.execute(
      async () => {
        attempts++;
        if (attempts < 2) {
          const err: any = new Error('Rate limit exceeded');
          err.status = 429;
          throw err;
        }
        return 'recuperado';
      },
      { timeoutMs: 500, maxRetries: 2, initialBackoffMs: 5 },
    );

    expect(attempts).toBe(2);
    expect(result).toBe('recuperado');
  });

  it('debe clasificar correctamente errores retryable vs fatales', () => {
    expect(guard.isRetryableError({ status: 429 })).toBe(true);
    expect(guard.isRetryableError({ status: 503 })).toBe(true);
    expect(guard.isRetryableError(new Error('socket hang up'))).toBe(true);
    expect(guard.isRetryableError(new Error('SyntaxError: unexpected token'))).toBe(false);
    expect(guard.isRetryableError({ status: 400 })).toBe(false);
  });
});

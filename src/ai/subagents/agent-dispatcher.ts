import { Injectable, Logger } from '@nestjs/common';
import { LoopDetector } from '../guard/loop-detector';
import { RequestGuard } from '../guard/request-guard';

export interface SubagentTask<T = any> {
  id: string;
  name: string;
  role: 'BASES_AUDITOR' | 'EETT_CROSS_CHECK' | 'CHALLENGER_QUOTES';
  execute: () => Promise<T>;
}

export interface SubagentReport<T = any> {
  taskId: string;
  taskName: string;
  role: string;
  durationMs: number;
  data: T | null;
  error?: string;
  isLoopDetected?: boolean;
}

/**
 * AgentDispatcher: Orquestador de subagentes inspirado en `agent_dispatch.go` de Charm Crush.
 * Despacha tareas especializadas en paralelo con protecciones de LoopDetector y RequestGuard.
 */
@Injectable()
export class AgentDispatcher {
  private readonly logger = new Logger(AgentDispatcher.name);
  private readonly loopDetector = new LoopDetector({ windowSize: 10, maxRepeats: 3 });
  private readonly requestGuard = new RequestGuard({
    timeoutMs: 40000,
    maxRetries: 2,
    initialBackoffMs: 400,
  });

  getLoopDetector(): LoopDetector {
    return this.loopDetector;
  }

  getRequestGuard(): RequestGuard {
    return this.requestGuard;
  }

  /**
   * Ejecuta un conjunto de tareas de subagentes en paralelo con control de concurrencia y guardias.
   */
  async dispatchParallel<T>(
    tasks: SubagentTask<T>[],
    concurrency = 3,
  ): Promise<SubagentReport<T>[]> {
    const results: SubagentReport<T>[] = [];
    const queue = [...tasks];
    const executing: Promise<void>[] = [];

    const runTask = async (task: SubagentTask<T>) => {
      const start = Date.now();
      this.logger.log(`[Subagent: ${task.name}] Iniciando tarea ${task.id} (${task.role})...`);

      try {
        const data = await this.requestGuard.execute<T>(async () => {
          return await task.execute();
        });

        // Loop detection check sobre el output del subagente
        const check = this.loopDetector.recordInteraction(task.role, { id: task.id }, data);
        const durationMs = Date.now() - start;

        this.logger.log(
          `[Subagent: ${task.name}] Completado en ${durationMs}ms (loop: ${check.isLoop})`,
        );

        results.push({
          taskId: task.id,
          taskName: task.name,
          role: task.role,
          durationMs,
          data,
          isLoopDetected: check.isLoop,
        });
      } catch (err: any) {
        const durationMs = Date.now() - start;
        this.logger.warn(`[Subagent: ${task.name}] Falló tras ${durationMs}ms: ${err?.message}`);
        results.push({
          taskId: task.id,
          taskName: task.name,
          role: task.role,
          durationMs,
          data: null,
          error: err?.message || String(err),
        });
      }
    };

    while (queue.length > 0 || executing.length > 0) {
      while (queue.length > 0 && executing.length < concurrency) {
        const task = queue.shift()!;
        const p = runTask(task).then(() => {
          executing.splice(executing.indexOf(p), 1);
        });
        executing.push(p);
      }
      if (executing.length > 0) {
        await Promise.race(executing);
      }
    }

    return results;
  }
}

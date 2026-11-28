import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WebhookConfigEntity } from '../entities/webhook-config.entity';
import { ActivityLogEntity } from '../entities/activity-log.entity';

@Injectable()
export class WebhookService {
  constructor(
    @InjectRepository(WebhookConfigEntity)
    private readonly webhookRepo: Repository<WebhookConfigEntity>,
    @InjectRepository(ActivityLogEntity)
    private readonly activityRepo: Repository<ActivityLogEntity>,
  ) {}

  async dispatchEvent(
    projectId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const hooks = await this.webhookRepo.find({
      where: { projectId, active: true },
    });

    const matching = hooks.filter(
      (h) => h.eventType === 'ALL' || h.eventType === eventType,
    );

    for (const hook of matching) {
      let statusLabel = 'OK';
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(hook.targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-LicitAI-Event': eventType,
          },
          body: JSON.stringify({
            event: eventType,
            projectId,
            timestamp: new Date().toISOString(),
            data: payload,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        statusLabel = `HTTP ${res.status}`;
      } catch (err) {
        statusLabel = `ERROR: ${err instanceof Error ? err.message : 'Fallo de red'}`;
      }

      hook.lastStatus = statusLabel;
      hook.lastTriggeredAt = new Date().toISOString();
      await this.webhookRepo.save(hook);

      await this.activityRepo.save(
        this.activityRepo.create({
          projectId,
          actorType: 'INTEGRATION',
          title: `Aviso enviado a ${hook.name}`,
          description: `Se notificó automáticamente el evento "${eventType}" (${statusLabel}).`,
          technicalDetailJson: JSON.stringify({ targetUrl: hook.targetUrl, statusLabel }),
        }),
      );
    }
  }
}

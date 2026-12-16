import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { buildOwnerMessage } from './message.js';
import { NotificationSender, safeErrorLabel } from './notification-sender.js';
import type { OwnerNotificationEvent } from './types.js';

@Injectable()
export class NotificationService {
  private readonly logger = new Logger('Notifications');
  private readonly sender: NotificationSender;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) env: Env,
  ) {
    this.sender = new NotificationSender(
      {
        kind: env.NOTIFY_KIND,
        url: env.NOTIFY_URL,
        telegramToken: env.NOTIFY_TELEGRAM_TOKEN,
        telegramChatId: env.NOTIFY_TELEGRAM_CHAT_ID,
      },
      { logger: (line) => this.logger.error(line) },
    );
  }

  /** Starts delivery in the background: callers never wait for, or fail because of, the channel. */
  notifyOwner(event: OwnerNotificationEvent): void {
    if (!this.sender.enabled) return;
    void this.deliver(event);
  }

  private async deliver(event: OwnerNotificationEvent): Promise<void> {
    try {
      const project = await this.prisma.project.findUnique({
        where: { id: event.projectId },
        select: { slug: true, name: true },
      });
      if (!project) {
        this.logger.error(
          `Owner notification skipped: project not found (projectId=${event.projectId}, ` +
            `change=${event.changeName}, round=${event.round}, state=${event.state})`,
        );
        return;
      }
      const message = buildOwnerMessage({
        projectSlug: project.slug,
        projectName: project.name,
        changeName: event.changeName,
        round: event.round,
        state: event.state,
        reason: event.reason,
      });
      await this.sender.send(message, {
        project: project.slug,
        change: event.changeName,
        round: event.round,
        state: event.state,
      });
    } catch (error) {
      this.logger.error(
        `Owner notification failed unexpectedly (kind=${this.sender.enabled ? 'enabled' : 'none'}, ` +
          `projectId=${event.projectId}, change=${event.changeName}, round=${event.round}, ` +
          `state=${event.state}, reason=${safeErrorLabel(error)})`,
      );
    }
  }
}

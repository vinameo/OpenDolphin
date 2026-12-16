import type { NotifyKind } from './types.js';

export interface NotificationConfig {
  kind: NotifyKind;
  url: string;
  telegramToken: string;
  telegramChatId: string;
}

export interface NotificationSendContext {
  project: string;
  change: string;
  round: number;
  state: string;
}

export interface NotificationSenderOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: (line: string) => void;
  maxAttempts?: number;
  retryDelayMs?: number;
  telegramApiBaseUrl?: string;
  timeoutMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 200;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeErrorLabel(error: unknown): string {
  if (error instanceof Error) {
    const name = /^[A-Za-z0-9_:-]+$/.test(error.name) ? error.name : 'Error';
    const candidate = error as Error & { cause?: unknown };
    const cause = candidate.cause;
    if (cause && typeof cause === 'object' && 'code' in cause) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === 'string' && /^[A-Za-z0-9_:-]+$/.test(code)) {
        return `${name}:${code}`;
      }
    }
    return name;
  }
  return typeof error;
}

interface RequestSpec {
  url: string;
  init: { method: 'POST'; headers: Record<string, string>; body: string };
}

export class NotificationSender {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: (line: string) => void;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly telegramApiBaseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: NotificationConfig,
    options: NotificationSenderOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger ?? (() => undefined);
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.telegramApiBaseUrl = (options.telegramApiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE).replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get enabled(): boolean {
    return this.config.kind !== 'none';
  }

  private requestFor(message: string): RequestSpec | null {
    switch (this.config.kind) {
      case 'none':
        return null;
      case 'ntfy':
        return {
          url: this.config.url.trim(),
          init: {
            method: 'POST',
            headers: { 'content-type': 'text/plain; charset=utf-8' },
            body: message,
          },
        };
      case 'discord':
        return {
          url: this.config.url.trim(),
          init: {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: message }),
          },
        };
      case 'slack':
        return {
          url: this.config.url.trim(),
          init: {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: message }),
          },
        };
      case 'telegram': {
        const token = this.config.telegramToken.trim();
        return {
          url: `${this.telegramApiBaseUrl}/bot${token}/sendMessage`,
          init: {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              chat_id: this.config.telegramChatId.trim(),
              text: message,
            }),
          },
        };
      }
    }
  }

  async send(message: string, context: NotificationSendContext): Promise<boolean> {
    const request = this.requestFor(message);
    if (!request) return true;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const response = await this.fetchImpl(request.url, {
          ...request.init,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        try {
          await response.arrayBuffer();
        } catch (error) {
          this.logger(
            `Owner notification failed (kind=${this.config.kind}, project=${context.project}, ` +
              `change=${context.change}, round=${context.round}, state=${context.state}, ` +
              `attempt=${attempt}/${this.maxAttempts}, status=${response.status}, ` +
              `reason=${safeErrorLabel(error)})`,
          );
          if (attempt < this.maxAttempts) await this.sleep(this.retryDelayMs);
          continue;
        }
        if (response.ok) return true;
        this.logger(
          `Owner notification failed (kind=${this.config.kind}, project=${context.project}, ` +
            `change=${context.change}, round=${context.round}, state=${context.state}, ` +
            `attempt=${attempt}/${this.maxAttempts}, status=${response.status})`,
        );
      } catch (error) {
        this.logger(
          `Owner notification failed (kind=${this.config.kind}, project=${context.project}, ` +
            `change=${context.change}, round=${context.round}, state=${context.state}, ` +
            `attempt=${attempt}/${this.maxAttempts}, reason=${safeErrorLabel(error)})`,
        );
      }
      if (attempt < this.maxAttempts) await this.sleep(this.retryDelayMs);
    }
    return false;
  }
}

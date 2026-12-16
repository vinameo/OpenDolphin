import { Controller, Get, Headers, Query, Res } from '@nestjs/common';
import { TURN_MAX_HOLD_SEC, TurnService } from './turn.service.js';

interface TurnResponseWriter {
  status(code: number): TurnResponseWriter;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(): void;
  writableEnded: boolean;
  destroyed: boolean;
  on(event: 'close', listener: () => void): void;
  off(event: 'close', listener: () => void): void;
}

function parseHold(raw: unknown): number | null {
  if (raw === undefined || raw === '') return TURN_MAX_HOLD_SEC;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return Math.min(value, TURN_MAX_HOLD_SEC);
}

@Controller('api')
export class TurnController {
  constructor(private readonly turns: TurnService) {}

  @Get('turn')
  async turn(
    @Headers('authorization') authorization: string | undefined,
    @Query('hold') hold: unknown,
    @Res() res: TurnResponseWriter,
  ): Promise<void> {
    const done = this.turns.trackRequest();
    try {
      const holdSec = parseHold(hold);
      if (holdSec === null) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const abort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abort.abort();
      };
      res.on('close', onClose);
      try {
        const outcome = await this.turns.waitForTurn(
          authorization,
          holdSec * 1000,
          abort.signal,
        );
        if (outcome.kind === 'aborted') {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        if (outcome.kind === 'unauthorized') {
          res.status(401).json({ error: 'invalid_ticket' });
          return;
        }
        res.status(200).json(outcome.body);
      } finally {
        res.off('close', onClose);
      }
    } finally {
      done();
    }
  }
}

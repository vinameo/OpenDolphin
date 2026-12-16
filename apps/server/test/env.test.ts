import { describe, expect, it } from 'vitest';
import { parseDatabaseUrl, parseEnv } from '../src/config/env.js';

const valid = {
  PUBLIC_BASE_URL: 'http://localhost:8787',
  DATABASE_URL: 'file:./test.db',
  JWT_SECRET: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0',
};

describe('parseEnv', () => {
  it('fills in the documented defaults', () => {
    expect(parseEnv(valid)).toMatchObject({
      PORT: 3000,
      PROJECT_POLICY: 'AUTO_REGISTER',
      LEASE_MINUTES: 120,
      STOP_RULE_ROUNDS: 3,
      OAUTH_ALLOWED_REDIRECTS: ['https://antigravity.google/oauth-callback'],
      NOTIFY_KIND: 'none',
      NOTIFY_URL: '',
      NOTIFY_TELEGRAM_TOKEN: '',
      NOTIFY_TELEGRAM_CHAT_ID: '',
    });
  });

  it.each(['PUBLIC_BASE_URL', 'DATABASE_URL', 'JWT_SECRET'])('requires %s, also when it is empty', (name) => {
    expect(() => parseEnv({ ...valid, [name]: undefined })).toThrow(`${name}: is required`);
    expect(() => parseEnv({ ...valid, [name]: '' })).toThrow(`${name}: is required`);
  });

  it('names every wrong variable at once', () => {
    expect(() => parseEnv({})).toThrow(/PUBLIC_BASE_URL[^]*DATABASE_URL[^]*JWT_SECRET/);
  });

  it.each([
    ['short', 'at least 32 characters'],
    ['change-me-change-me-change-me-change-me', 'sample value'],
    ['a'.repeat(64), 'sample value'],
  ])('rejects the secret %s without printing it', (secret, reason) => {
    let message = '';
    try { parseEnv({ ...valid, JWT_SECRET: secret }); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('JWT_SECRET');
    expect(message).toContain(reason);
    expect(message).not.toContain(secret);
  });

  it.each([
    'https://dolphin.example.ts.net', 'http://localhost:8787', 'http://127.0.0.1:8787', 'http://localhost:8787/',
  ])('accepts %s', (url) => {
    expect(parseEnv({ ...valid, PUBLIC_BASE_URL: url }).PUBLIC_BASE_URL).toBe(url.replace(/\/$/, ''));
  });

  it.each([
    ['http://dolphin.example.com', 'https'],
    ['http://localhost.evil.com', 'https'],
    ['https://example.com/dolphin', 'path'],
    ['https://user:pw@example.com', 'credentials'],
    ['ftp://localhost', 'http(s)'],
    ['localhost:8787', 'http(s)'],
  ])('rejects %s', (url, reason) => {
    expect(() => parseEnv({ ...valid, PUBLIC_BASE_URL: url })).toThrow(reason);
  });

  it.each([['LEASE_MINUTES', 'abc'], ['STOP_RULE_ROUNDS', '0'], ['PROJECT_POLICY', 'OPEN']])(
    'rejects %s=%s', (name, value) => {
      expect(() => parseEnv({ ...valid, [name]: value })).toThrow(name);
    });
});

describe('notification environment', () => {
  it('accepts all five NOTIFY_KIND values', () => {
    expect(parseEnv({ ...valid, NOTIFY_KIND: 'none' }).NOTIFY_KIND).toBe('none');
    for (const kind of ['ntfy', 'discord', 'slack'] as const) {
      expect(parseEnv({
        ...valid,
        NOTIFY_KIND: kind,
        NOTIFY_URL: 'http://127.0.0.1:9999/hook',
      }).NOTIFY_KIND).toBe(kind);
    }
    expect(parseEnv({
      ...valid,
      NOTIFY_KIND: 'telegram',
      NOTIFY_TELEGRAM_TOKEN: 'token-value',
      NOTIFY_TELEGRAM_CHAT_ID: 'chat-value',
    }).NOTIFY_KIND).toBe('telegram');
  });

  it.each(['ntfy', 'discord', 'slack'] as const)(
    'refuses to start without NOTIFY_URL for %s and names it',
    (kind) => {
      expect(() => parseEnv({ ...valid, NOTIFY_KIND: kind })).toThrow(
        `NOTIFY_URL: is required when NOTIFY_KIND=${kind}`,
      );
      expect(() => parseEnv({ ...valid, NOTIFY_KIND: kind, NOTIFY_URL: '   ' })).toThrow(
        `NOTIFY_URL: is required when NOTIFY_KIND=${kind}`,
      );
      expect(() => parseEnv({ ...valid, NOTIFY_KIND: kind, NOTIFY_URL: 'not-a-url' })).toThrow(
        'NOTIFY_URL: must be an http(s) URL',
      );
    },
  );

  it('refuses to start without both telegram variables and names both', () => {
    expect(() => parseEnv({ ...valid, NOTIFY_KIND: 'telegram' })).toThrow(
      /NOTIFY_TELEGRAM_TOKEN[^]*NOTIFY_TELEGRAM_CHAT_ID/,
    );
    expect(() => parseEnv({
      ...valid,
      NOTIFY_KIND: 'telegram',
      NOTIFY_TELEGRAM_TOKEN: '   ',
      NOTIFY_TELEGRAM_CHAT_ID: '123',
    })).toThrow('NOTIFY_TELEGRAM_TOKEN: is required when NOTIFY_KIND=telegram');
    expect(() => parseEnv({
      ...valid,
      NOTIFY_KIND: 'telegram',
      NOTIFY_TELEGRAM_TOKEN: 'token-value',
      NOTIFY_TELEGRAM_CHAT_ID: '',
    })).toThrow('NOTIFY_TELEGRAM_CHAT_ID: is required when NOTIFY_KIND=telegram');
  });

  it('does not print the URL or telegram token when validation fails', () => {
    const secretUrl = 'ftp://secret-host.invalid/hook?token=url-token-secret';
    let message = '';
    try {
      parseEnv({ ...valid, NOTIFY_KIND: 'ntfy', NOTIFY_URL: secretUrl });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('NOTIFY_URL');
    expect(message).not.toContain(secretUrl);
    expect(message).not.toContain('url-token-secret');

    const telegramToken = 'telegram-token-secret';
    let telegramMessage = '';
    try {
      parseEnv({
        ...valid,
        NOTIFY_KIND: 'telegram',
        NOTIFY_TELEGRAM_TOKEN: telegramToken,
        NOTIFY_TELEGRAM_CHAT_ID: '',
      });
    } catch (error) {
      telegramMessage = (error as Error).message;
    }
    expect(telegramMessage).not.toContain(telegramToken);
  });
});

describe('parseDatabaseUrl', () => {
  it('only requires DATABASE_URL', () => {
    expect(parseDatabaseUrl({ DATABASE_URL: 'file:/data/opendolphin.db' })).toBe('file:/data/opendolphin.db');
  });

  it.each([{}, { DATABASE_URL: 'postgres://localhost/db' }])('rejects %j naming DATABASE_URL', (source) => {
    expect(() => parseDatabaseUrl(source)).toThrow('DATABASE_URL');
  });
});

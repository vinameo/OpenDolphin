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

describe('parseDatabaseUrl', () => {
  it('only requires DATABASE_URL', () => {
    expect(parseDatabaseUrl({ DATABASE_URL: 'file:/data/opendolphin.db' })).toBe('file:/data/opendolphin.db');
  });

  it.each([{}, { DATABASE_URL: 'postgres://localhost/db' }])('rejects %j naming DATABASE_URL', (source) => {
    expect(() => parseDatabaseUrl(source)).toThrow('DATABASE_URL');
  });
});

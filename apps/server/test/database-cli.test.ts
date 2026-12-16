import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { projectIdentity } from '../src/projects/normalize-repo-url.js';
import { createTempDatabase, type TempDatabase } from './helpers/multi-process.js';

let temp: TempDatabase;

beforeEach(() => {
  temp = createTempDatabase();
});

afterEach(() => {
  temp.cleanup();
});

function invoke(argv: string[], stdin = '') {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = runCli(argv, {
    env: { DATABASE_URL: temp.url },
    stdin: Readable.from([stdin]),
    stdout: { write: (text: string) => stdout.push(text) },
    stderr: { write: (text: string) => stderr.push(text) },
  });
  return result.then((code) => ({ code, stdout: stdout.join(''), stderr: stderr.join('') }));
}

describe('user:set', () => {
  it('asks for a password, stores an argon2id hash, and changes it on a second run', async () => {
    const first = await invoke(['user:set', 'admin'], 'first-password-123\n');
    expect(first.code).toBe(0);
    expect(first.stderr).toContain('Password:');
    expect(first.stdout + first.stderr).not.toContain('first-password-123');

    const db = createPrismaClient(temp.url);
    try {
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      expect(user.passwordHash.startsWith('$argon2id$')).toBe(true);
      expect(await argon2.verify(user.passwordHash, 'first-password-123')).toBe(true);

      const client = await db.oAuthClient.create({
        data: { name: 'agent', redirectUris: ['https://example.com/callback'] },
      });
      await db.oAuthGrant.create({
        data: { userId: user.id, clientId: client.id, role: 'WORKER', resource: 'https://host/worker/mcp' },
      });

      const second = await invoke(['user:set', 'admin'], 'second-password-456\n');
      expect(second.code).toBe(0);

      const updated = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      expect(updated.id).toBe(user.id);
      expect(await argon2.verify(updated.passwordHash, 'first-password-123')).toBe(false);
      expect(await argon2.verify(updated.passwordHash, 'second-password-456')).toBe(true);
      const grants = await db.oAuthGrant.findMany({ where: { userId: user.id } });
      expect(grants).not.toHaveLength(0);
      expect(grants.every((grant) => grant.revokedAt !== null)).toBe(true);
    } finally {
      await db.$disconnect();
    }
  });

  it('rejects a password shorter than 12 characters', async () => {
    const result = await invoke(['user:set', 'admin'], 'short\n');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('at least 12');
    expect(result.stderr).not.toContain('short');
    const db = createPrismaClient(temp.url);
    try {
      expect(await db.user.count()).toBe(0);
    } finally {
      await db.$disconnect();
    }
  });
});

describe('grant commands', () => {
  it('lists grants and revokes one by id', async () => {
    const db = createPrismaClient(temp.url);
    let grantId: string;
    try {
      const user = await db.user.create({
        data: { username: 'admin', passwordHash: 'not-used-by-this-test' },
      });
      const client = await db.oAuthClient.create({
        data: { name: 'Antigravity', redirectUris: ['https://antigravity.google/oauth-callback'] },
      });
      const grant = await db.oAuthGrant.create({
        data: {
          userId: user.id,
          clientId: client.id,
          role: 'WORKER',
          resource: 'https://dolphin.example/worker/mcp',
        },
      });
      grantId = grant.id;
    } finally {
      await db.$disconnect();
    }

    const list = await invoke(['grant:list']);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(grantId);
    expect(list.stdout).toContain('admin');
    expect(list.stdout).toContain('WORKER');
    expect(list.stdout).toContain('active');

    const revoke = await invoke(['grant:revoke', grantId]);
    expect(revoke.code).toBe(0);
    expect(revoke.stdout).toContain(grantId);

    const dbAfter = createPrismaClient(temp.url);
    try {
      const grant = await dbAfter.oAuthGrant.findUniqueOrThrow({ where: { id: grantId } });
      expect(grant.revokedAt).not.toBeNull();
    } finally {
      await dbAfter.$disconnect();
    }

    const listAfter = await invoke(['grant:list']);
    expect(listAfter.code).toBe(0);
    expect(listAfter.stdout).toContain('revoked');
  });

  it('reports a clear error for an unknown grant id', async () => {
    const result = await invoke(['grant:revoke', 'no-such-grant']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Grant not found');
  });
});

describe('project:add', () => {
  it('maps four ways of writing one repo URL to one project without keeping the token', async () => {
    const variants = [
      'git@github.com:Org/Demo.git',
      'https://user:secret-token@github.com/org/demo',
      'ssh://git@github.com/org/demo/',
      'https://github.com:443/Org/Demo.git/',
    ];
    const output: string[] = [];
    for (const variant of variants) {
      const result = await invoke(['project:add', variant, '--base', 'production', '--merge', 'develop']);
      expect(result.code).toBe(0);
      output.push(result.stdout + result.stderr);
    }
    expect(output.join('')).not.toContain('secret-token');

    const db = createPrismaClient(temp.url);
    try {
      const projects = await db.project.findMany();
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        normalizedRepo: 'github.com/org/demo',
        baseBranch: 'production',
        mergeBranch: 'develop',
      });
    } finally {
      await db.$disconnect();
    }

    for (const name of readdirSync(temp.directory)) {
      if (!name.startsWith('test.db')) continue;
      expect(readFileSync(path.join(temp.directory, name)).toString('latin1')).not.toContain('secret-token');
    }
  });

  it('adds two repos with the same path on different hosts as two projects', async () => {
    const github = await invoke([
      'project:add', 'https://github.com/org/demo', '--base', 'production', '--merge', 'develop',
    ]);
    expect(github.code).toBe(0);
    const selfHosted = await invoke([
      'project:add', 'ssh://git@git.example.com:2222/org/demo', '--base', 'production', '--merge', 'develop',
    ]);
    expect(selfHosted.code).toBe(0);

    const db = createPrismaClient(temp.url);
    try {
      const projects = await db.project.findMany();
      expect(projects).toHaveLength(2);
      expect(projects.map((project) => project.normalizedRepo).sort()).toEqual([
        'git.example.com:2222/org/demo',
        'github.com/org/demo',
      ]);
      expect(new Set(projects.map((project) => project.slug)).size).toBe(2);
    } finally {
      await db.$disconnect();
    }
  });

  it('prints a clear error when the generated slug already belongs to another repo', async () => {
    const { slug } = projectIdentity('github.com/org/demo');
    const db = createPrismaClient(temp.url);
    try {
      await db.project.create({
        data: {
          slug,
          name: 'other',
          normalizedRepo: 'github.com/org/other',
          baseBranch: 'production',
          mergeBranch: 'develop',
        },
      });
    } finally {
      await db.$disconnect();
    }

    const result = await invoke([
      'project:add', 'https://github.com/org/demo', '--base', 'production', '--merge', 'develop',
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('already exists');
    expect(result.stderr).not.toContain('PrismaClientKnownRequestError');
    expect(result.stderr).not.toContain('P2002');
  });
});

describe('db:backup', () => {
  it('writes an openable backup while a connection has uncheckpointed WAL data', async () => {
    const db = createPrismaClient(temp.url);
    try {
      await db.$queryRawUnsafe('PRAGMA journal_mode = WAL');
      await db.project.create({
        data: {
          slug: 'org-demo',
          name: 'demo',
          normalizedRepo: 'github.com/org/demo',
          baseBranch: 'production',
          mergeBranch: 'develop',
        },
      });

      const result = await invoke(['db:backup']);
      expect(result.code).toBe(0);
      const match = /\/backup\/[^\s]+\.db/.exec(result.stdout);
      expect(match).not.toBeNull();
      const backupPath = path.join(temp.directory, match![0]);
      expect(path.dirname(backupPath)).toBe(path.join(temp.directory, 'backup'));

      const backup = new Database(backupPath, { readonly: true });
      try {
        expect(backup.prepare('SELECT count(*) AS count FROM Project').get()).toEqual({ count: 1 });
      } finally {
        backup.close();
      }
    } finally {
      await db.$disconnect();
    }
  });
});

describe('migrations', () => {
  it('create every table from the reference schema', () => {
    const db = new Database(temp.file, { readonly: true });
    try {
      const names = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => (row as { name: string }).name);
      for (const table of [
        'User', 'OAuthClient', 'OAuthRequest', 'OAuthGrant', 'RefreshToken',
        'Project', 'AgentInstance', 'ChangeSession', 'SessionEvent',
      ]) {
        expect(names).toContain(table);
      }
    } finally {
      db.close();
    }
  });
});

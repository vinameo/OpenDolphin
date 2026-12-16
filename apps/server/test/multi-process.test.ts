import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTempDatabase, runProcesses, type TempDatabase } from './helpers/multi-process.js';

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/sqlite-writer.mjs');

let temp: TempDatabase;

beforeEach(() => {
  temp = createTempDatabase();
});

afterEach(() => {
  temp.cleanup();
});

it('runs several processes that write to the same temporary SQLite file', async () => {
  const setup = new Database(temp.file, { timeout: 5000 });
  try {
    setup.pragma('journal_mode = WAL');
    setup.exec('CREATE TABLE probe (id TEXT PRIMARY KEY, pid INTEGER NOT NULL, n INTEGER NOT NULL)');
  } finally {
    setup.close();
  }

  const inputs = Array.from({ length: 4 }, () => ({ rows: 25 }));
  const results = await runProcesses<{ rows: number }, { pid: number; inserted: number }>({
    script: fixture,
    inputs,
    env: { DATABASE_URL: temp.url },
  });

  expect(results).toHaveLength(4);
  expect(new Set(results.map((result) => result.output.pid)).size).toBe(4);
  expect(results.every((result) => result.output.inserted === 25)).toBe(true);

  const db = new Database(temp.file, { readonly: true });
  try {
    expect(db.prepare('SELECT count(*) AS count FROM probe').get()).toEqual({ count: 100 });
    expect(db.prepare('SELECT count(DISTINCT pid) AS count FROM probe').get()).toEqual({ count: 4 });
  } finally {
    db.close();
  }
});

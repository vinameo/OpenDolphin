import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export function databaseFilePath(databaseUrl: string): string {
  const withoutScheme = databaseUrl.startsWith('file:') ? databaseUrl.slice('file:'.length) : databaseUrl;
  const rawPath = withoutScheme.split('?')[0] ?? '';
  if (!rawPath || rawPath === ':memory:') {
    throw new Error('db:backup needs a SQLite file, not an in-memory database');
  }
  return path.resolve(rawPath);
}

export function backupDatabase(databaseUrl: string, now = new Date()): string {
  const source = databaseFilePath(databaseUrl);
  const backupDir = path.join(path.dirname(source), 'backup');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  chmodSync(backupDir, 0o700);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const destination = path.join(backupDir, `${stamp}.db`);

  const db = new Database(source, { timeout: 5000 });
  try {
    db.pragma('busy_timeout = 5000');
    // VACUUM INTO reads a consistent snapshot, including pages still in the -wal file.
    db.prepare('VACUUM INTO ?').run(destination);
  } finally {
    db.close();
  }
  chmodSync(destination, 0o600);
  return destination;
}

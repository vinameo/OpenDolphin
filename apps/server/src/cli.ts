import { pathToFileURL } from 'node:url';
import argon2 from 'argon2';
import {
  finishGrantRevocation,
  revokeGrantWithEffects,
  type GrantRevocationHooks,
} from './auth/grant-revocation.js';
import { parseDatabaseUrl } from './config/env.js';
import { releaseChangeSession } from './coordinator/session.service.js';
import { createPrismaClient } from './prisma/client.js';
import { Prisma } from './generated/prisma/client.js';
import { backupDatabase } from './prisma/backup.js';
import { normalizeRepoUrl, projectIdentity } from './projects/normalize-repo-url.js';

export interface CliIo {
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export class CliError extends Error {}

function readFirstLine(input: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        cleanup();
        resolve(buffer.slice(0, newline).replace(/\r$/, ''));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buffer.replace(/\r$/, ''));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
  });
}

function readPasswordTty(input: NodeJS.ReadStream, stderr: CliIo['stderr']): Promise<string> {
  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw ?? false;
    let value = '';
    const cleanup = () => {
      input.off('data', onData);
      input.setRawMode?.(wasRaw);
      input.pause();
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          cleanup();
          reject(new CliError('Aborted'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    stderr.write('Password: ');
    input.setEncoding('utf8');
    input.setRawMode?.(true);
    input.resume();
    input.on('data', onData);
  });
}

async function readPassword(input: NodeJS.ReadableStream, stderr: CliIo['stderr']): Promise<string> {
  if ('isTTY' in input && input.isTTY === true) {
    return readPasswordTty(input as NodeJS.ReadStream, stderr);
  }
  stderr.write('Password: ');
  const password = await readFirstLine(input);
  stderr.write('\n');
  return password;
}

const USERNAME_CLI_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,100}$/;

function sanitizeTerminalField(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

function cliRevocationHooks(io: CliIo): GrantRevocationHooks {
  return {
    onError: (message, error) => {
      const detail = error instanceof Error ? error.message : String(error);
      io.stderr.write(`${sanitizeTerminalField(message)}: ${sanitizeTerminalField(detail)}\n`);
    },
  };
}

async function setUser(io: CliIo, args: string[]): Promise<void> {
  const username = args[0]?.trim() ?? '';
  if (!USERNAME_CLI_PATTERN.test(username)) throw new CliError('Usage: user:set <username>');

  const password = await readPassword(io.stdin, io.stderr);
  if (password.length < 12) throw new CliError('Password must be at least 12 characters');
  if (password.length > 256) throw new CliError('Password must be at most 256 characters');
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });

  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const existing = await db.user.findUnique({ where: { username } });
    if (existing) {
      await db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: existing.id }, data: { passwordHash } });
        await tx.oAuthGrant.updateMany({
          where: { userId: existing.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.adminSession.deleteMany({ where: { userId: existing.id } });
      });
      const grants = await db.oAuthGrant.findMany({
        where: { userId: existing.id },
        select: { id: true },
      });
      const hooks = cliRevocationHooks(io);
      for (const grant of grants) {
        await finishGrantRevocation(db, grant.id, hooks);
      }
      io.stdout.write(`Updated password for ${username}; all grants revoked and admin sessions cleared\n`);
    } else {
      await db.user.create({ data: { username, passwordHash } });
      io.stdout.write(`Created user ${username}\n`);
    }
  } finally {
    await db.$disconnect();
  }
}

function parseProjectOptions(args: string[]): { baseBranch: string; mergeBranch: string } {
  let baseBranch: string | undefined;
  let mergeBranch: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === '--base') {
      baseBranch = value;
      i++;
    } else if (flag === '--merge') {
      mergeBranch = value;
      i++;
    } else {
      throw new CliError('Usage: project:add <repo-url> --base <branch> --merge <branch>');
    }
  }
  if (!baseBranch || !mergeBranch) {
    throw new CliError('Usage: project:add <repo-url> --base <branch> --merge <branch>');
  }
  return { baseBranch, mergeBranch };
}

async function addProject(io: CliIo, args: string[]): Promise<void> {
  const [repoUrl, ...rest] = args;
  if (!repoUrl) throw new CliError('Usage: project:add <repo-url> --base <branch> --merge <branch>');
  const { baseBranch, mergeBranch } = parseProjectOptions(rest);
  const normalizedRepo = normalizeRepoUrl(repoUrl);
  const { slug, name } = projectIdentity(normalizedRepo);

  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const project = await db.project.upsert({
      where: { normalizedRepo },
      create: { slug, name, normalizedRepo, baseBranch, mergeBranch },
      update: { baseBranch, mergeBranch },
    });
    io.stdout.write(
      `Project ${project.slug}: ${project.normalizedRepo} (base ${project.baseBranch}, merge ${project.mergeBranch})\n`,
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const target = String(error.meta?.target ?? '');
      if (target.includes('slug')) {
        throw new CliError(`Project slug "${slug}" already exists for another repository`);
      }
      if (target.includes('normalizedRepo')) {
        throw new CliError(`Project for ${normalizedRepo} already exists`);
      }
      throw new CliError(`Project already exists (slug ${slug}, repository ${normalizedRepo})`);
    }
    throw error;
  } finally {
    await db.$disconnect();
  }
}

async function listGrants(io: CliIo, args: string[]): Promise<void> {
  if (args.length > 0) throw new CliError('Usage: grant:list');
  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const grants = await db.oAuthGrant.findMany({
      include: { user: true, client: true },
      orderBy: { createdAt: 'asc' },
    });
    for (const grant of grants) {
      const status = grant.revokedAt ? `revoked ${grant.revokedAt.toISOString()}` : 'active';
      io.stdout.write(
        `${grant.id}\t${sanitizeTerminalField(grant.user.username)}\t${sanitizeTerminalField(grant.client.name)}\t${grant.role}\t${sanitizeTerminalField(grant.resource)}\t${status}\n`,
      );
    }
  } finally {
    await db.$disconnect();
  }
}

async function revokeGrant(io: CliIo, args: string[]): Promise<void> {
  const [grantId, ...rest] = args;
  if (!grantId || rest.length > 0) throw new CliError('Usage: grant:revoke <grant-id>');
  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const grant = await db.oAuthGrant.findUnique({ where: { id: grantId } });
    if (!grant) throw new CliError(`Grant not found: ${grantId}`);
    const result = await revokeGrantWithEffects(db, grantId, cliRevocationHooks(io));
    if (!result) throw new CliError(`Grant not found: ${grantId}`);
    if (result.alreadyRevoked) {
      io.stdout.write(`Grant ${grantId} is already revoked\n`);
      return;
    }
    io.stdout.write(`Revoked grant ${grantId}\n`);
  } finally {
    await db.$disconnect();
  }
}

async function listSessions(io: CliIo, args: string[]): Promise<void> {
  let projectSlug: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === '--project' && value && !value.startsWith('--')) {
      projectSlug = value;
      i++;
    } else {
      throw new CliError('Usage: session:list [--project <slug>]');
    }
  }

  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const sessions = await db.changeSession.findMany({
      where: {
        state: { notIn: ['DONE', 'DROPPED'] },
        ...(projectSlug ? { project: { slug: projectSlug } } : {}),
      },
      include: { project: true, holder: true },
      orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
    });
    for (const session of sessions) {
      const holder = session.holder
        ? `${session.holder.id} ${sanitizeTerminalField(session.holder.hostname)} ${sanitizeTerminalField(session.holder.workspace)}`
        : '-';
      const lastSeen = session.holder ? session.holder.lastSeenAt.toISOString() : '-';
      const lease = session.leaseExpiresAt ? session.leaseExpiresAt.toISOString() : '-';
      io.stdout.write(
        `${sanitizeTerminalField(session.project.slug)}\t${sanitizeTerminalField(session.changeName)}\t${session.state}\tround=${session.round}\tholder=${holder}\tlastSeen=${lastSeen}\tlease=${lease}\n`,
      );
    }
  } finally {
    await db.$disconnect();
  }
}

async function releaseSession(io: CliIo, args: string[]): Promise<void> {
  const [projectSlug, changeName, ...rest] = args;
  if (!projectSlug || !changeName || rest.length > 0) {
    throw new CliError('Usage: session:release <slug> <change>');
  }
  const db = createPrismaClient(parseDatabaseUrl(io.env));
  try {
    const project = await db.project.findUnique({ where: { slug: projectSlug } });
    if (!project) throw new CliError(`Project not found: ${projectSlug}`);
    const session = await db.changeSession.findUnique({
      where: { projectId_changeName: { projectId: project.id, changeName } },
    });
    if (!session) throw new CliError(`Session not found: ${projectSlug} ${changeName}`);
    const outcome = await releaseChangeSession(db, session.id, null);
    if (!outcome.ok) {
      throw new CliError(
        `Cannot release ${changeName}: ${outcome.code}${outcome.currentState ? ` (${outcome.currentState})` : ''}`,
      );
    }
    io.stdout.write(`Released ${projectSlug} ${changeName} to ${outcome.session.state}\n`);
  } finally {
    await db.$disconnect();
  }
}

async function backup(io: CliIo): Promise<void> {
  const destination = backupDatabase(parseDatabaseUrl(io.env));
  io.stdout.write(`Backup written to ${destination}\n`);
}

export async function runCli(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const resolved: CliIo = {
    env: io.env ?? process.env,
    stdin: io.stdin ?? process.stdin,
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
  };
  const [command, ...args] = argv;
  try {
    if (command === 'user:set') await setUser(resolved, args);
    else if (command === 'project:add') await addProject(resolved, args);
    else if (command === 'session:list') await listSessions(resolved, args);
    else if (command === 'session:release') await releaseSession(resolved, args);
    else if (command === 'grant:list') await listGrants(resolved, args);
    else if (command === 'grant:revoke') await revokeGrant(resolved, args);
    else if (command === 'db:backup') {
      if (args.length > 0) throw new CliError('Usage: db:backup');
      await backup(resolved);
    } else {
      throw new CliError(
        'Usage: cli.js <user:set <username> | project:add <repo-url> --base <branch> --merge <branch> | session:list [--project <slug>] | session:release <slug> <change> | grant:list | grant:revoke <grant-id> | db:backup>',
      );
    }
    return 0;
  } catch (error) {
    resolved.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}

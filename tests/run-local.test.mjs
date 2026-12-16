// Checks run-local.sh against a temporary env file, Compose project and port.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

const PORT = process.env.TEST_RUN_LOCAL_PORT ?? '18788';
const PROJECT = 'opendolphin-run-local-test';
const base = `http://localhost:${PORT}`;
const cwd = new URL('..', import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), 'opendolphin-run-local-'));
const envFile = join(tmp, '.env');
const script = join(cwd, 'run-local.sh');

const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  COMPOSE_PROJECT_NAME: PROJECT,
  ENV_FILE: envFile,
  APP_PORT: PORT,
  PUBLIC_BASE_URL: base,
};
const composeEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROJECT_NAME: PROJECT,
  APP_PORT: PORT,
  PUBLIC_BASE_URL: base,
  JWT_SECRET: 'probe-secret-not-used-by-containers-0123456789abcdef',
};
const run = (...args) => spawnSync(script, args, { cwd, env, encoding: 'utf8', timeout: 600_000 });
const docker = (...args) => execFileSync('docker', args, {
  cwd, env: composeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
const cleanup = () => spawnSync('docker', ['compose', '-p', PROJECT, 'down', '--volumes', '--remove-orphans'], {
  cwd, env: composeEnv, encoding: 'utf8', timeout: 120_000,
});
const secretFromEnv = () => {
  const match = /^JWT_SECRET=(\S*)$/m.exec(readFileSync(envFile, 'utf8'));
  assert.ok(match, 'JWT_SECRET line is missing');
  return match[1];
};

before(() => {
  cleanup();
}, { timeout: 120_000 });

after(() => {
  cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

test('checks docker, docker compose and the daemon with clear errors', () => {
  const bash = execFileSync('which', ['bash'], { encoding: 'utf8' }).trim();
  const binDir = join(tmp, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  symlinkSync(bash, join(binDir, 'bash'));
  const fakeEnv = { PATH: binDir, HOME: process.env.HOME, ENV_FILE: join(tmp, 'never-created.env') };

  const missingDocker = spawnSync(script, ['up', '--no-prompt'], { cwd, env: fakeEnv, encoding: 'utf8' });
  assert.notEqual(missingDocker.status, 0);
  assert.match(missingDocker.stderr, /docker/i);

  const fakeDocker = join(binDir, 'docker');
  writeFileSync(fakeDocker, '#!/bin/sh\nexit 1\n');
  chmodSync(fakeDocker, 0o755);
  const missingCompose = spawnSync(script, ['up', '--no-prompt'], { cwd, env: fakeEnv, encoding: 'utf8' });
  assert.notEqual(missingCompose.status, 0);
  assert.match(missingCompose.stderr, /docker compose/i);

  writeFileSync(fakeDocker, '#!/bin/sh\nif [ "$1" = "compose" ] && [ "$2" = "version" ]; then exit 0; fi\nexit 1\n');
  chmodSync(fakeDocker, 0o755);
  const stoppedDaemon = spawnSync(script, ['up', '--no-prompt'], { cwd, env: fakeEnv, encoding: 'utf8' });
  assert.notEqual(stoppedDaemon.status, 0);
  assert.match(stoppedDaemon.stderr, /daemon/i);
});

test('supports help and the status, logs, stop and down subcommands', () => {
  const help = run('help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /down \[--volumes\]/);

  const binDir = join(tmp, 'fake-bin-subcommands');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(tmp, 'docker-args.log');
  writeFileSync(join(binDir, 'docker'), `#!/bin/sh
if [ "$1" = "compose" ] && [ "$2" = "version" ]; then exit 0; fi
if [ "$1" = "info" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$ARGS_LOG"
exit 0
`);
  chmodSync(join(binDir, 'docker'), 0o755);
  const fakeEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: process.env.HOME,
    ENV_FILE: join(tmp, 'subcommands.env'),
    ARGS_LOG: logFile,
  };
  const call = (...args) => spawnSync(script, args, { cwd, env: fakeEnv, encoding: 'utf8' });
  for (const args of [['status'], ['logs'], ['stop'], ['down'], ['down', '--volumes']]) {
    const result = call(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.ok(lines.some((line) => line.endsWith(' ps')));
  assert.ok(lines.some((line) => line.includes(' logs -f')));
  assert.ok(lines.some((line) => line.endsWith(' stop')));
  assert.ok(lines.some((line) => line.endsWith('down')));
  assert.ok(lines.some((line) => line.endsWith('down --volumes')));
});

test('default command asks user:set on a tty when the database has no users', () => {
  const binDir = join(tmp, 'fake-bin-tty');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(tmp, 'docker-tty.log');
  writeFileSync(join(binDir, 'docker'), `#!/bin/sh
if [ "$1" = "compose" ] && [ "$2" = "version" ]; then exit 0; fi
if [ "$1" = "info" ]; then exit 0; fi
printf '%s\\n' "$*" >> "$ARGS_LOG"
case "$*" in
  *--input-type=module*) printf '0\\n' ;;
esac
exit 0
`);
  writeFileSync(join(binDir, 'curl'), '#!/bin/sh\nprintf 200\n');
  chmodSync(join(binDir, 'docker'), 0o755);
  chmodSync(join(binDir, 'curl'), 0o755);
  const ptyEnv = {
    ...env,
    PATH: `${binDir}:${process.env.PATH}`,
    ENV_FILE: join(tmp, 'tty.env'),
    ARGS_LOG: logFile,
  };
  const ptyScript = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execve(sys.argv[1], [sys.argv[1]], os.environ)
out = b""
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const result = spawnSync('python3', ['-c', ptyScript, script], { cwd, env: ptyEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.ok(lines.some((line) => line.includes('exec server node dist/cli.js user:set admin')), lines.join('\n'));
  assert.ok(!lines.some((line) => line.includes('exec -T server node dist/cli.js user:set admin')));
});

test('creates .env with 0600, no secret leak, healthy stack, keeps secret on rerun and down --volumes cleans up', () => {
  const first = run('up', '--no-prompt');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const secret = secretFromEnv();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.ok(!(first.stdout + first.stderr).includes(secret), 'JWT_SECRET leaked to output');
  const contents = readFileSync(envFile, 'utf8');
  assert.match(contents, /^PUBLIC_BASE_URL=/m);
  assert.match(contents, /^LEASE_MINUTES=120$/m);
  assert.match(first.stdout, /dolphin-worker/);
  assert.match(first.stdout, /dolphin-reviewer/);
  assert.match(first.stdout, new RegExp(`${base}/worker/mcp`));
  assert.match(first.stdout, new RegExp(`${base}/reviewer/mcp`));
  assert.match(first.stdout, /user:set admin/);

  const status = run('status');
  assert.equal(status.status, 0, status.stdout + status.stderr);
  const healthy = status.stdout.split('\n').filter((line) => line.includes('healthy'));
  assert.ok(healthy.some((line) => line.includes('server')), status.stdout);
  assert.ok(healthy.some((line) => line.includes('web')), status.stdout);
  assert.equal((first.stdout.match(/dolphin-worker/g) ?? []).length, 1);

  docker('compose', '-p', PROJECT, 'exec', '-T', 'server', 'sh', '-c', 'printf kept > /data/probe');

  const second = run('up', '--no-prompt');
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(secretFromEnv(), secret, 'JWT_SECRET changed on second run');
  assert.equal(readFileSync(envFile, 'utf8'), contents, '.env changed on second run');
  assert.equal(
    docker('compose', '-p', PROJECT, 'exec', '-T', 'server', 'cat', '/data/probe'),
    'kept',
  );

  writeFileSync(envFile, contents.replace(/^JWT_SECRET=.*$/m, 'JWT_SECRET=') + 'EXTRA_KEEP=yes\n');
  const third = run('up', '--no-prompt');
  assert.equal(third.status, 0, third.stdout + third.stderr);
  const refilled = readFileSync(envFile, 'utf8');
  const refilledSecret = secretFromEnv();
  assert.match(refilledSecret, /^[0-9a-f]{64}$/);
  assert.notEqual(refilledSecret, secret);
  assert.ok(!(third.stdout + third.stderr).includes(refilledSecret), 'new JWT_SECRET leaked to output');
  assert.match(refilled, /^EXTRA_KEEP=yes$/m);
  assert.match(refilled, /^LEASE_MINUTES=120$/m);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);

  const stopped = run('down');
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.ok(docker('volume', 'inspect', `${PROJECT}_data`).includes(`${PROJECT}_data`));

  const cleaned = run('down', '--volumes');
  assert.equal(cleaned.status, 0, cleaned.stdout + cleaned.stderr);
  const volumeCheck = spawnSync('docker', ['volume', 'inspect', `${PROJECT}_data`], { encoding: 'utf8' });
  assert.notEqual(volumeCheck.status, 0, 'volume still exists after down --volumes');
});

// Builds and runs the real Compose stack under its own project name and port, then removes it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

const PORT = process.env.TEST_COMPOSE_PORT ?? '18787';
const base = `http://localhost:${PORT}`;
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  COMPOSE_PROJECT_NAME: 'opendolphin-test', COMPOSE_DISABLE_ENV_FILE: '1',
  APP_PORT: PORT, PUBLIC_BASE_URL: base, JWT_SECRET: randomBytes(32).toString('hex'),
};
const cwd = new URL('..', import.meta.url).pathname;
const docker = (...args) => execFileSync('docker', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const compose = (...args) => docker('compose', ...args);
const status = async (path, init) => (await fetch(base + path, init)).status;

before(() => {
  compose('down', '--volumes', '--remove-orphans');
  compose('up', '--detach', '--build', '--wait');
}, { timeout: 600_000 });
after(() => { compose('down', '--volumes', '--remove-orphans', '--rmi', 'local'); });

test('both containers are healthy', () => {
  const rows = compose('ps', '--format', '{{.Service}} {{.Health}}').trim().split('\n').sort();
  assert.deepEqual(rows, ['server healthy', 'web healthy']);
});

test('pages go to the web app, cannot be framed and carry security headers', async () => {
  for (const path of ['/connect/login?req_id=x', '/connect/consent?req_id=x']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<div id="root">/);
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.doesNotMatch(response.headers.get('server') ?? '', /nginx\//i);
  }
  const health = await fetch(base + '/healthz');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
});

test('API paths go to NestJS', async () => {
  assert.equal(await status('/healthz'), 200);
  for (const path of ['/oauth/unknown', '/.well-known/unknown', '/api/unknown', '/worker/mcp', '/reviewer/mcp']) {
    const body = await (await fetch(base + path)).text();
    assert.doesNotMatch(body, /<html/i, path);
    assert.ok(JSON.parse(body), path);
  }
});

test('the server runs as node, owns /data and has no git', () => {
  assert.equal(compose('exec', '-T', 'server', 'whoami').trim(), 'node');
  compose('exec', '-T', 'server', 'sh', '-c', 'touch /data/probe && rm /data/probe');
  compose('exec', '-T', 'server', 'sh', '-c', '! command -v git && ! command -v ssh');
});

test('a fresh named volume gets every table from the first migration', () => {
  const script = `import Database from 'better-sqlite3';
const db = new Database('/data/opendolphin.db', { readonly: true });
console.log(JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)));`;
  const tables = JSON.parse(compose('exec', '-T', 'server', 'node', '--input-type=module', '-e', script).trim());
  for (const table of [
    'User', 'OAuthClient', 'OAuthRequest', 'OAuthGrant', 'RefreshToken',
    'Project', 'AgentInstance', 'ChangeSession', 'SessionEvent',
  ]) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
});

test('db:backup writes an openable file while the server runs', () => {
  const output = compose('exec', '-T', 'server', 'node', 'dist/cli.js', 'db:backup');
  const file = /\/data\/backup\/[^\s]+\.db/.exec(output)?.[0];
  assert.ok(file, output);
  const script = `import Database from 'better-sqlite3';
const db = new Database(${JSON.stringify(file)}, { readonly: true });
console.log(db.prepare("SELECT count(*) AS count FROM sqlite_master").get().count > 0 ? 'ok' : 'empty');`;
  assert.equal(compose('exec', '-T', 'server', 'node', '--input-type=module', '-e', script).trim(), 'ok');
});

test('wrong configuration stops the server with a clear message', () => {
  const start = (extra) => spawnSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', 'server'],
    { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
  for (const [extra, expected] of [
    [{ JWT_SECRET: '' }, /JWT_SECRET/],
    [{ JWT_SECRET: 'short' }, /JWT_SECRET: must have at least 32/],
    [{ PUBLIC_BASE_URL: 'http://dolphin.example.com' }, /PUBLIC_BASE_URL: must use https/],
  ]) {
    const result = start(extra);
    assert.notEqual(result.status, 0);
    assert.notEqual(result.status, null, 'timed out: the server started');
    assert.match(result.stderr + result.stdout, expected);
  }
});

test('Nginx finds the server again after its container gets another address', async () => {
  const id = compose('ps', '-q', 'server').trim();
  const network = 'opendolphin-test_default';
  const address = () => docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, id).trim();
  const old = address();
  docker('network', 'disconnect', network, id);
  const squatter = docker('run', '-d', '--rm', '--network', network, '--ip', old, 'nginx:stable-alpine').trim();
  try {
    docker('network', 'connect', '--alias', 'server', network, id);
    assert.notEqual(address(), old);
    const deadline = Date.now() + 20_000;
    let last;
    while (Date.now() < deadline && last !== 200) {
      await new Promise((r) => setTimeout(r, 500));
      last = await status('/healthz');
    }
    assert.equal(last, 200);
  } finally {
    docker('rm', '-f', squatter);
  }
});

test('SIGTERM stops the server at once', () => {
  const start = Date.now();
  compose('stop', 'server');
  assert.ok(Date.now() - start < 8_000, `took ${Date.now() - start} ms`);
  const id = compose('ps', '-a', '-q', 'server').trim();
  assert.notEqual(docker('inspect', '-f', '{{.State.ExitCode}}', id).trim(), '137');
});

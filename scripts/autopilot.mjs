#!/usr/bin/env node
// Helper of /autopilot. Keeps long output in a temp folder and prints only what the orchestrator needs.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const issuesDir = path.join(root, 'specs/tickets');
const tmp = path.join(tmpdir(), `autopilot-opendolphin-${createHash('sha1').update(root).digest('hex').slice(0, 8)}`);
const progressLog = path.join(tmp, 'progress.log');
mkdirSync(tmp, { recursive: true });

const [command, ...args] = process.argv.slice(2);
const commands = { init, next, log, parse, verify, status };
if (!Object.hasOwn(commands, command ?? '')) {
  console.error(`Usage: node scripts/autopilot.mjs <command>
  init                       print the temp folder
  next [NN]                  the next ticket an agent can take, or the state of ticket NN
  log <NN> <PHASE> <text>    add a line to the progress log
  parse <file>               digest of an \`opencode run --format json\` output
  verify                     the full gate; prints PASS or the end of the failing step
  status                     tickets by state and the last 15 log lines`);
  process.exit(2);
}
commands[command](...args);

function init() {
  console.log(`TMP_DIR=${tmp}`);
}

function readTickets() {
  return readdirSync(issuesDir).filter((f) => /^\d\d-.*\.md$/.test(f)).sort().map((file) => {
    const text = readFileSync(path.join(issuesDir, file), 'utf8');
    const field = (name) => new RegExp(`^\\*\\*${name}:\\*\\* *(.*)$`, 'm').exec(text)?.[1].trim() ?? '';
    return {
      id: file.slice(0, 2),
      file: path.relative(root, path.join(issuesDir, file)),
      title: /^# \d\d: (.*)$/m.exec(text)?.[1] ?? file,
      status: field('Status'),
      risk: field('Risk') || 'normal',
      blockedBy: [...field('Blocked by').matchAll(/\[(\d\d)\]/g)].map((m) => m[1]),
    };
  });
}

function next(wanted) {
  const tickets = readTickets();
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const openBlockers = (t) => t.blockedBy.filter((id) => byId.get(id)?.status !== 'done');
  const ready = (t) => ['ready-for-agent', 'in-progress'].includes(t.status) && openBlockers(t).length === 0;
  const ticket = wanted ? byId.get(wanted.padStart(2, '0'))
    : tickets.find((t) => t.status === 'in-progress' && ready(t)) ?? tickets.find(ready);
  if (wanted && !ticket) {
    console.error(`No ticket ${wanted}`);
    process.exit(1);
  }
  if (ticket) {
    console.log(`TICKET: ${ticket.id} ${ticket.title}\nFILE: ${ticket.file}\nSTATUS: ${ticket.status}\nRISK: ${ticket.risk}`);
    console.log(`READY: ${ready(ticket) ? 'yes' : `no (${openBlockers(ticket).length ? `waits for ${openBlockers(ticket).join(', ')}` : ticket.status})`}`);
  } else {
    console.log('TICKET: none');
  }
  const human = tickets.filter((t) => t.status === 'ready-for-human' && openBlockers(t).length === 0);
  if (human.length) console.log(`WAITING FOR THE OWNER: ${human.map((t) => `${t.id} ${t.title}`).join('; ')}`);
}

function log(id = '--', phase = 'INFO', ...text) {
  const line = `[${new Date().toLocaleString('sv-SE')}] ${id} | ${phase.padEnd(8)} | ${text.join(' ').replace(/\s+/g, ' ')}\n`;
  appendFileSync(progressLog, line);
  process.stdout.write(line);
}

function status() {
  for (const t of readTickets()) {
    console.log(`${t.id} ${t.status.padEnd(16)} ${t.title}${t.status !== 'done' && t.blockedBy.length ? ` (after ${t.blockedBy.join(', ')})` : ''}`);
  }
  if (existsSync(progressLog)) console.log(`\n${readFileSync(progressLog, 'utf8').trimEnd().split('\n').slice(-15).join('\n')}`);
}

/** Session id, signal and the last message. An unfinished run gives SIGNAL: UNKNOWN or EMPTY. */
function parse(file) {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let session = 'NONE';
  const texts = [];
  const errors = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // a killed run can leave half a line
    }
    if (session === 'NONE' && typeof event.sessionID === 'string') session = event.sessionID;
    if (event.type === 'text' && event.part?.text?.trim()) texts.push(event.part.text.trim());
    if (event.type === 'error') errors.push(JSON.stringify(event.error ?? event).slice(0, 400));
  }
  const last = texts.at(-1) ?? '';
  const signals = [...last.matchAll(/^\W*(?:VERDICT|STATUS):\W*(PASS|FAIL|DONE|QUESTION|BLOCKED)\b/gim)];
  console.log(`SESSION_ID: ${session}`);
  console.log(`SIGNAL: ${signals.at(-1)?.[1].toUpperCase() ?? (last ? 'UNKNOWN' : 'EMPTY')}`);
  if (errors.length) console.log(`ERRORS: ${errors.slice(-3).join(' | ')}`);
  const stderr = file.replace(/\.json$/, '.err');
  if (!last && stderr !== file && existsSync(stderr)) console.log(readFileSync(stderr, 'utf8').trim().split('\n').slice(-15).join('\n'));
  console.log(last.split('\n').slice(-45).join('\n'));
}

function verify() {
  const steps = [
    ['install', 'pnpm install --frozen-lockfile'],
    ['typecheck', 'pnpm typecheck'],
    ['test', 'pnpm test'],
    ['build', 'pnpm build'],
    ['compose', 'pnpm test:compose'],
    ['simulation', 'pnpm simulate:change'],
  ];
  const gateLog = path.join(tmp, 'gate.log');
  writeFileSync(gateLog, '');
  for (const [name, line] of steps) {
    const started = Date.now();
    const before = readFileSync(gateLog, 'utf8').length;
    const fd = openSync(gateLog, 'a');
    const result = spawnSync('bash', ['-c', line], { cwd: root, stdio: ['ignore', fd, fd], env: { ...process.env, CI: '1', NO_COLOR: '1' } });
    closeSync(fd);
    const seconds = Math.round((Date.now() - started) / 1000);
    if (result.status !== 0) {
      console.log(`GATE: FAIL at ${name} (${seconds}s). Full log: ${gateLog}`);
      console.log(readFileSync(gateLog, 'utf8').slice(before).trimEnd().split('\n').slice(-40).join('\n'));
      process.exit(1);
    }
    console.log(`ok ${name} (${seconds}s)`);
  }
  console.log('GATE: PASS');
}

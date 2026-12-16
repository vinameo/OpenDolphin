import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const prismaBin = path.join(serverRoot, 'node_modules', '.bin', 'prisma');

export interface TempDatabase {
  directory: string;
  file: string;
  url: string;
  cleanup(): void;
}

/** Creates a temporary SQLite file with the real migrations applied. */
export function createTempDatabase(): TempDatabase {
  const directory = mkdtempSync(path.join(tmpdir(), 'opendolphin-test-'));
  const file = path.join(directory, 'test.db');
  const url = `file:${file}`;
  const result = spawnSync(prismaBin, ['migrate', 'deploy'], {
    cwd: serverRoot,
    env: { ...process.env, DATABASE_URL: url },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    rmSync(directory, { recursive: true, force: true });
    throw new Error(`prisma migrate deploy failed:\n${result.stdout}\n${result.stderr}`);
  }
  return {
    directory,
    file,
    url,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

export interface MultiProcessOptions<TInput> {
  /** Path to a script that reads one JSON value from stdin and prints JSON to stdout. */
  script: string;
  inputs: TInput[];
  /** Extra environment for every child; DATABASE_URL is usually set here. */
  env?: Record<string, string>;
}

export interface RunsOutput<TInput, TOutput> {
  pid: number | undefined;
  input: TInput;
  output: TOutput;
}

/** Runs one separate Node process per input, all at the same time, and returns their JSON outputs. */
export function runProcesses<TInput = unknown, TOutput = unknown>(
  options: MultiProcessOptions<TInput>,
): Promise<RunsOutput<TInput, TOutput>[]> {
  const tasks = options.inputs.map((input, index) => new Promise<RunsOutput<TInput, TOutput>>((resolve, reject) => {
    const child = spawn(process.execPath, [options.script], {
      cwd: serverRoot,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`worker ${index} exited with ${code}:\n${stderr}`));
        return;
      }
      try {
        resolve({ pid: child.pid, input, output: JSON.parse(stdout) as TOutput });
      } catch (error) {
        reject(new Error(`worker ${index} did not print JSON:\n${stdout}\n${stderr}`, { cause: error }));
      }
    });
    child.stdin.end(JSON.stringify(input));
  }));
  return Promise.all(tasks);
}

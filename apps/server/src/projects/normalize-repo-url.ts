import { createHash } from 'node:crypto';

const DEFAULT_PORTS: Record<string, string> = {
  'http:': '80',
  'https:': '443',
  'ssh:': '22',
  'git:': '9418',
};

const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/;

export class RepoUrlError extends Error {}

function cleanPath(rawPath: string): string {
  let value = rawPath;
  const hashIndex = value.search(/[?#]/);
  if (hashIndex >= 0) value = value.slice(0, hashIndex);
  value = value.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (value.endsWith('.git')) value = value.slice(0, -4);
  value = value.replace(/\/+$/g, '');
  if (!value) throw new RepoUrlError('Invalid repository URL: it has no repository path');
  return value;
}

/**
 * Returns host/owner/repo with no scheme, credentials, default port, .git suffix or trailing slash.
 * The original URL is deliberately never kept, because it may contain a token.
 */
export function normalizeRepoUrl(input: string): string {
  const value = input.trim();
  if (!value || /\s/.test(value)) throw new RepoUrlError('Invalid repository URL');

  let host: string;
  let port = '';
  let rawPath: string;

  if (value.includes('://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new RepoUrlError('Invalid repository URL');
    }
    if (!Object.hasOwn(DEFAULT_PORTS, url.protocol)) {
      throw new RepoUrlError('Invalid repository URL: unsupported scheme');
    }
    host = url.hostname.toLowerCase();
    if (url.port && url.port !== DEFAULT_PORTS[url.protocol]) port = `:${url.port}`;
    rawPath = url.pathname;
  } else {
    const scp = SCP_LIKE.exec(value);
    if (scp) {
      host = scp[1]!.toLowerCase();
      rawPath = scp[2]!;
    } else if (/^[^/]+\/.+/.test(value)) {
      // Allow "github.com/org/repo" too; it is the same URL without a scheme.
      return normalizeRepoUrl(`https://${value}`);
    } else {
      throw new RepoUrlError('Invalid repository URL');
    }
  }

  if (!host || host.includes('/')) throw new RepoUrlError('Invalid repository URL');
  const cleaned = cleanPath(rawPath);
  return `${host}${port}/${cleaned}`;
}

export function projectIdentity(normalizedRepo: string): { slug: string; name: string } {
  const slash = normalizedRepo.indexOf('/');
  const path = slash >= 0 ? normalizedRepo.slice(slash + 1) : normalizedRepo;
  const segments = path.split('/').filter(Boolean);
  const name = segments.at(-1) ?? path;
  const readable = normalizedRepo
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const digest = createHash('sha256').update(normalizedRepo).digest('hex').slice(0, 8);
  const slug = `${readable}-${digest}`;
  if (!name || !slug) throw new RepoUrlError('Invalid repository URL: it has no repository name');
  return { slug, name };
}

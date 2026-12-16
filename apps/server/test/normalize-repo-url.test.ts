import { describe, expect, it } from 'vitest';
import { normalizeRepoUrl, projectIdentity, RepoUrlError } from '../src/projects/normalize-repo-url.js';

describe('normalizeRepoUrl', () => {
  it.each([
    'git@github.com:Org/Demo.git',
    'https://user:token@github.com/org/demo',
    'ssh://git@github.com/org/demo/',
    'https://github.com:443/Org/Demo.git/',
  ])('turns %s into github.com/org/demo', (input) => {
    expect(normalizeRepoUrl(input)).toBe('github.com/org/demo');
  });

  it('keeps a non-default port and removes the .git suffix after a trailing slash', () => {
    expect(normalizeRepoUrl('ssh://git@git.example.com:2222/Org/Demo.git/')).toBe(
      'git.example.com:2222/org/demo',
    );
  });

  it('gives distinct repos different slugs including the host and port', () => {
    const github = projectIdentity(normalizeRepoUrl('https://github.com/org/demo'));
    const selfHosted = projectIdentity(normalizeRepoUrl('ssh://git@git.example.com:2222/org/demo'));
    expect(github.slug).not.toBe(selfHosted.slug);
    expect(github.slug).toContain('github.com');
    expect(selfHosted.slug).toContain('git.example.com-2222');
    expect(github.slug).toMatch(/^[a-z0-9._-]+$/);
  });

  it.each(['', 'not a url', 'ftp://github.com/org/demo', 'https://github.com/'])(
    'rejects %j without including it in the error',
    (bad) => {
      let message = '';
      try {
        normalizeRepoUrl(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(RepoUrlError);
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      if (bad) expect(message).not.toContain(bad);
    },
  );
});

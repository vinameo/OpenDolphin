/** Exact allowlist matches plus loopback redirects on any port (RFC 8252). */
export function isAllowedRedirectUri(uri: string, allowed: readonly string[]): boolean {
  if (allowed.includes(uri)) return true;
  if (!URL.canParse(uri)) return false;
  const url = new URL(uri);
  if (url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

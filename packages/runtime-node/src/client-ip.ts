/**
 * The client's address for rate limits. A connection from a private, loopback
 * or shared address comes through the platform's proxy (Render, Railway, Cloud
 * Run, or Caddy in front of Docker Compose), which appends the address it saw
 * to `x-forwarded-for`; its last entry is that one. Entries before it are
 * whatever the client sent, so they are never used. A connection from a
 * public address is the client itself, and the header is ignored.
 */
export function clientIp(peer: string | undefined, forwardedFor: string | null): string | null {
  const address = peer?.replace(/^::ffff:/, '');
  if (!address) return null;
  if (!internal(address)) return address;
  const last = forwardedFor?.split(',').at(-1)?.trim();
  return last || address;
}

function internal(address: string): boolean {
  if (address.includes(':')) {
    const lower = address.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  const [a = -1, b = -1] = address.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

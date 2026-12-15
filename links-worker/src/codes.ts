/**
 * Upgrade codes: `MILK-7G2K-QX9P-4HWD`, 12 Crockford base32 symbols (60
 * random bits). Stored only as HMAC-SHA-256 under CODE_PEPPER, so a copy of
 * the database alone can't be turned back into working codes.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SYMBOLS = 12;

/** A fresh code body: 12 symbols, 5 uniform random bits each. */
export function newCodeBody(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SYMBOLS));
  let out = '';
  // 256 is a multiple of 32, so `& 31` is unbiased.
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

/** How a code is shown and shared. */
export function displayCode(body: string): string {
  return `MILK-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8)}`;
}

/**
 * The 12-symbol body of what someone typed, or null. Case-insensitive;
 * dashes and spaces ignored; the `MILK` prefix optional; Crockford's
 * look-alikes accepted (I and L for 1, O for 0).
 */
export function canonicalCode(input: string): string | null {
  let s = input.toUpperCase().replace(/[\s-]+/g, '');
  if (s.length === SYMBOLS + 4 && s.startsWith('MILK')) s = s.slice(4);
  if (s.length !== SYMBOLS) return null;
  s = s.replace(/[IL]/g, '1').replace(/O/g, '0');
  for (const ch of s) if (!CROCKFORD.includes(ch)) return null;
  return s;
}

export async function hashCode(body: string, pepper: string): Promise<string> {
  if (pepper.length < 32) throw new Error('CODE_PEPPER is missing or too short');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pepper),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** A ULID, for row ids: time-ordered, 26 Crockford symbols. */
export function ulid(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = '';
  for (const b of bytes) rand += CROCKFORD[b & 31];
  return time + rand;
}

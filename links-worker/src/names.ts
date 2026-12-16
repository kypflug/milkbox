/**
 * Short-link codes and custom names. They share one namespace, all of it
 * lowercase, so `mb.direct/Sam-Wedding` resolves when it's read aloud or
 * retyped. See docs/SHORT_LINKS_SPEC.md, "Codes and custom names".
 */

/** No 0 1 i l o: nothing to misread. 31 symbols. */
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const CODE_LENGTH = 8;

/** Paths no code or name can take: the Worker's own, and ones that would mislead. */
export const RESERVED_NAMES = new Set([
  'api', 'auth', 'admin', 'app', 'www', 'help', 'about', 'abuse', 'security', 'privacy',
  'terms', 'login', 'signin', 'signout', 'static', 'assets', 'milkbox', 'pro',
]);

/** A random code: 8 symbols, uniform (rejection sampling, so no modulo bias). */
export function newRandomCode(): string {
  let out = '';
  while (out.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // 248 = 8 × 31: values from 248 up would favour the first symbols.
      if (b < 248) out += CODE_ALPHABET[b % 31];
      if (out.length === CODE_LENGTH) break;
    }
  }
  return out;
}

const NAME_SHAPE = /^[a-z0-9](?:[a-z0-9-]{1,30})[a-z0-9]$/;

export type NameProblem = 'malformed' | 'reserved';

/**
 * Why a custom name (already lower-cased) can't be used, or null when its
 * shape is fine: 3–32 of a–z, 0–9 and -, starting and ending with a letter
 * or digit, with no `--`.
 */
export function nameProblem(name: string): NameProblem | null {
  if (!NAME_SHAPE.test(name) || name.includes('--')) return 'malformed';
  if (RESERVED_NAMES.has(name)) return 'reserved';
  return null;
}

/** What a request path can name: a code or custom name, or nothing. */
export function codeFromPath(pathname: string): string | null {
  let raw = pathname.slice(1);
  if (raw.endsWith('/')) raw = raw.slice(0, -1);
  const code = raw.toLowerCase();
  if (!/^[a-z0-9-]{3,32}$/.test(code)) return null;
  return code;
}

/**
 * Secrets, set with `wrangler secret put` (locally: .dev.vars). Declared here
 * because `wrangler types` only sees them when a .dev.vars file exists, and
 * the generated file is committed without one.
 */
interface Env {
  /** HMAC key for visitor session cookies (phase 4). */
  SESSION_KEY: string;
  /** HMAC key upgrade codes are stored under. */
  CODE_PEPPER: string;
  /** Admin account ids (`oid`), separated by spaces or commas. */
  ADMIN_OIDS: string;
  /** Allowlisted Pro account ids (`oid`), separated by spaces or commas. */
  PRO_OIDS: string;
}

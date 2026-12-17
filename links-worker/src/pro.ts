/** Who is Pro, and why. */

import type { Creator } from './jwt';

export interface Entitlement {
  pro: boolean;
  source: 'admin' | 'allowlist' | 'code' | null;
  admin: boolean;
  /** The redeemed code, when that's what makes the account Pro. */
  code?: { last4: string; redeemedAt: number };
  /** When the account's last code was revoked, if it isn't Pro any more. */
  proEndedAt?: number;
}

function oidList(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(/[\s,]+/)
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdmin(env: Env, oid: string): boolean {
  return oidList(env.ADMIN_OIDS).has(oid);
}

export async function entitlement(env: Env, oid: string): Promise<Entitlement> {
  const admin = isAdmin(env, oid);
  const live = await env.DB.prepare(
    'SELECT code_last4, redeemed_at FROM upgrade_codes WHERE redeemed_by = ?1 AND revoked_at IS NULL',
  )
    .bind(oid)
    .first<{ code_last4: string; redeemed_at: number }>();
  const code = live ? { last4: live.code_last4, redeemedAt: live.redeemed_at } : undefined;

  if (admin) return { pro: true, source: 'admin', admin, ...(code ? { code } : {}) };
  if (oidList(env.PRO_OIDS).has(oid)) return { pro: true, source: 'allowlist', admin, ...(code ? { code } : {}) };
  if (code) return { pro: true, source: 'code', admin, code };

  const ended = await env.DB.prepare(
    'SELECT MAX(revoked_at) AS ended FROM upgrade_codes WHERE redeemed_by = ?1 AND revoked_at IS NOT NULL',
  )
    .bind(oid)
    .first<{ ended: number | null }>();
  return { pro: false, source: null, admin, ...(ended?.ended ? { proEndedAt: ended.ended } : {}) };
}

/** Record the account (and keep its display name current). */
export async function touchAccount(env: Env, creator: Creator): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO accounts (oid, name, created_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(oid) DO UPDATE SET name = excluded.name`,
  )
    .bind(creator.oid, creator.name, Date.now())
    .run();
}

/** The same, but only if the account has this domain: for the transaction that connects it. */
export function touchDomainOwnerStatement(env: Env, creator: Creator, host: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO accounts (oid, name, created_at)
     SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM domains WHERE owner = ?1 AND host = ?4)
     ON CONFLICT(oid) DO UPDATE SET name = excluded.name`,
  ).bind(creator.oid, creator.name, Date.now(), host);
}

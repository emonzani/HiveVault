/**
 * Progressive lockout after failed logins, stored in Postgres (survives restarts and works
 * with more than one server process). Per username, not per IP: an attacker cannot avoid it
 * by changing address. The legitimate user waits at most `maxLockMs`.
 *
 * Somebody who knows a username could keep its owner out with wrong codes. So an address from
 * which the person signed in during the last 30 days is locked only by its own failures.
 *
 *   failures in the last 24 h    lock after the last failure
 *   < threshold (5)              none
 *   5–9                          15 min
 *   10–14                        30 min
 *   ...                          doubles, up to 24 h
 *
 * Only a code of the authenticator app can be guessed: recovery codes and signatures are counted per
 * address, so they still work for the owner of a locked name.
 *
 * Guesses spread over many names stay under the threshold of each one. So the failures of every
 * name in the last hour are also counted together: from `globalThreshold` on, addresses that are
 * not known for the name wait longer and longer between two attempts of anybody.
 *
 * A login reserves its attempt (`reserve`) before verification: check and insert run under a
 * per-username transaction lock, so concurrent attempts cannot all pass the check.
 */
import type { Sql, TransactionSql } from "@cb/db";

/** Days an address stays known after a successful login from it. */
const KNOWN_IP_DAYS = 30;

/** First wait between two attempts under the common slowdown; it doubles at every multiple of the threshold. */
const GLOBAL_WAIT_MS = 60_000;

/** First key of the per-username advisory lock (the two-key form does not collide with one-key locks). */
const LOCK_NAMESPACE = 727_002;

export interface LockoutOptions {
  threshold?: number;
  baseLockMs?: number;
  maxLockMs?: number;
  /** Failures of all names in one hour, from the network, that start the common slowdown. */
  globalThreshold?: number;
}

export interface LockState {
  locked: boolean;
  retryAfterMs: number;
  failures: number;
  /** The name is locked, but not for this known address: only its own failures were counted. */
  ownIp?: boolean;
  /** Locked by the failures of all names together. */
  global?: boolean;
}

export class Lockout {
  private readonly threshold: number;
  private readonly baseLockMs: number;
  private readonly maxLockMs: number;
  private readonly globalThreshold: number;

  constructor(
    private readonly sql: Sql,
    o: LockoutOptions = {},
  ) {
    this.threshold = o.threshold ?? 5;
    this.baseLockMs = o.baseLockMs ?? 15 * 60_000;
    this.maxLockMs = o.maxLockMs ?? 24 * 3600_000;
    this.globalThreshold = o.globalThreshold ?? 50;
  }

  lockFor(failures: number): number {
    if (failures < this.threshold) return 0;
    const level = Math.floor((failures - this.threshold) / this.threshold);
    return Math.min(this.baseLockMs * 2 ** level, this.maxLockMs);
  }

  async check(username: string, ip?: string | null): Promise<LockState> {
    return this.state(this.sql, username.trim().toLowerCase(), ip);
  }

  private async state(q: Sql | TransactionSql, name: string, ip?: string | null): Promise<LockState> {
    const all = await this.count(q, name);
    const everybody = all.locked ? null : await this.global(q);
    if (!all.locked && !everybody?.locked) return all;
    if (!ip || !(await this.knownIp(q, name, ip))) return all.locked ? all : everybody!;
    return all.locked ? { ...(await this.count(q, name, ip)), ownIp: true } : all;
  }

  private async global(q: Sql | TransactionSql): Promise<LockState> {
    const [r] = await q<{ n: number; last: Date | null }[]>`
      select count(*)::int as n, max(at) as last from auth_failures where at > now() - interval '1 hour' and ip is not null`;
    if (r!.n < this.globalThreshold || !r!.last) return { locked: false, retryAfterMs: 0, failures: r!.n };
    const wait = Math.min(GLOBAL_WAIT_MS * 2 ** (Math.floor(r!.n / this.globalThreshold) - 1), 3600_000);
    const retry = r!.last.getTime() + wait - Date.now();
    return { locked: retry > 0, retryAfterMs: Math.max(0, retry), failures: r!.n, global: true };
  }

  private async knownIp(q: Sql | TransactionSql, name: string, ip: string): Promise<boolean> {
    const [r] = await q<{ ok: boolean }[]>`
      select exists(
        select 1 from audit_log a join principals p on p.id = a.principal_id
        where p.name = ${name} and a.at > now() - make_interval(days => ${KNOWN_IP_DAYS})
          and a.action like 'login.%' and a.outcome = 'ok' and a.ip = ${ip}::inet) as ok`;
    return !!r?.ok;
  }

  private async count(q: Sql | TransactionSql, name: string, ip: string | null = null): Promise<LockState> {
    const [r] = await q<{ n: number; last: Date | null }[]>`
      select count(*)::int as n, max(at) as last from auth_failures
      where username = ${name} and at > now() - interval '24 hours' and (${ip}::inet is null or ip = ${ip}::inet)`;
    const lock = this.lockFor(r!.n);
    if (!lock || !r!.last) return { locked: false, retryAfterMs: 0, failures: r!.n };
    const until = r!.last.getTime() + lock;
    const retry = until - Date.now();
    return { locked: retry > 0, retryAfterMs: Math.max(0, retry), failures: r!.n };
  }

  /**
   * `check` and, when not locked, an attempt row inserted in the same transaction under a
   * per-username lock. The row counts as a failure for every later check until the login ends:
   * `fail` (wrong credentials), `clear` (success) or `release` (verification threw).
   * `id` is null when locked (nothing inserted). `perAddress`: a credential that cannot be
   * guessed, held back only by the failures of its own address.
   */
  async reserve(username: string, ip?: string | null, perAddress = false): Promise<LockState & { id: number | null }> {
    const name = username.trim().toLowerCase();
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${name}))`;
      const s = perAddress && ip ? { ...(await this.count(tx, name, ip)), ownIp: true } : await this.state(tx, name, ip);
      if (s.locked) return { ...s, id: null };
      const [row] = await tx<{ id: number }[]>`insert into auth_failures (username, ip) values (${name}, ${ip ?? null}) returning id`;
      return { ...s, id: row!.id };
    });
  }

  /**
   * Records a failure. With a reservation, the reserved row becomes the failure, dated now
   * (the time of the failed verification). A new row is inserted when there is no reservation
   * or a concurrent successful login removed it.
   */
  async fail(username: string, ip?: string | null, reservation?: number | null): Promise<void> {
    if (reservation != null) {
      const moved = await this.sql`update auth_failures set at = now() where id = ${reservation}`;
      if (moved.count > 0) return;
    }
    await this.sql`insert into auth_failures (username, ip) values (${username.trim().toLowerCase()}, ${ip ?? null})`;
  }

  /** Removes a reservation whose verification did not finish (an error, not a wrong credential). */
  async release(reservation: number | null): Promise<void> {
    if (reservation == null) return;
    await this.sql`delete from auth_failures where id = ${reservation}`;
  }

  /** After a login. `ip`: only the failures of that address (the lock of the others stays). */
  async clear(username: string, ip: string | null = null): Promise<void> {
    await this.sql`delete from auth_failures where username = ${username.trim().toLowerCase()} and (${ip}::inet is null or ip = ${ip}::inet)`;
  }
}

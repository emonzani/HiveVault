/**
 * Challenge login (plan §8.1): the client proves it holds the private key of the user.
 *
 *   1. POST /auth/challenge/new           { username } -> { challengeId, nonce, expiresAt }
 *   2. the client signs   "cb-auth-v2|<origin>|<username>|<nonce>|<ts>"   (ts = Unix seconds)
 *   3. POST /auth/challenge               { username, challengeId, ts, signature, origin? }
 *
 * <origin> is the origin (scheme://host[:port]) of the server URL the client talks to, from the
 * client's own settings, never from the server. The server accepts only its own origins
 * (PUBLIC_URL, WEBAUTHN_EXTRA_ORIGINS): a signature made for another server, which relayed
 * this server's challenge, does not log in here.
 *
 * Keys: Ed25519, ECDSA P-256, or an X.509 certificate (Ed25519/P-256 key) issued by the
 * company CA. The nonce is single-use and lives 60 s; ts must be within ±60 s. An unknown
 * user still gets a challenge, so the endpoint does not reveal which users exist.
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, X509Certificate, type KeyObject } from "node:crypto";
import type { Sql } from "@cb/db";
import { newId } from "@cb/shared";
import { randomToken, sha256hex } from "./crypto.ts";
import { AuthError } from "./errors.ts";
import { requireLiveSession } from "./sessions.ts";

export const SIGNATURE_PREFIX = "cb-auth-v2";
/** Message of older clients, without the origin: recognized only to tell them to update. */
const LEGACY_PREFIX = "cb-auth-v1";
const CHALLENGE_TTL_MS = 60_000;
const MAX_SKEW_S = 60;

/** The origin a signature names: scheme://host[:port] in lower case, without path or default port. */
export const signatureOrigin = (url: string): string => new URL(url).origin;

export const signatureMessage = (origin: string, username: string, nonce: string, ts: number) =>
  Buffer.from(`${SIGNATURE_PREFIX}|${origin}|${username.trim().toLowerCase()}|${nonce}|${ts}`);

const legacyMessage = (username: string, nonce: string, ts: number) => Buffer.from(`${LEGACY_PREFIX}|${username}|${nonce}|${ts}`);

/**
 * Client side (CLI, tests): signs the login message with a PEM private key. `serverUrl` is the
 * URL the client sends the login to, from its own settings: never a value the server returns.
 */
export function signLogin(privateKeyPem: string, serverUrl: string, username: string, nonce: string, ts = Math.floor(Date.now() / 1000)): { ts: number; signature: string } {
  const key = createPrivateKey(privateKeyPem);
  const msg = signatureMessage(signatureOrigin(serverUrl), username, nonce, ts);
  const sig = key.asymmetricKeyType === "ed25519" ? cryptoSign(null, msg, key) : cryptoSign("sha256", msg, { key, dsaEncoding: "ieee-p1363" });
  return { ts, signature: sig.toString("base64") };
}

export interface PublicKeyInfo {
  id: string;
  principalId: string;
  kind: "ed25519" | "ecdsa-p256" | "x509";
  fingerprint: string;
  name: string;
  notAfter: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  lastUsedAt: Date | null;
}

function keyKind(k: KeyObject): "ed25519" | "ecdsa-p256" {
  if (k.asymmetricKeyType === "ed25519") return "ed25519";
  if (k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1") return "ecdsa-p256";
  throw new AuthError("invalid_request", "Tipo di chiave non supportato: usa Ed25519 o ECDSA P-256.");
}

function verifyWith(k: KeyObject, msg: Buffer, sig: Buffer): boolean {
  try {
    if (k.asymmetricKeyType === "ed25519") return cryptoVerify(null, msg, k, sig);
    return cryptoVerify("sha256", msg, { key: k, dsaEncoding: sig.length === 64 ? "ieee-p1363" : "der" }, sig);
  } catch {
    return false;
  }
}

/**
 * A valid signature of a key of the user over a message this server does not accept. It comes
 * from the key holder (directly or relayed), so it gets its own error, but never a session.
 */
export interface SignatureRefusal {
  /** outdated: the old cb-auth-v1 message; origin: the origin the client sent, not one of this server. */
  refused: "outdated" | "origin";
  /** Owner of the key: the user named in the request. */
  ownerId: string;
  keyId: string;
  /** The signed origin, for `refused: "origin"`. */
  origin?: string;
}

const originOrNull = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    const o = signatureOrigin(url);
    return o === "null" ? null : o;
  } catch {
    return null;
  }
};

export class SignatureLogin {
  private readonly ca: X509Certificate[];
  private readonly origins: string[];

  /**
   * `origins`: the URLs of this server (PUBLIC_URL, WEBAUTHN_EXTRA_ORIGINS), the only origins a
   * signature may name. `caPems`: certificates of the company CA(s) that may issue client certificates.
   */
  constructor(
    private readonly sql: Sql,
    origins: string[],
    caPems: string[] = [],
  ) {
    this.ca = caPems.map((p) => new X509Certificate(p));
    this.origins = [...new Set(origins.map(originOrNull).filter((o): o is string => o !== null))];
  }

  /**
   * `session`: id of the session that asks for it; it must still be open when the key is stored.
   * `by`: who adds it, when it is not the person: its sessions do not read "personale" content
   * until the person adds the same key.
   */
  async addKey(principalId: string, pem: string, name = "Chiave", session?: string, by?: string): Promise<PublicKeyInfo> {
    let kind: PublicKeyInfo["kind"];
    let spki: Buffer;
    let notAfter: Date | null = null;
    try {
      if (pem.includes("BEGIN CERTIFICATE")) {
        const cert = new X509Certificate(pem);
        keyKind(cert.publicKey);
        this.checkCertificate(cert);
        kind = "x509";
        spki = cert.publicKey.export({ type: "spki", format: "der" });
        notAfter = new Date(cert.validTo);
      } else {
        const k = createPublicKey(pem);
        kind = keyKind(k);
        spki = k.export({ type: "spki", format: "der" });
      }
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError("invalid_request", "Chiave o certificato non leggibile (formato PEM).");
    }
    return this.sql.begin(async (tx) => {
      if (session) await requireLiveSession(tx, session);
      const [row] = await tx<PublicKeyInfo[]>`
        insert into public_keys (id, principal_id, kind, pem, fingerprint, not_after, name, added_by)
        values (${newId("key")}, ${principalId}, ${kind}, ${pem.trim()}, ${sha256hex(spki)}, ${notAfter}, ${name}, ${by && by !== principalId ? by : null})
        on conflict (fingerprint) do update set added_by = null
          where public_keys.principal_id = excluded.principal_id and public_keys.revoked_at is null
            and public_keys.added_by is not null and excluded.added_by is null
        returning id, principal_id as "principalId", kind, fingerprint, name, not_after as "notAfter", revoked_at as "revokedAt",
                  created_at as "createdAt", last_used_at as "lastUsedAt"`;
      if (!row) throw new AuthError("conflict", "Questa chiave è già registrata.");
      return row;
    });
  }

  private checkCertificate(cert: X509Certificate, now = new Date()): void {
    if (new Date(cert.validFrom) > now || new Date(cert.validTo) <= now) throw new AuthError("invalid_request", "Il certificato non è valido in questa data.");
    if (this.ca.length && !this.ca.some((ca) => cert.checkIssued(ca) && cert.verify(ca.publicKey))) {
      throw new AuthError("invalid_request", "Il certificato non è emesso dalla CA aziendale.");
    }
  }

  async listKeys(principalId: string): Promise<PublicKeyInfo[]> {
    return this.sql<PublicKeyInfo[]>`
      select id, principal_id as "principalId", kind, fingerprint, name, not_after as "notAfter", revoked_at as "revokedAt",
             created_at as "createdAt", last_used_at as "lastUsedAt"
      from public_keys where principal_id = ${principalId} order by created_at desc`;
  }

  async revokeKey(principalId: string, id: string): Promise<boolean> {
    const r = await this.sql`update public_keys set revoked_at = now() where id = ${id} and principal_id = ${principalId} and revoked_at is null`;
    return r.count > 0;
  }

  async challenge(username: string): Promise<{ challengeId: string; nonce: string; expiresAt: Date; format: string }> {
    const [p] = await this.sql<{ id: string }[]>`select id from principals where name = ${username.trim().toLowerCase()}`;
    const challengeId = newId("chl");
    const nonce = randomToken(32);
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
    await this.sql`
      insert into auth_challenges (id, purpose, principal_id, challenge, expires_at)
      values (${challengeId}, 'signature-login', ${p?.id ?? null}, ${nonce}, ${expiresAt})`;
    return { challengeId, nonce, expiresAt, format: `${SIGNATURE_PREFIX}|<origin of the server URL>|<username>|<nonce>|<unix seconds>` };
  }

  /**
   * Returns the principal id when a key of the user signed the message for an origin of this server.
   * Returns a refusal when a key of the user signed the old v1 message, or the message for the
   * `origin` the client sent and this server does not accept. Otherwise null (never says why: the
   * caller records a failure).
   */
  async verify(input: {
    username: string;
    challengeId: string;
    ts: number;
    signature: string;
    origin?: string;
  }): Promise<{ principalId: string; keyId: string; delegated: boolean } | SignatureRefusal | null> {
    const [ch] = await this.sql<{ principal_id: string | null; challenge: string }[]>`
      update auth_challenges set used_at = now()
      where id = ${input.challengeId} and purpose = 'signature-login' and used_at is null and expires_at > now()
      returning principal_id, challenge`;
    if (!ch?.principal_id) return null;
    if (!Number.isInteger(input.ts) || Math.abs(Date.now() / 1000 - input.ts) > MAX_SKEW_S) return null;
    const [owner] = await this.sql<{ name: string }[]>`select name from principals where id = ${ch.principal_id}`;
    if (!owner || owner.name !== input.username.trim().toLowerCase()) return null;
    let sig: Buffer;
    try {
      sig = Buffer.from(input.signature, "base64");
    } catch {
      return null;
    }
    const accepted = this.origins.map((o) => signatureMessage(o, owner.name, ch.challenge, input.ts));
    const legacy = legacyMessage(owner.name, ch.challenge, input.ts);
    // the origin the client says it signed, when this server does not accept it: only to explain the refusal
    const claimed = originOrNull(input.origin);
    const foreign = claimed && !this.origins.includes(claimed) ? { origin: claimed, msg: signatureMessage(claimed, owner.name, ch.challenge, input.ts) } : null;
    let refusal: SignatureRefusal | null = null;
    const keys = await this.sql<{ id: string; kind: string; pem: string; delegated: boolean }[]>`
      select id, kind, pem, added_by is not null as delegated from public_keys where principal_id = ${ch.principal_id} and revoked_at is null`;
    for (const k of keys) {
      let pub: KeyObject;
      try {
        if (k.kind === "x509") {
          const cert = new X509Certificate(k.pem);
          this.checkCertificate(cert);
          pub = cert.publicKey;
        } else {
          pub = createPublicKey(k.pem);
        }
      } catch {
        continue; // expired or no longer trusted certificate
      }
      if (accepted.some((m) => verifyWith(pub, m, sig))) {
        await this.sql`update public_keys set last_used_at = now() where id = ${k.id}`;
        return { principalId: ch.principal_id, keyId: k.id, delegated: k.delegated };
      }
      if (refusal) continue;
      if (verifyWith(pub, legacy, sig)) refusal = { refused: "outdated", ownerId: ch.principal_id, keyId: k.id };
      else if (foreign && verifyWith(pub, foreign.msg, sig)) refusal = { refused: "origin", ownerId: ch.principal_id, keyId: k.id, origin: foreign.origin };
    }
    return refusal;
  }
}

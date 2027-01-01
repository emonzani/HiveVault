/**
 * Request-level plumbing: authentication, CSRF, rate limiting, security headers, errors.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RateCounter } from "@cb/cluster";
import { Access, AuthError, type Action, type Authenticated, type AuthService } from "@cb/auth";
import { createLogger, metrics } from "@cb/shared";

export const SESSION_COOKIE = "cb_session";
export const CSRF_COOKIE = "cb_csrf";

/** Constant-time comparison of two secrets of any length. */
export const sameSecret = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
export const CSRF_HEADER = "x-cb-csrf";

/** Time to send a whole body. Uploads (multipart) have only the request timeout of the server. */
export const BODY_TIMEOUT_MS = 60_000;
/** Bytes of a body that the server reads from a caller without credentials: a login, or a message to the bot. */
const LOGIN_BODY_LIMIT = 16 * 1024;
const BOT_BODY_LIMIT = 64 * 1024;
/** Routes that read a body before they know the caller: logins, and the bot (its token is in the form). */
const readsAnonymousBody = (route: string) => route.startsWith("/api/auth/") || route === "/api/bots/mattermost";
const hasBody = (req: FastifyRequest) => req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0;

declare module "fastify" {
  interface FastifyRequest {
    auth: Authenticated | null;
  }
}

const log = createLogger("http");

/**
 * Fixed-window counter per key (one minute). With a shared counter (Redis, cluster mode) every
 * node counts the same requests. When the shared counter fails, the node counts alone: requests
 * never wait for Redis, and the limit still holds per node.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { window: number; n: number }>();
  private lastWarn = 0;
  /** Until this time the shared counter is not asked: it failed (a stalled Redis costs a timeout). */
  private sharedDownUntil = 0;

  constructor(
    private readonly shared?: RateCounter,
    private readonly o: { retryAfterMs?: number } = {},
  ) {}

  async check(key: string, perMin: number): Promise<{ ok: boolean; retryAfterS: number }> {
    let n: number;
    if (this.shared && Date.now() >= this.sharedDownUntil) {
      try {
        n = await this.shared.hit(key, 60);
      } catch (e) {
        this.sharedDownUntil = Date.now() + (this.o.retryAfterMs ?? 10_000);
        if (Date.now() - this.lastWarn > 60_000) {
          this.lastWarn = Date.now();
          log.warn("shared rate limit unavailable: counting on this node", { error: String((e as Error).message ?? e) });
        }
        n = this.local(key);
      }
    } else n = this.local(key);
    return { ok: n <= perMin, retryAfterS: n <= perMin ? 0 : 60 - Math.floor((Date.now() / 1000) % 60) };
  }

  private local(key: string): number {
    const window = Math.floor(Date.now() / 60_000);
    const h = this.hits.get(key);
    if (!h || h.window !== window) {
      this.hits.set(key, { window, n: 1 });
      if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.window !== window) this.hits.delete(k);
      return 1;
    }
    return ++h.n;
  }
}

export function meta(req: FastifyRequest) {
  return { ip: req.ip, userAgent: req.headers["user-agent"] ?? null };
}

export interface HttpOptions {
  rateLimitPerMin: number;
  loginRateLimitPerMin: number;
  secureCookies: boolean;
  hsts: boolean;
  bodyTimeoutMs: number;
  /** Time an upload may stay without new bytes. */
  uploadIdleMs: number;
  /** Serve the web app: unknown GET paths outside /api return index.html. */
  spa?: boolean;
  /** Bearer token of the Prometheus scraper: accepted only at GET /metrics. */
  metricsToken?: string;
  /** Request counter shared by the nodes of a cluster (Redis); absent = per process. */
  rateCounter?: RateCounter;
}

export function installHttp(app: FastifyInstance, auth: AuthService, o: HttpOptions): void {
  const limiter = new RateLimiter(o.rateCounter);
  app.decorateRequest("auth", null);

  app.addHook("onRoute", (r) => {
    if (readsAnonymousBody(r.url)) r.bodyLimit ??= r.url.startsWith("/api/auth/") ? LOGIN_BODY_LIMIT : BOT_BODY_LIMIT;
  });

  // Security headers on every response
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    // a route may relax framing for itself (inline originals in the source view)
    if (!reply.hasHeader("x-frame-options")) reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cross-origin-opener-policy", "same-origin");
    reply.header("cross-origin-resource-policy", "same-origin");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()");
    // answers of the API carry personal data: never kept by the browser or a proxy (ASVS 8.2.1)
    if (!reply.hasHeader("cache-control") && /^\/(api\/|mcp|metrics)/.test(_req.routeOptions.url ?? _req.url)) reply.header("cache-control", "no-store");
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (o.hsts) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    return payload;
  });

  // The caller decides when the body ends: a session closed meanwhile (reset, suspension, logout)
  // does not act any more. Uploads read their body in the handler, and add no credential.
  app.addHook("preHandler", async (req) => {
    if (req.auth?.session && hasBody(req) && !(await auth.sessions.isLive(req.auth.session.id))) {
      req.auth = null;
      throw new AuthError("unauthenticated", "Accesso richiesto.");
    }
  });

  app.addHook("onRequest", async (req, reply) => {
    // A body that never ends keeps its memory: the connection is closed after a while
    if (hasBody(req) && !req.headers["content-type"]?.startsWith("multipart/")) {
      const timer = setTimeout(() => {
        if (req.raw.complete === false) req.raw.destroy();
      }, o.bodyTimeoutMs).unref();
      req.raw.once("close", () => clearTimeout(timer));
    }
    // An upload may take long, but not stand still: one cut in the middle would keep its files open
    if (hasBody(req) && req.headers["content-type"]?.startsWith("multipart/")) {
      req.raw.socket?.setTimeout?.(o.uploadIdleMs);
      // (a listener here also keeps Node from closing a connection whose upload is complete)
      reply.raw.on("timeout", () => {
        if (!req.raw.complete) req.raw.destroy(new Error("upload stopped"));
      });
    }
    // Compressed requests are not accepted (see app.ts)
    const encoding = req.headers["content-encoding"];
    if (encoding && encoding.toLowerCase() !== "identity") {
      return reply.status(415).send({ error: { code: "invalid_request", message: "Le richieste compresse non sono accettate." } });
    }
    // Login routes share a strict per-IP bucket against brute force. /api/auth/me and
    // /api/auth/logout act on an existing session: they count per principal like the rest,
    // or many users behind one NAT exhaust the login bucket by loading the app.
    // the route found, not the raw URL: "/api/%61uth/login" reaches the same handler
    const path = req.routeOptions.url ?? "";
    const isLogin = path.startsWith("/api/auth/") && path !== "/api/auth/me" && path !== "/api/auth/logout";
    // 1. who is calling
    const header = req.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    // the scraper token is not an API key: the route checks it itself
    if (o.metricsToken && bearer && req.method === "GET" && req.url === "/metrics" && sameSecret(bearer, o.metricsToken)) return;
    const sessionToken = (req.cookies as Record<string, string | undefined>)[SESSION_COOKIE];
    req.auth = bearer || sessionToken ? await auth.authenticate({ bearer, sessionToken, ip: req.ip }) : null;
    if (bearer && !req.auth) throw new AuthError("unauthenticated", "Chiave API non valida, scaduta o non ammessa da questo indirizzo.");

    // 2. rate limit (logins per IP, the rest per principal or IP)
    const key = isLogin ? `login:${req.ip}` : req.auth ? `p:${req.auth.principal.id}` : `ip:${req.ip}`;
    const limit = isLogin ? o.loginRateLimitPerMin : (req.auth?.principal.ratePerMin ?? o.rateLimitPerMin);
    const rl = await limiter.check(key, limit);
    if (!rl.ok) {
      reply.header("retry-after", String(rl.retryAfterS));
      throw new AuthError("locked", "Troppe richieste: attendi qualche secondo.", rl.retryAfterS * 1000);
    }

    // 3. a caller without credentials: refused before its body is read, not in the handler
    if (!req.auth && hasBody(req) && !readsAnonymousBody(path)) {
      if (!path) return reply.status(404).send({ error: { code: "not_found", message: "Risorsa non trovata." } });
      throw new AuthError("unauthenticated", "Accesso richiesto.");
    }

    // 4. CSRF: state-changing calls authenticated by cookie must echo the session's token
    // Login routes do not act on the current session (SameSite=Strict covers login CSRF);
    // logout does, so it stays protected (it is not in isLogin).
    const csrfExempt = isLogin;
    if (req.auth?.via === "session" && !csrfExempt && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const sent = req.headers[CSRF_HEADER];
      if (typeof sent !== "string" || sent !== req.auth.session!.csrf) {
        throw new AuthError("forbidden", "Richiesta non valida (token CSRF mancante o errato). Ricarica la pagina.");
      }
    }
  });

  // Request metrics: route template (bounded labels), status class, duration. The event
  // stream is long-lived and not a request latency.
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions.url ?? "unknown";
    if (route === "/api/events") return;
    const labels = { route: route.startsWith("/api/") || route === "/mcp" || route === "/metrics" ? route : "static", method: req.method, status: `${Math.floor(reply.statusCode / 100)}xx` };
    metrics.inc("http_requests", labels);
    metrics.observe("http_request_ms", reply.elapsedTime, { route: labels.route });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuthError) {
      if (err.retryAfterMs) reply.header("retry-after", String(Math.ceil(err.retryAfterMs / 1000)));
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const e = err as { validation?: unknown; statusCode?: number; message: string };
    if (e.validation) return reply.status(400).send({ error: { code: "invalid_request", message: `Dati non validi: ${e.message}` } });
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: { code: "invalid_request", message: e.message } });
    log.error("request failed", { url: req.url, method: req.method, error: String(err), stack: (err as Error).stack?.split("\n").slice(0, 4).join(" | ") });
    return reply.status(500).send({ error: { code: "internal", message: "Errore interno. Il problema è stato registrato." } });
  });

  app.setNotFoundHandler((req, reply) => {
    // client-side routes of the web app: any GET outside /api answers with the app shell
    // (a missing file, e.g. a chunk of an older build, stays a 404: HTML in place of a script leaves a blank page)
    const pathOnly = req.url.split("?")[0]!;
    if (o.spa && req.method === "GET" && !pathOnly.startsWith("/api/") && !/\.[a-z0-9]{1,8}$/i.test(pathOnly)) return reply.header("cache-control", "no-cache").sendFile("index.html");
    return reply.status(404).send({ error: { code: "not_found", message: "Risorsa non trovata." } });
  });
}

export function setSessionCookies(reply: FastifyReply, s: { token: string; csrf: string; expiresAt: Date }, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, s.token, { httpOnly: true, secure, sameSite: "strict", path: "/", expires: s.expiresAt });
  reply.setCookie(CSRF_COOKIE, s.csrf, { httpOnly: false, secure, sameSite: "strict", path: "/", expires: s.expiresAt });
}

export function clearSessionCookies(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/", secure, sameSite: "strict" });
  reply.clearCookie(CSRF_COOKIE, { path: "/", secure, sameSite: "strict" });
}

export function requireAuth(req: FastifyRequest): Authenticated {
  if (!req.auth) throw new AuthError("unauthenticated", "Accesso richiesto.");
  return req.auth;
}

export function requireUser(req: FastifyRequest): Authenticated {
  const a = requireAuth(req);
  if (a.principal.kind !== "user") throw new AuthError("forbidden", "Operazione riservata agli utenti.");
  return a;
}

export function requireAction(req: FastifyRequest, action: Action, vaultId?: string): Authenticated {
  const a = requireAuth(req);
  // an account with the scope "projects" alone writes project documentation (routes/projects.ts) and nothing else
  if (a.principal.kind === "api" && a.principal.scopes.every((s) => s === "projects")) {
    throw new AuthError("forbidden", "Questo account API scrive solo la documentazione dei progetti.");
  }
  // "projects" writes project vaults only through the project routes and the MCP inbox: on the
  // other routes an account without "write" or "ingest" reads at most
  if (a.principal.kind === "api" && action !== "vault.read" && action.startsWith("vault.") && !a.principal.scopes.some((s) => s === "write" || s === "ingest")) {
    throw new AuthError("forbidden", "Questo account API può solo leggere: scrive solo la documentazione dei progetti e la inbox tramite MCP.");
  }
  Access.require(a.ctx, action, vaultId);
  return a;
}

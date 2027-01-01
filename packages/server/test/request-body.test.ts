// What a caller without credentials can make the server read: no compressed body, no body at all
// on a private route, and no body that never ends. No database: the auth service is a stub.
import net, { type AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AuthService, Authenticated } from "@cb/auth";
import type { SearchEngine, VaultStore } from "@cb/brain";
import type { Sql } from "@cb/db";
import { buildApp } from "../src/app.ts";

const auth = {
  authenticate: async (i: { bearer?: string }) =>
    i.bearer === "cb_test" ? ({ principal: { id: "ci", kind: "api", scopes: ["read"], ratePerMin: null }, via: "apikey" } as unknown as Authenticated) : null,
  loginTotp: async () => {
    throw new Error("the login must not run");
  },
} as unknown as AuthService;

const open: FastifyInstance[] = [];
async function app(): Promise<FastifyInstance> {
  const a = await buildApp({
    sql: { unsafe: (s: string) => s } as unknown as Sql,
    auth,
    vaults: {} as VaultStore,
    search: {} as SearchEngine,
    secureCookies: false,
    rateLimitPerMin: 1000,
    loginRateLimitPerMin: 1000,
    bodyTimeoutMs: 300,
    uploadIdleMs: 300,
  });
  a.post("/api/upload", async (req) => {
    const sizes: number[] = [];
    for await (const part of req.parts()) if (part.type === "file") sizes.push((await part.toBuffer()).length);
    await new Promise((r) => setTimeout(r, 700)); // work after the body: longer than the idle time
    return { sizes };
  });
  a.post("/api/probe", async (req) => ({ body: req.body ?? null }));
  open.push(a);
  return a;
}
afterAll(async () => {
  for (const a of open) await a.close();
});

/** Sends raw bytes and keeps the connection open: the answer, and the time until the server closes it. */
function raw(port: number, text: string, maxMs = 3000): Promise<{ answer: string; closed: boolean; ms: number }> {
  return new Promise((resolve) => {
    const t = Date.now();
    let answer = "";
    const s = net.connect(port, "127.0.0.1", () => s.write(text));
    const done = (closed: boolean) => {
      clearTimeout(timer);
      s.destroy();
      resolve({ answer, closed, ms: Date.now() - t });
    };
    const timer = setTimeout(() => done(false), maxMs);
    s.on("data", (d) => (answer += d));
    s.on("error", () => {});
    s.on("close", () => done(true));
  });
}

describe("request bodies", () => {
  it("refuses a compressed request before any decoder", async () => {
    const a = await app();
    const json = JSON.stringify({ username: "a", code: "000000" });
    const bodies: [string, Buffer][] = [["br", brotliCompressSync(json)], ["gzip", gzipSync(json)], ["zstd", Buffer.from("x")], ["BR", Buffer.from("x")]];
    for (const [encoding, payload] of bodies) {
      const res = await a.inject({ method: "POST", url: "/api/auth/login/totp", headers: { "content-type": "application/json", "content-encoding": encoding }, payload });
      expect(res.statusCode, encoding).toBe(415);
      const key = await a.inject({ method: "POST", url: "/api/probe", headers: { "content-type": "application/json", "content-encoding": encoding, authorization: "Bearer cb_test" }, payload });
      expect(key.statusCode, encoding).toBe(415);
    }
    // answers are still compressed
    const res = await a.inject({ method: "GET", url: "/llms.txt", headers: { "accept-encoding": "br" } });
    expect(res.headers["content-encoding"]).toBe("br");
  });

  it("does not wait for the body of a caller without credentials", async () => {
    const a = await app();
    await a.listen({ host: "127.0.0.1", port: 0 });
    const port = (a.server.address() as AddressInfo).port;
    // the headers announce a body that is never sent
    const ask = (url: string) => raw(port, `POST ${url} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n{`);
    expect((await ask("/api/probe")).answer).toMatch(/^HTTP\/1\.1 401 /);
    expect((await ask("/api/none")).answer).toMatch(/^HTTP\/1\.1 404 /);
    // without a body the route answers by itself, and credentials open it
    expect((await a.inject({ method: "POST", url: "/api/probe" })).statusCode).toBe(200);
    expect((await a.inject({ method: "POST", url: "/api/probe", payload: { x: 1 } })).statusCode).toBe(401);
    expect((await a.inject({ method: "POST", url: "/api/probe", payload: { x: 1 }, headers: { authorization: "Bearer cb_test" } })).json()).toEqual({ body: { x: 1 } });
  });

  it("closes the connection of a body that never ends", async () => {
    const a = await app();
    await a.listen({ host: "127.0.0.1", port: 0 });
    const port = (a.server.address() as AddressInfo).port;
    const head = "Host: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n";
    for (const first of ["POST /api/auth/login/totp HTTP/1.1\r\n", "POST /api/probe HTTP/1.1\r\nAuthorization: Bearer cb_test\r\n"]) {
      const r = await raw(port, `${first}${head}\r\n1\r\n{\r\n`);
      expect(r.closed).toBe(true);
      expect(r.ms).toBeGreaterThanOrEqual(250);
    }
    expect(a.server.requestTimeout).toBeGreaterThan(0);
  });

  it("closes an upload that stops in the middle of a file, and waits for the work after a whole one", async () => {
    const a = await app();
    await a.listen({ host: "127.0.0.1", port: 0 });
    const port = (a.server.address() as AddressInfo).port;
    const body = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\ntesto';
    const head = (length: number) => `POST /api/upload HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer cb_test\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: ${length}\r\n\r\n`;
    const cut = await raw(port, head(5000) + body);
    expect(cut.closed).toBe(true);
    const whole = `${body}\r\n--b--\r\n`;
    expect((await raw(port, head(Buffer.byteLength(whole)) + whole, 2000)).answer).toContain('{"sizes":[5]}');
  });

  it("reads only a small body on the login routes", async () => {
    const a = await app();
    const res = await a.inject({ method: "POST", url: "/api/auth/login/totp", payload: { username: "a".repeat(17_000), code: "000000" } });
    expect(res.statusCode).toBe(413);
  });
});

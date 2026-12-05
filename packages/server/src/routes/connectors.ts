/**
 * Connectors (admin): mailboxes (IMAP) and file shares (WebDAV) read at an interval into a vault.
 * The password goes in, never out; creating, changing and deleting a connector are security
 * events (credentials), audited at once.
 */
import type { FastifyInstance } from "fastify";
import { AuthError, type AuthService } from "@cb/auth";
import { ConnectorError, type ConnectorService } from "@cb/ingest";
import { meta, requireAction } from "../http.ts";

const str = (max = 200) => ({ type: "string", minLength: 1, maxLength: max }) as const;
const SETTINGS = {
  name: str(120),
  username: str(320),
  password: { type: "string", minLength: 1, maxLength: 1000 },
  folders: { type: "array", maxItems: 50, items: str(300) },
  classification: { type: "integer", minimum: 0, maximum: 3 },
  intervalMinutes: { type: "integer", minimum: 15, maximum: 10_080 },
  maxFileMb: { type: "integer", minimum: 1, maximum: 10_000 },
  removeMissing: { type: "boolean" },
} as const;

interface Settings {
  name?: string;
  username?: string;
  password?: string;
  folders?: string[];
  classification?: number;
  intervalMinutes?: number;
  maxFileMb?: number;
  removeMissing?: boolean;
}

export function connectorRoutes(app: FastifyInstance, auth: AuthService, connectors: ConnectorService): void {
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ConnectorError) throw new AuthError("invalid_request", e.message);
      throw e;
    }
  };
  // what the audit log keeps of a change: never the password, only that it changed
  const changes = (b: Settings & { status?: string }) => {
    const { password, ...rest } = b;
    return { ...rest, ...(password ? { password: "changed" } : {}) };
  };

  app.post<{ Body: Settings & { vaultId: string; kind: "imap" | "webdav" | "smb"; url: string; name: string; username: string; password: string } }>(
    "/api/admin/connectors",
    {
      schema: {
        body: {
          type: "object",
          required: ["vaultId", "kind", "name", "url", "username", "password"],
          properties: { vaultId: str(64), kind: { enum: ["imap", "webdav", "smb"] }, url: str(1000), ...SETTINGS },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const a = requireAction(req, "admin.vaults");
      const { maxFileMb, ...rest } = req.body;
      const c = await wrap(() => connectors.create({ ...rest, ...(maxFileMb ? { maxFileBytes: maxFileMb * 1024 ** 2 } : {}), createdBy: a.principal.id }));
      await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.connector.create", resource: c.id, ...meta(req), data: { vault: c.vaultId, kind: c.kind, host: new URL(c.url).host } });
      return reply.status(201).send(c);
    },
  );

  app.get<{ Querystring: { vaultId?: string } }>("/api/admin/connectors", async (req) => {
    requireAction(req, "admin.vaults");
    return connectors.list(req.query.vaultId);
  });

  app.get<{ Params: { id: string } }>("/api/admin/connectors/:id", async (req) => {
    requireAction(req, "admin.vaults");
    const c = await connectors.get(req.params.id);
    if (!c) throw new AuthError("not_found", "Connettore non trovato.");
    return c;
  });

  app.patch<{ Params: { id: string }; Body: Settings & { status?: "active" | "paused" } }>(
    "/api/admin/connectors/:id",
    { schema: { body: { type: "object", minProperties: 1, properties: { ...SETTINGS, status: { enum: ["active", "paused"] } }, additionalProperties: false } } },
    async (req) => {
      const a = requireAction(req, "admin.vaults");
      const { maxFileMb, ...rest } = req.body;
      const c = await wrap(() => connectors.update(req.params.id, { ...rest, ...(maxFileMb ? { maxFileBytes: maxFileMb * 1024 ** 2 } : {}) }));
      await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.connector.update", resource: c.id, ...meta(req), data: { changes: changes(req.body) } });
      return c;
    },
  );

  app.delete<{ Params: { id: string } }>("/api/admin/connectors/:id", async (req, reply) => {
    const a = requireAction(req, "admin.vaults");
    if (!(await connectors.delete(req.params.id))) throw new AuthError("not_found", "Connettore non trovato.");
    await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.connector.delete", resource: req.params.id, ...meta(req) });
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/admin/connectors/:id/run", async (req) => {
    const a = requireAction(req, "admin.vaults");
    const taskId = await wrap(() => connectors.runNow(req.params.id));
    await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.connector.run", resource: req.params.id, ...meta(req) });
    return { taskId };
  });

  /** Deletes the sources of files gone from the share. Body `{ confirm: true }` for a mass change (a checkpoint is saved first). */
  app.post<{ Params: { id: string }; Body: { confirm?: boolean } | undefined }>(
    "/api/admin/connectors/:id/remove-missing",
    { schema: { body: { anyOf: [{ type: "object", properties: { confirm: { type: "boolean" } }, additionalProperties: false }, { type: "null" }] } } },
    async (req) => {
      const a = requireAction(req, "admin.vaults");
      const r = await wrap(() => connectors.removeMissing(req.params.id, { confirm: req.body?.confirm === true, by: a.principal.id }));
      await auth.audit.writeNow({ principalId: a.principal.id, action: "admin.connector.remove_missing", resource: req.params.id, ...meta(req), data: { ...r, confirm: req.body?.confirm === true } });
      return r;
    },
  );
}

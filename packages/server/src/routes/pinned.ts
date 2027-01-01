/** Pinned questions of the caller. Only people have them: each one reads and removes their own. */
import type { FastifyInstance } from "fastify";
import { Access, AuthError, type AuthService } from "@cb/auth";
import { meta, requireUser } from "../http.ts";
import { MAX_PINNED, PinnedError, type PinnedQuestions } from "../pinned.ts";

export function pinnedRoutes(app: FastifyInstance, auth: AuthService, pinned: PinnedQuestions): void {
  app.get("/api/me/questions", async (req) => {
    const a = requireUser(req);
    return { max: MAX_PINNED, questions: await pinned.list(Access.toReader(a.ctx)) };
  });

  app.post<{ Body: { question: string; vaults?: string[] } }>(
    "/api/me/questions",
    {
      schema: {
        body: {
          type: "object",
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 3, maxLength: 500, pattern: "[^\\s]" },
            vaults: { type: "array", maxItems: 200, items: { type: "string", minLength: 1, maxLength: 64 } },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const a = requireUser(req);
      try {
        const id = await pinned.pin(Access.toReader(a.ctx), req.body.question.trim(), req.body.vaults);
        auth.audit.write({ principalId: a.principal.id, action: "question.pin", resource: id, ...meta(req) });
        return await reply.code(201).send({ id });
      } catch (e) {
        if (e instanceof PinnedError) throw new AuthError(e.code === "limit" ? "invalid_request" : "forbidden", e.message);
        throw e;
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/api/me/questions/:id", async (req, reply) => {
    const a = requireUser(req);
    if (!(await pinned.unpin(a.principal.id, req.params.id))) throw new AuthError("not_found", "Domanda non trovata.");
    auth.audit.write({ principalId: a.principal.id, action: "question.unpin", resource: req.params.id, ...meta(req) });
    return reply.code(204).send();
  });
}

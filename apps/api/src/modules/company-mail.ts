import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { AppConfig } from "../config";
import { HttpError } from "../db";
import type { identity } from "./identity";
import { seal, unseal } from "../security/crypto";
import { CompanyMailStore, stateHash } from "../services/company-mail-store";
import type { GoogleGmailClient } from "../services/gmail-client";

const params = z
  .object({ tenantId: z.uuid().transform((value) => value.toLowerCase()) })
  .strict();
const revision = z
  .object({ expected_revision: z.number().int().min(0).max(2147483645) })
  .strict();
const flowSchema = z
  .object({
    purpose: z.enum(["gmail-start", "gmail-complete"]),
    tenant: z.uuid(),
    actor: z.uuid(),
    session: z.string().regex(/^[a-f0-9]{64}$/),
    state_hash: z.string().regex(/^[a-f0-9]{64}$/),
    expires: z.number().int(),
    code: z.string().min(1).max(2048).optional(),
  })
  .strict();
export function companyMailRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  auth: ReturnType<typeof identity>,
  config: AppConfig,
  google?: GoogleGmailClient,
) {
  const store = new CompanyMailStore(pool, config, google),
    base = "/api/companies/:tenantId/mail",
    cookieName =
      config.NODE_ENV === "production"
        ? "__Host-cf_gmail_flow"
        : "cf_gmail_flow";
  const cookieOptions = {
    path: "/",
    secure: config.NODE_ENV === "production",
    httpOnly: true,
  };
  const clear = (reply: FastifyReply) =>
    reply.clearCookie(cookieName, cookieOptions);
  const read = (value?: string) => {
    if (!value || value.length > 4096) throw Error();
    const flow = flowSchema.parse(unseal(value, config.SESSION_KEY));
    if (flow.expires < Date.now() || flow.expires > Date.now() + 600000)
      throw Error();
    return flow;
  };
  app.get(base, async (req) => {
    const p = await auth.authenticate(req),
      { tenantId } = params.parse(req.params);
    return store.status(p, tenantId);
  });
  app.post(base + "/gmail/start", async (req, reply) => {
    const p = req.principal!,
      { tenantId } = params.parse(req.params),
      input = revision.parse(req.body);
    await auth.limit("gmail:oauth:" + p.userId, 15);
    const result = await store.start(p, tenantId, input.expected_revision);
    reply.setCookie(cookieName, seal(result.flow, config.SESSION_KEY), {
      ...cookieOptions,
      sameSite: "lax",
      maxAge: 600,
    });
    return { authorization_url: result.authorization_url };
  });
  // Google's cross-site GET does not receive the Strict application session.
  // Only seal the result here. Normal authenticated POST completes it later.
  app.get("/auth/gmail/callback", async (req, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    try {
      const flow = read(req.cookies[cookieName]);
      const query = z
        .object({
          state: z.string().regex(/^[a-f0-9]{64}$/),
          code: z.string().min(1).max(2048).optional(),
          error: z.string().max(200).optional(),
        })
        .parse(req.query);
      if (
        flow.purpose !== "gmail-start" ||
        flow.state_hash !== stateHash(query.state)
      )
        throw Error();
      if (query.error || !query.code) {
        clear(reply);
        return reply
          .code(303)
          .redirect(config.APP_ORIGIN + "/?gmail_result=cancelled");
      }
      reply.setCookie(
        cookieName,
        seal(
          { ...flow, purpose: "gmail-complete", code: query.code },
          config.SESSION_KEY,
        ),
        {
          ...cookieOptions,
          sameSite: "strict",
          maxAge: Math.max(1, Math.floor((flow.expires - Date.now()) / 1000)),
        },
      );
      return reply.code(303).redirect(config.APP_ORIGIN + "/?gmail_pending=1");
    } catch {
      clear(reply);
      return reply
        .code(303)
        .redirect(config.APP_ORIGIN + "/?gmail_result=invalid");
    }
  });
  app.post("/api/mail/gmail/complete", async (req, reply) => {
    z.object({}).strict().parse(req.body);
    let flow: z.infer<typeof flowSchema>;
    try {
      flow = read(req.cookies[cookieName]);
      if (flow.purpose !== "gmail-complete" || !flow.code) throw Error();
    } catch {
      clear(reply);
      throw new HttpError(
        409,
        "La autorización expiró o no corresponde a este navegador. Vuelve a conectar Gmail.",
      );
    }
    try {
      return await store.complete(req.principal!, {
        ...flow,
        code: flow.code!,
      });
    } finally {
      clear(reply);
    }
  });
  for (const [suffix, provider] of [
    ["/gmail/disconnect", "gmail"],
    ["/smtp", "smtp"],
  ] as const)
    app.post(base + suffix, async (req) => {
      const { tenantId } = params.parse(req.params),
        input = revision.parse(req.body);
      return store.disconnect(
        req.principal!,
        tenantId,
        input.expected_revision,
        provider,
      );
    });
}

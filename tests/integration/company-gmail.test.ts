import { afterAll, beforeAll, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createApp } from "../../apps/api/src/app";
import {
  GoogleGmailClient,
  GMAIL_SCOPES,
} from "../../apps/api/src/services/gmail-client";
import { workspace } from "../support/workspace";
import { runtimeConfig } from "../support/runtime-config";
import { totp } from "../support/totp";

let f: Awaited<ReturnType<typeof workspace>>;
let app: Awaited<ReturnType<typeof createApp>>;
let runtime: Awaited<ReturnType<typeof runtimeConfig>>;
let cookie = "",
  csrf = "",
  exchanges = 0;
let exchangeHook: (() => Promise<void>) | undefined;
let factorId = "",
  factorSecret = "";
const request = (
  path = "",
  method = "GET",
  payload?: object,
  tenant = f.tenants[0],
) =>
  app.inject({
    method: method as any,
    url: `/api/companies/${tenant}/mail${path}`,
    headers: { cookie, origin: f.config.APP_ORIGIN, "x-csrf-token": csrf },
    payload,
  });
const flowCookie = (r: Awaited<ReturnType<typeof app.inject>>) =>
  String(r.headers["set-cookie"]).split(";")[0];
async function start(tenant = f.tenants[0]) {
  const revision = (await request("", "GET", undefined, tenant)).json()
    .revision;
  const r = await request(
    "/gmail/start",
    "POST",
    { expected_revision: revision },
    tenant,
  );
  expect(r.statusCode, r.body).toBe(200);
  return {
    r,
    state: new URL(r.json().authorization_url).searchParams.get("state")!,
    cookie: flowCookie(r),
  };
}
async function bridge(s: Awaited<ReturnType<typeof start>>, state = s.state) {
  return app.inject({
    url: `/auth/gmail/callback?state=${state}&code=synthetic-code`,
    headers: { cookie: s.cookie },
  });
}
async function complete(resume: string, session = cookie, token = csrf) {
  return app.inject({
    method: "POST",
    url: "/api/mail/gmail/complete",
    payload: {},
    headers: {
      cookie: `${session}; ${resume}`,
      origin: f.config.APP_ORIGIN,
      "x-csrf-token": token,
    },
  });
}
beforeAll(async () => {
  f = await workspace({ role: "operative", companies: 2, systemAdmin: true });
  runtime = await runtimeConfig({
    ...f.config,
    NODE_ENV: "test",
    GOOGLE_GMAIL_CLIENT_ID: "synthetic.apps.googleusercontent.com",
    GOOGLE_GMAIL_CLIENT_SECRET: "synthetic-secret",
    MAIL_KEYRING: JSON.stringify({ mail1: randomBytes(32).toString("hex") }),
    MAIL_ACTIVE_KEY_ID: "mail1",
    SMTP_HOST: undefined,
    SMTP_PORT: undefined,
    SMTP_FROM: undefined,
  });
  const google = new GoogleGmailClient(
    {
      clientId: runtime.GOOGLE_GMAIL_CLIENT_ID!,
      clientSecret: runtime.GOOGLE_GMAIL_CLIENT_SECRET!,
      redirectUri: runtime.APP_ORIGIN + "/auth/gmail/callback",
      environment: "test",
    },
    async (url) => {
      if (String(url).endsWith("/token")) {
        exchanges++;
        await exchangeHook?.();
        return Response.json({
          access_token: "synthetic-access",
          refresh_token: "synthetic-refresh",
          token_type: "Bearer",
          expires_in: 3600,
          scope: GMAIL_SCOPES,
        });
      }
      return Response.json({
        sub: "synthetic-google-user",
        email: "sender@example.test",
        email_verified: true,
      });
    },
  );
  app = await createApp(runtime, { gmailClient: google });
  ({ cookie, csrf } = await f.login(app));
  // The API role must match hosted Supabase, without Auth schema access.
  await f.pool.query("revoke usage on schema auth from conta_facil_api");
  expect((await request()).statusCode).toBe(403);
  expect(
    (await request("/gmail/start", "POST", { expected_revision: 0 }))
      .statusCode,
  ).toBe(403);
  const h = { cookie, origin: f.config.APP_ORIGIN, "x-csrf-token": csrf };
  const e = await app.inject({
    method: "POST",
    url: "/api/auth/mfa/enroll",
    headers: h,
  });
  factorId = e.json().factorId;
  factorSecret = e.json().secret;
  const v = await app.inject({
    method: "POST",
    url: "/api/auth/mfa/verify",
    headers: h,
    payload: { factorId: e.json().factorId, code: totp(e.json().secret) },
  });
  expect(v.statusCode, v.body).toBe(200);
  csrf = (
    await app.inject({ url: "/api/auth/session", headers: { cookie } })
  ).json().csrf;
  await f.pool.query("delete from public.membership_roles where user_id=$1", [
    f.userId,
  ]);
  await f.pool.query("delete from public.memberships where user_id=$1", [
    f.userId,
  ]);
});
afterAll(async () => {
  await app?.close();
  await f?.pool.end();
});
it("requires real MFA, CSRF and global company authority, and starts in legacy SMTP mode", async () => {
  const status = await request();
  expect(status.statusCode, status.body).toBe(200);
  expect(status.json()).toMatchObject({
    provider: "smtp",
    revision: 0,
    gmail_available: true,
  });
  const r = await app.inject({
    method: "POST",
    url: `/api/companies/${f.tenants[0]}/mail/gmail/start`,
    headers: { cookie, origin: f.config.APP_ORIGIN },
    payload: { expected_revision: 0 },
  });
  expect(r.statusCode).toBe(403);
});
it("uses a cookie bridge without the Strict session, then commits only through authenticated POST", async () => {
  const s = await start();
  expect(s.r.headers["set-cookie"]).toContain("HttpOnly");
  expect(s.r.headers["set-cookie"]).toContain("SameSite=Lax");
  const b = await bridge(s);
  expect(b.statusCode, b.body).toBe(303);
  expect(b.headers.location).toBe(runtime.APP_ORIGIN + "/?gmail_pending=1");
  expect(b.headers["set-cookie"]).toContain("SameSite=Strict");
  expect(exchanges).toBe(0);
  expect((await complete(flowCookie(b), "", "")).statusCode).toBe(401);
  const r = await complete(flowCookie(b));
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json()).toMatchObject({
    tenant_id: f.tenants[0],
    provider: "gmail",
    status: "connected",
    revision: 1,
    email: "sender@example.test",
  });
  for (const secret of [
    "synthetic-access",
    "synthetic-refresh",
    "synthetic-secret",
    "refresh_ciphertext",
    "synthetic-code",
  ])
    expect(r.body).not.toContain(secret);
  const row = (
    await f.pool.query(
      "select * from private.company_mail_connections where tenant_id=$1",
      [f.tenants[0]],
    )
  ).rows[0];
  expect(row.refresh_ciphertext).toBeInstanceOf(Buffer);
  expect(
    row.refresh_ciphertext.includes(Buffer.from("synthetic-refresh")),
  ).toBe(false);
  expect(
    (await request("", "GET", undefined, f.tenants[1])).json().revision,
  ).toBe(0);
  expect((await complete(flowCookie(b))).statusCode).toBe(409);
  expect(exchanges).toBe(1);
});
it("rejects another browser state, an expired state, and a different application session", async () => {
  const s = await start();
  const bad = await bridge(s, "f".repeat(64));
  expect(bad.statusCode).toBe(303);
  expect(bad.headers.location).toContain("gmail_result=invalid");
  const b = await bridge(s);
  const other = await f.login(app);
  const verify = await app.inject({
    method: "POST",
    url: "/api/auth/mfa/verify",
    headers: {
      cookie: other.cookie,
      origin: f.config.APP_ORIGIN,
      "x-csrf-token": other.csrf,
    },
    payload: { factorId, code: totp(factorSecret) },
  });
  expect(verify.statusCode, verify.body).toBe(200);
  const currentCsrf = (
    await app.inject({
      url: "/api/auth/session",
      headers: { cookie: other.cookie },
    })
  ).json().csrf;
  expect(
    (await complete(flowCookie(b), other.cookie, currentCsrf)).statusCode,
  ).toBe(403);
  await f.pool.query(
    "update private.gmail_oauth_states set expires_at=now()-interval '1 second' where tenant_id=$1 and used_at is null",
    [f.tenants[0]],
  );
  expect((await complete(flowCookie(b))).statusCode).toBe(409);
});
it("does not reconnect after a transport change during code exchange", async () => {
  const s = await start(),
    b = await bridge(s);
  exchangeHook = async () => {
    const d = await request("/gmail/disconnect", "POST", {
      expected_revision: 1,
    });
    expect(d.statusCode, d.body).toBe(200);
  };
  try {
    expect((await complete(flowCookie(b))).statusCode).toBe(409);
  } finally {
    exchangeHook = undefined;
  }
  expect((await request()).json()).toMatchObject({
    provider: "gmail",
    status: "disconnected",
    revision: 2,
    email: null,
  });
});
it("invalidates older OAuth starts, reconnects explicitly, and keeps tenants independent", async () => {
  const s = await start(),
    b = await bridge(s);
  const r = await complete(flowCookie(b));
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().revision).toBe(3);
  expect(
    (await request("/gmail/disconnect", "POST", { expected_revision: 1 }))
      .statusCode,
  ).toBe(409);
  const disabled = await request("/smtp", "POST", { expected_revision: 3 });
  // No SMTP configured in this application's synthetic configuration.
  if (!runtime.SMTP_HOST) expect(disabled.statusCode).toBe(503);
  const second = await start(f.tenants[1].toUpperCase());
  const saved = await complete(flowCookie(await bridge(second)));
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toMatchObject({ tenant_id: f.tenants[1], revision: 1 });
  expect((await request()).json().revision).toBe(runtime.SMTP_HOST ? 4 : 3);
});
it("prevents client-role access to private tokens and retains secret-free audit and fiscal versions", async () => {
  const db = await f.pool.connect();
  try {
    await db.query("begin");
    await db.query("set local role authenticated");
    await expect(
      db.query(
        "select refresh_ciphertext from private.company_mail_connections",
      ),
    ).rejects.toThrow();
  } finally {
    await db.query("rollback");
    db.release();
  }
  const a = await f.pool.query(
    "select details from public.audit_events where entity='company_mail' and tenant_id=any($1::uuid[])",
    [f.tenants],
  );
  expect(a.rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(a.rows)).not.toContain("synthetic-refresh");
  expect(
    (
      await f.pool.query(
        "select configuration_version from public.tenants where id=any($1::uuid[])",
        [f.tenants],
      )
    ).rows.every((x) => x.configuration_version === 1),
  ).toBe(true);
  const perms = (
    await f.pool.query(
      "select has_schema_privilege('conta_facil_api','auth','USAGE') auth,rolsuper,rolbypassrls from pg_roles where rolname='conta_facil_api'",
    )
  ).rows[0];
  expect(perms).toEqual({ auth: false, rolsuper: false, rolbypassrls: false });
});
it("allows only one concurrent consent and rechecks session revocation after Google responds", async () => {
  const first = await start(f.tenants[1]),
    second = await start(f.tenants[1]);
  const b1 = await bridge(first),
    b2 = await bridge(second);
  expect((await complete(flowCookie(b1))).statusCode).toBe(200);
  const before = exchanges;
  expect((await complete(flowCookie(b2))).statusCode).toBe(409);
  expect(exchanges).toBe(before);
  const active = await start(),
    b = await bridge(active);
  exchangeHook = async () => {
    await f.pool.query(
      "update private.sessions set revoked_at=now() where user_id=$1",
      [f.userId],
    );
  };
  try {
    expect((await complete(flowCookie(b))).statusCode).toBe(403);
  } finally {
    exchangeHook = undefined;
    await f.pool.query(
      "update private.sessions set revoked_at=null where user_id=$1",
      [f.userId],
    );
  }
  expect((await request()).json().revision).toBe(3);
});
it("rejects a connected row without encrypted refresh material", async () => {
  const db = await f.pool.connect();
  try {
    await db.query("begin");
    await expect(
      db.query(
        "update private.company_mail_connections set refresh_ciphertext=null where tenant_id=$1",
        [f.tenants[0]],
      ),
    ).rejects.toThrow();
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("denies secondary administrators and loses authority immediately after global revocation", async () => {
  await f.pool.query(
    "insert into public.memberships(tenant_id,user_id,scope) values($1,$2,'company')",
    [f.tenants[0], f.userId],
  );
  await f.pool.query(
    "insert into public.membership_roles select tenant_id,$2,id from public.roles where tenant_id=$1 and code='admin'",
    [f.tenants[0], f.userId],
  );
  await f.pool.query(
    "delete from private.platform_operators where user_id=$1",
    [f.userId],
  );
  try {
    expect((await request()).statusCode).toBe(403);
    expect(
      (await request("/gmail/disconnect", "POST", { expected_revision: 3 }))
        .statusCode,
    ).toBe(403);
    expect((await request("", "GET", undefined, f.tenants[1])).statusCode).toBe(
      403,
    );
  } finally {
    await f.pool.query(
      "insert into private.platform_operators(user_id) values($1)",
      [f.userId],
    );
  }
});

import type pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AppConfig } from "../config";
import type { Principal } from "../modules/identity";
import { HttpError, requirePermission } from "../db";
import { parseKeyring } from "../security/credential-vault";
import { decryptMailSecret, encryptMailSecret } from "../security/mail-vault";
import { gmailClient, smtpAvailable } from "./mail-delivery-settings";
import type { GmailAuthorization, GoogleGmailClient } from "./gmail-client";

export const stateHash = (state: string) =>
  createHash("sha256").update(state).digest("hex");
export class CompanyMailStore {
  private readonly ring;
  readonly google?: GoogleGmailClient;
  constructor(
    private pool: pg.Pool,
    private config: AppConfig,
    google?: GoogleGmailClient,
  ) {
    this.ring = parseKeyring(
      config.MAIL_KEYRING,
      config.MAIL_ACTIVE_KEY_ID,
      config.SESSION_KEY,
    );
    this.google = gmailClient(config)
      ? (google ?? gmailClient(config))
      : undefined;
  }
  private async tx<T>(
    p: Principal,
    tenant: string,
    run: (db: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("begin");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify(p.claims),
      ]);
      if (p.claims.aal !== "aal2")
        throw new HttpError(403, "Completa la autenticación de dos factores.");
      await requirePermission(db, tenant, "company.manage");
      await db.query("select id from public.tenants where id=$1 for update", [
        tenant,
      ]);
      const result = await run(db);
      await requirePermission(db, tenant, "company.manage");
      await db.query("commit");
      return result;
    } catch (e) {
      await db.query("rollback");
      throw e;
    } finally {
      db.release();
    }
  }
  private async current(db: pg.PoolClient, tenant: string, revision?: number) {
    const row = (
      await db.query(
        "select * from private.company_mail_connections where tenant_id=$1",
        [tenant],
      )
    ).rows[0];
    if (revision !== undefined && revision !== (row?.revision ?? 0))
      throw new HttpError(
        409,
        "La conexión de correo cambió. Recarga antes de continuar.",
      );
    return row;
  }
  private audit(
    db: pg.PoolClient,
    p: Principal,
    tenant: string,
    action: string,
    revision: number,
  ) {
    return db.query(
      "insert into public.audit_events(tenant_id,actor_id,action,entity,entity_id,details) values($1,$2,$3,'company_mail',$1::uuid::text,$4::jsonb)",
      [tenant, p.userId, action, JSON.stringify({ revision })],
    );
  }
  async status(p: Principal, tenant: string) {
    return this.tx(p, tenant, async (db) => {
      const row = await this.current(db, tenant);
      return {
        tenant_id: tenant,
        provider: row?.provider ?? "smtp",
        status: row?.status ?? "disconnected",
        revision: row?.revision ?? 0,
        email: row?.email ?? null,
        connected_at: row?.connected_at ?? null,
        gmail_available: !!this.google,
        smtp_available: smtpAvailable(this.config),
      };
    });
  }
  async start(p: Principal, tenant: string, revision: number) {
    return this.tx(p, tenant, async (db) => {
      await this.current(db, tenant, revision);
      if (!this.google || !this.ring)
        throw new HttpError(
          503,
          "La conexión con Google está pendiente de configurar en el servidor.",
        );
      // Bound the retained data without polling or rereading mailboxes.
      await db.query(
        "delete from private.gmail_oauth_states where tenant_id=$1 and (expires_at<now() or used_at is not null)",
        [tenant],
      );
      const id = randomUUID(),
        state = randomBytes(32).toString("hex"),
        verifier = randomBytes(32).toString("base64url"),
        plain = Buffer.from(verifier),
        expires = Date.now() + 600000;
      try {
        const encrypted = encryptMailSecret(
          plain,
          { tenantId: tenant, id, purpose: "oauth_state" },
          this.ring,
        );
        await db.query(
          "insert into private.gmail_oauth_states(id,tenant_id,actor_id,session_id,state_hash,key_id,verifier_ciphertext,expected_revision,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [
            id,
            tenant,
            p.userId,
            p.sessionId,
            stateHash(state),
            encrypted.keyId,
            encrypted.blob,
            revision,
            new Date(expires),
          ],
        );
        await this.audit(
          db,
          p,
          tenant,
          "GMAIL_AUTHORIZATION_STARTED",
          revision,
        );
        return {
          authorization_url: this.google.authorizationUrl(
            state,
            createHash("sha256").update(verifier).digest("base64url"),
          ),
          flow: {
            purpose: "gmail-start" as const,
            tenant,
            actor: p.userId,
            session: p.sessionId,
            state_hash: stateHash(state),
            expires,
          },
        };
      } finally {
        plain.fill(0);
      }
    });
  }
  async complete(
    p: Principal,
    flow: {
      tenant: string;
      actor: string;
      session: string;
      state_hash: string;
      code: string;
      expires: number;
    },
  ) {
    if (flow.actor !== p.userId || flow.session !== p.sessionId)
      throw new HttpError(
        403,
        "Completa la conexión desde la misma sesión que la inició.",
      );
    if (flow.expires < Date.now())
      throw new HttpError(
        409,
        "La autorización expiró. Vuelve a conectar Gmail.",
      );
    const state = await this.tx(p, flow.tenant, async (db) => {
      if (!this.google || !this.ring)
        throw new HttpError(
          503,
          "La conexión con Google está pendiente de configurar en el servidor.",
        );
      const row = (
        await db.query(
          "update private.gmail_oauth_states set used_at=now() where state_hash=$1 and tenant_id=$2 and actor_id=$3 and session_id=$4 and used_at is null and expires_at>now() returning *",
          [flow.state_hash, flow.tenant, p.userId, p.sessionId],
        )
      ).rows[0];
      if (!row)
        throw new HttpError(
          409,
          "La autorización expiró o ya fue utilizada. Vuelve a conectar Gmail.",
        );
      await this.current(db, flow.tenant, row.expected_revision);
      return row;
    });
    let plain: Buffer | undefined, result: GmailAuthorization | undefined;
    try {
      plain = decryptMailSecret(
        { keyId: state.key_id, blob: state.verifier_ciphertext },
        { tenantId: flow.tenant, id: state.id, purpose: "oauth_state" },
        this.ring!,
      );
      result = await this.google!.exchange(flow.code, plain.toString("utf8"));
      await this.tx(p, flow.tenant, async (db) => {
        await this.current(db, flow.tenant, state.expected_revision);
        const connection = randomUUID(),
          token = Buffer.from(result!.refreshToken),
          revision = state.expected_revision + 1;
        try {
          const encrypted = encryptMailSecret(
            token,
            { tenantId: flow.tenant, id: connection, purpose: "gmail_refresh" },
            this.ring!,
          );
          await db.query(
            "insert into private.company_mail_connections(tenant_id,connection_id,revision,provider,status,email,google_subject,key_id,refresh_ciphertext,connected_by,connected_at) values($1,$2,$3,'gmail','connected',$4,$5,$6,$7,$8,now()) on conflict(tenant_id) do update set connection_id=excluded.connection_id,revision=excluded.revision,provider='gmail',status='connected',email=excluded.email,google_subject=excluded.google_subject,key_id=excluded.key_id,refresh_ciphertext=excluded.refresh_ciphertext,connected_by=excluded.connected_by,connected_at=now(),updated_at=now()",
            [
              flow.tenant,
              connection,
              revision,
              result!.account.email,
              result!.account.subject,
              encrypted.keyId,
              encrypted.blob,
              p.userId,
            ],
          );
          await this.audit(db, p, flow.tenant, "GMAIL_CONNECTED", revision);
        } finally {
          token.fill(0);
        }
      });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(
        400,
        "Google no confirmó una cuenta verificada con permiso de envío y acceso sin conexión. Vuelve a conectar Gmail.",
      );
    } finally {
      plain?.fill(0);
      if (result) {
        result.accessToken = "";
        result.refreshToken = "";
      }
    }
    return this.status(p, flow.tenant);
  }
  async disconnect(
    p: Principal,
    tenant: string,
    revision: number,
    provider: "gmail" | "smtp",
  ) {
    await this.tx(p, tenant, async (db) => {
      await this.current(db, tenant, revision);
      if (provider === "smtp" && !smtpAvailable(this.config))
        throw new HttpError(
          503,
          "El correo SMTP del sistema no está configurado.",
        );
      await db.query(
        "insert into private.company_mail_connections(tenant_id,connection_id,revision,provider,status) values($1,gen_random_uuid(),$2,$3,'disconnected') on conflict(tenant_id) do update set connection_id=excluded.connection_id,revision=excluded.revision,provider=excluded.provider,status='disconnected',email=null,google_subject=null,key_id=null,refresh_ciphertext=null,connected_by=null,connected_at=null,updated_at=now()",
        [tenant, revision + 1, provider],
      );
      await this.audit(
        db,
        p,
        tenant,
        provider === "gmail" ? "GMAIL_DISCONNECTED" : "SMTP_SELECTED",
        revision + 1,
      );
    });
    return this.status(p, tenant);
  }
}

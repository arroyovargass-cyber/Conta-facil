import { afterAll, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { workspace } from "../support/workspace";

let f: Awaited<ReturnType<typeof workspace>>,
  invoice: string,
  job: string,
  lease: string;
const connection = randomUUID();
async function restricted(sql: string, values: unknown[] = []) {
  const db = await f.pool.connect();
  try {
    await db.query("begin");
    await db.query("set local role conta_facil_api");
    const result = await db.query(sql, values);
    await db.query("commit");
    return result;
  } catch (e) {
    await db.query("rollback");
    throw e;
  } finally {
    db.release();
  }
}
const settings = async (token = lease) =>
  (
    await restricted("select private.emission_job_mail($1,$2) settings", [
      job,
      token,
    ])
  ).rows[0].settings;
beforeAll(async () => {
  f = await workspace({ role: "operative", companies: 2 });
  const tenant = f.tenants[0];
  await f.pool.query(
    "insert into public.role_permissions select tenant_id,id,'invoices.emit' from public.roles where tenant_id=$1 and code='operative'",
    [tenant],
  );
  const dep = (
    await f.pool.query(
      "insert into public.departments(tenant_id,name) values($1,'Gmail') returning id",
      [tenant],
    )
  ).rows[0].id;
  const draft = (
    await f.pool.query(
      "insert into public.invoice_drafts(tenant_id,department_id,currency,customer_snapshot,created_by,updated_by,operation_id,request_hash) values($1,$2,'CRC','{}',$3,$3,$4,'gmail-worker') returning id",
      [tenant, dep, f.userId, randomUUID()],
    )
  ).rows[0].id;
  invoice = (
    await f.pool.query(
      "insert into public.electronic_invoices(tenant_id,draft_id,draft_version,department_id,snapshot,options,created_by,operation_id,request_hash) values($1,$2,1,$3,'{}','{}',$4,$5,$6) returning id",
      [tenant, draft, dep, f.userId, randomUUID(), "a".repeat(64)],
    )
  ).rows[0].id;
  await f.pool.query(
    "update public.electronic_invoices set hacienda_status='accepted' where id=$1",
    [invoice],
  );
  const j = (
    await f.pool.query(
      "insert into private.emission_jobs(tenant_id,invoice_id,kind,status,lease_token,lease_until) values($1,$2,'email','leased',gen_random_uuid(),now()+interval '2 minutes') returning *",
      [tenant, invoice],
    )
  ).rows[0];
  job = j.id;
  lease = j.lease_token;
  await f.pool.query(
    "insert into private.company_mail_connections(tenant_id,connection_id,revision,provider,status,email,google_subject,key_id,refresh_ciphertext) values($1,$2,1,'gmail','connected','sender@example.test','synthetic','mail',$3)",
    [tenant, connection, Buffer.alloc(32, 7)],
  );
  await f.pool.query(
    "insert into private.company_mail_connections(tenant_id,revision,provider,status,email,google_subject,key_id,refresh_ciphertext) values($1,1,'gmail','connected','other@example.test','other','other',$2)",
    [f.tenants[1], Buffer.alloc(32, 8)],
  );
});
afterAll(async () => {
  await f?.pool.end();
});
it("returns ciphertext only for the leased email's company, without a JWT", async () => {
  expect(await settings()).toMatchObject({
    provider: "gmail",
    revision: 1,
    connection_id: connection,
    key_id: "mail",
    email: "sender@example.test",
    refresh_ciphertext: Buffer.alloc(32, 7).toString("base64"),
  });
  expect(await settings(randomUUID())).toBeNull();
  const emailJob = job;
  job = (
    await f.pool.query(
      "insert into private.emission_jobs(tenant_id,invoice_id,kind,status,lease_token,lease_until) values($1,$2,'pdf','leased',$3,now()+interval '2 minutes') returning id",
      [f.tenants[0], invoice, lease],
    )
  ).rows[0].id;
  expect(await settings()).toMatchObject({
    provider: "gmail",
    refresh_ciphertext: null,
    email: null,
  });
  job = (
    await f.pool.query(
      "insert into private.emission_jobs(tenant_id,invoice_id,kind,status,lease_token,lease_until) values($1,$2,'sign','leased',$3,now()+interval '2 minutes') returning id",
      [f.tenants[0], invoice, lease],
    )
  ).rows[0].id;
  expect(await settings()).toBeNull();
  job = emailJob;
});
it("cannot overwrite a newer connection when an older refresh is revoked", async () => {
  const revoked = async (id: string, revision: number) =>
    (
      await restricted(
        "select private.emission_mail_revoked($1,$2,$3,$4) changed",
        [job, lease, id, revision],
      )
    ).rows[0].changed;
  expect(await revoked(connection, 0)).toBe(false);
  expect(await revoked(randomUUID(), 1)).toBe(false);
  expect(await revoked(connection, 1)).toBe(true);
  expect((await settings()).status).toBe("reauthorization_required");
  await f.pool.query(
    "update private.company_mail_connections set status='connected',revision=2,connection_id=gen_random_uuid() where tenant_id=$1",
    [f.tenants[0]],
  );
  expect(await revoked(connection, 1)).toBe(false);
  expect(await settings()).toMatchObject({ status: "connected", revision: 2 });
  expect(
    (
      await f.pool.query(
        "select status from private.company_mail_connections where tenant_id=$1",
        [f.tenants[1]],
      )
    ).rows[0].status,
  ).toBe("connected");
});
it("attributes a manual retry's revoked authorization to the actual requester", async () => {
  const other = await workspace({ companies: 0, systemAdmin: true });
  const originalJob = job,
    originalLease = lease;
  try {
    const draft = (
      await f.pool.query(
        "insert into public.invoice_drafts(tenant_id,department_id,currency,customer_snapshot,created_by,updated_by,operation_id,request_hash) select tenant_id,department_id,'CRC','{}',created_by,created_by,$2,'manual-gmail' from public.electronic_invoices where id=$1 returning id",
        [invoice, randomUUID()],
      )
    ).rows[0].id;
    const manualInvoice = (
      await f.pool.query(
        "insert into public.electronic_invoices(tenant_id,draft_id,draft_version,department_id,snapshot,options,created_by,operation_id,request_hash,hacienda_status) select tenant_id,$2,1,department_id,'{}','{}',created_by,$3,$4,'accepted' from public.electronic_invoices where id=$1 returning id",
        [invoice, draft, randomUUID(), "b".repeat(64)],
      )
    ).rows[0].id;
    const manualJob = (
      await f.pool.query(
        "insert into private.emission_jobs(tenant_id,invoice_id,kind,status,lease_token,lease_until,request_origin,requested_by) values($1,$2,'email','leased',gen_random_uuid(),now()+interval '2 minutes','manual',$3) returning id,lease_token",
        [f.tenants[0], manualInvoice, other.userId],
      )
    ).rows[0];
    job = manualJob.id;
    lease = manualJob.lease_token;
    const row = await settings();
    expect(
      (
        await restricted(
          "select private.emission_mail_revoked($1,$2,$3,$4) changed",
          [job, lease, row.connection_id, row.revision],
        )
      ).rows[0].changed,
    ).toBe(true);
    const audit = (
      await f.pool.query(
        "select actor_id from public.audit_events where tenant_id=$1 and entity='company_mail' and action='GMAIL_REAUTHORIZATION_REQUIRED' order by created_at desc limit 1",
        [f.tenants[0]],
      )
    ).rows[0];
    expect(audit.actor_id).toBe(other.userId);
  } finally {
    job = originalJob;
    lease = originalLease;
    await other.pool.end();
  }
});
it("denies an expired lease, disabled actor and unauthenticated SQL clients", async () => {
  await f.pool.query("update public.profiles set active=false where id=$1", [
    f.userId,
  ]);
  expect(await settings()).toBeNull();
  await f.pool.query("update public.profiles set active=true where id=$1", [
    f.userId,
  ]);
  await f.pool.query(
    "update private.emission_jobs set lease_until=now()-interval '1 second' where id=$1",
    [job],
  );
  expect(await settings()).toBeNull();
  const grants = (
    await f.pool.query(
      "select has_function_privilege('authenticated','private.emission_job_mail(uuid,uuid)','execute') r, has_function_privilege('authenticated','private.emission_mail_revoked(uuid,uuid,uuid,integer)','execute') w",
    )
  ).rows[0];
  expect(grants).toEqual({ r: false, w: false });
});

-- Operational mail authorization, independent of fiscal credentials and snapshots.
create table private.company_mail_connections (
 tenant_id uuid primary key references public.tenants(id),
 connection_id uuid not null default gen_random_uuid(),
 revision integer not null check(revision between 1 and 2147483646),
 provider text not null check(provider in('smtp','gmail')),
 status text not null check(status in('connected','disconnected','reauthorization_required')),
 email text, google_subject text, key_id text, refresh_ciphertext bytea,
 connected_by uuid references public.profiles(id), connected_at timestamptz,
 updated_at timestamptz not null default now(),
 constraint mail_refresh_required check(provider<>'gmail' or status='disconnected' or refresh_ciphertext is not null),
 check((provider='gmail' and status in('connected','reauthorization_required') and email is not null
  and google_subject is not null and key_id is not null and octet_length(refresh_ciphertext)>28)
  or (status='disconnected' and email is null and google_subject is null and key_id is null and refresh_ciphertext is null))
);
create table private.gmail_oauth_states (
 id uuid primary key, tenant_id uuid not null references public.tenants(id),
 actor_id uuid not null references public.profiles(id),
 session_id text not null references private.sessions(id),
 state_hash text not null unique check(state_hash ~ '^[a-f0-9]{64}$'),
 key_id text not null, verifier_ciphertext bytea not null check(octet_length(verifier_ciphertext)>28),
 expected_revision integer not null check(expected_revision between 0 and 2147483645),
 created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz
);
create index gmail_oauth_states_cleanup on private.gmail_oauth_states(tenant_id,expires_at);
alter table private.company_mail_connections enable row level security;
alter table private.gmail_oauth_states enable row level security;
revoke all on private.company_mail_connections,private.gmail_oauth_states from public,anon,authenticated,conta_facil_api;
grant select,insert,update on private.company_mail_connections to conta_facil_api;
grant select,insert,update,delete on private.gmail_oauth_states to conta_facil_api;
create policy mail_connection_owner on private.company_mail_connections to conta_facil_api
 using(private.has_access(tenant_id,'company.manage',null)) with check(private.has_access(tenant_id,'company.manage',null));
create policy mail_oauth_owner on private.gmail_oauth_states to conta_facil_api
 using(private.has_access(tenant_id,'company.manage',null)) with check(private.has_access(tenant_id,'company.manage',null));

-- Worker capabilities never provide mail secrets to interactive client roles.
-- PDF jobs receive readiness metadata only; ciphertext is exclusive to email.
create function private.emission_job_mail(job uuid,token uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('provider',coalesce(c.provider,'smtp'),'status',coalesce(c.status,'disconnected'),
 'revision',coalesce(c.revision,0),'connection_id',c.connection_id,'key_id',c.key_id,
 'email',case when j.kind='email' then c.email end,
 'refresh_ciphertext',case when j.kind='email' then pg_catalog.encode(c.refresh_ciphertext,'base64') end)
 from private.emission_job_document(job,token) d
 join private.emission_jobs j on j.id=job and j.tenant_id=d.tenant_id and j.invoice_id=d.id
 left join private.company_mail_connections c on c.tenant_id=d.tenant_id
 where j.kind in('pdf','email') and d.hacienda_status='accepted';
$$;
revoke all on function private.emission_job_mail(uuid,uuid) from public,anon,authenticated;
grant execute on function private.emission_job_mail(uuid,uuid) to conta_facil_api;

create function private.emission_mail_revoked(job uuid,token uuid,connection uuid,rev integer) returns boolean
language plpgsql security definer set search_path='' as $$
declare d public.electronic_invoices; actor uuid;
begin
 select i.* into d from private.emission_job_document(job,token) i
 join private.emission_jobs j on j.id=job and j.kind='email' where i.hacienda_status='accepted';
 if not found then return false;end if;
 select case when j.request_origin='manual' then j.requested_by else coalesce(d.issued_by,d.created_by) end
 into actor from private.emission_jobs j where j.id=job;
 update private.company_mail_connections c set status='reauthorization_required',updated_at=now()
 where c.tenant_id=d.tenant_id and c.connection_id=connection and c.revision=rev
 and c.provider='gmail' and c.status='connected';
 if not found then return false;end if;
 insert into public.audit_events(tenant_id,actor_id,action,entity,entity_id,details)
 values(d.tenant_id,actor,'GMAIL_REAUTHORIZATION_REQUIRED','company_mail',d.tenant_id::text,
 jsonb_build_object('revision',rev));
 return true;
end $$;
revoke all on function private.emission_mail_revoked(uuid,uuid,uuid,integer) from public,anon,authenticated;
grant execute on function private.emission_mail_revoked(uuid,uuid,uuid,integer) to conta_facil_api;

-- Invoice readers receive transport readiness only, never account tokens.
create or replace function private.invoice_emission_metadata(t uuid,i uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
 'mail',(select jsonb_build_object('provider',c.provider,'status',c.status,'key_id',c.key_id,'revision',c.revision)
  from private.company_mail_connections c where c.tenant_id=d.tenant_id),
 'company',(select jsonb_build_object('identification',tnt.identification,'identification_type',tnt.identification_type,
  'configuration_version',tnt.configuration_version,'send_email',tnt.configuration->'billing'->'send_email')
  from public.tenants tnt where tnt.id=d.tenant_id and tnt.active),
 'activity',exists(select 1 from public.economic_activities a where a.tenant_id=d.tenant_id and a.code=d.options->>'issuer_activity' and a.active),
 'terminal',exists(select 1 from public.branches b join public.terminals tr on tr.tenant_id=b.tenant_id and tr.branch_id=b.id
  where b.tenant_id=d.tenant_id and b.code=d.options->>'branch_code' and tr.code=d.options->>'terminal_code' and b.active and tr.active),
 'credential_version',v.version,'certificate_metadata',c.certificate_metadata,'api_status',c.api_status,
 -- Invoice readers need readiness metadata even when they cannot open Hacienda
 -- settings. The outer invoice authorization gates this narrowly scoped read.
 'enrollment',(select jsonb_build_object('environment',e.environment,'version',e.version,'status',e.status,
  'issuer_identification',e.issuer_identification,'issuer_identification_type',e.issuer_identification_type,
  'certificate_fingerprint',e.certificate_fingerprint,'confirmed_by',e.confirmed_by,
  'confirmed_at',e.confirmed_at,'evidence_reference',e.evidence_reference)
  from private.hacienda_credential_enrollments e join public.tenants tnt on tnt.id=e.tenant_id
  where e.tenant_id=d.tenant_id and e.environment=d.environment and e.version=v.version and e.status='operator_verified'
   and e.certificate_fingerprint=pg_catalog.lower(pg_catalog.replace(c.certificate_metadata->>'fingerprint',':',''))
   and e.issuer_identification=tnt.identification and e.issuer_identification_type=tnt.identification_type and tnt.active),
 'numbering',(select jsonb_build_object('last_value',s.last_value,'confirmed_at',s.confirmed_at,'legacy_floor',s.legacy_floor)
  from private.emission_sequences s where s.tenant_id=d.tenant_id and s.environment=d.environment and s.document_type=d.document_type
   and s.branch_code=d.options->>'branch_code' and s.terminal_code=d.options->>'terminal_code'))
 from public.electronic_invoices d
 left join public.hacienda_configuration c on c.tenant_id=d.tenant_id and c.environment=d.environment
 left join private.hacienda_credential_versions v on v.tenant_id=c.tenant_id and v.environment=c.environment and v.version=c.active_version and v.active
 where d.tenant_id=t and d.id=i and private.has_access(t,'invoices.read',d.department_id);
$$;
revoke all on function private.invoice_emission_metadata(uuid,uuid) from public,anon;
grant execute on function private.invoice_emission_metadata(uuid,uuid) to authenticated,conta_facil_api;

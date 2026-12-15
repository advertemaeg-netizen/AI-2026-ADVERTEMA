-- ============================================================
-- DELETING A CLIENT OR AN ORGANIZATION, FOR GOOD, BY A SUPER ADMIN ONLY (2026-12-15).
--
-- APPLY AFTER the commit "Invoice names are looked up, not embedded" is
-- deployed: the code before it embeds clients(name) and organizations(name)
-- through two foreign keys dropped here, and its invoice lists would fail.
-- The one function replaced (get_ai_usage_report) keeps its signature and
-- its columns.
--
-- What it does
--   1. deleted_clients: one row per deletion, the tombstone AND the audit
--      record (who, when, which client, the counts removed). ai_usage keeps
--      its rows and joins here by the dead client id.
--   2. ai_usage and invoices stop depending on rows that can be deleted: their
--      foreign keys to clients, organizations (and, for invoices,
--      subscriptions) are dropped. Both are financial records; they keep the
--      ids of rows that no longer exist (decision of 2026-12-15).
--      admin_delete_organization() deletes an organization: its clients first,
--      each through admin_delete_client(), then what is left.
--   3. deletion_protections: clients and e-mail addresses that cannot be
--      deleted (the review clinic and its login while Meta's review is
--      open). Removing the row lifts the protection. A trigger on clients
--      also refuses the delete of a protected client from ANY path
--      (the API, the dashboard SQL editor, an organization's cascade).
--   4. clients: nobody deletes a row through the API any more. The
--      "Client admins delete their clients" policy is dropped, and the
--      ALL policy of org admins / super admins is split so that it no
--      longer covers DELETE. The only way is admin_delete_client().
--   5. admin_delete_client(client, actor, dry_run, confirm_name, meta,
--      storage): ONE transaction, dependency order, every statement
--      filtered by the client id (or, for an organization that goes with a
--      direct business, by the organization id read from that client).
--      Dry run is the default. service_role only; the server action checks
--      the super admin and passes the actor, and the function checks the
--      actor again.
--   6. get_ai_usage_report also lists deleted clients that have usage in
--      the period, so the platform's cost does not silently shrink.
--
-- Locks (all of them short; none rewrites a table)
--   create table / index / function / trigger on NEW objects: none on
--     existing tables, except the trigger on clients below.
--   create trigger clients_refuse_protected_delete: SHARE ROW EXCLUSIVE on
--     clients, for the length of the statement.
--   drop policy / create policy on clients: ACCESS EXCLUSIVE on clients,
--     catalog change only.
--   alter table ai_usage / invoices drop constraint: ACCESS EXCLUSIVE on the
--     table AND on the referenced table (clients, organizations,
--     subscriptions), catalog change only, no scan. They queue behind any open
--     transaction touching those tables and block everything queued behind
--     them: hence lock_timeout below. If it gives up, run it again.
--   create or replace function get_ai_usage_report: none on tables.
-- ============================================================

SET lock_timeout = '3s';

-- 1. The tombstone and audit record --------------------------------------
-- kind 'client': one deleted client. kind 'organization': one deleted
-- organization (its clients have their own rows).
create table public.deleted_clients (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'client' check (kind in ('client', 'organization')),
  client_id uuid unique,
  name text not null,
  organization_id uuid not null,
  organization_name text,
  organization_deleted boolean not null,
  deleted_at timestamptz not null default now(),
  -- Not foreign keys: the admin who did it may be deleted later
  deleted_by uuid not null,
  deleted_by_email text,
  -- Rows removed, per table (what was actually deleted, not what was planned)
  counts jsonb not null,
  -- Accounts: ids and roles only, no e-mail addresses (they were deleted on purpose)
  users jsonb not null default '[]',
  -- What Meta answered, per channel, before anything was deleted
  meta_outcomes jsonb not null default '[]',
  -- Work that cannot be part of the transaction (storage objects): what was
  -- listed, and what was still there when the action gave up
  pending_cleanup jsonb not null default '{}',
  constraint deleted_clients_kind_id check ((kind = 'client') = (client_id is not null))
);

create index idx_deleted_clients_org on public.deleted_clients (organization_id);

alter table public.deleted_clients enable row level security;

create policy "Super admins read deleted clients"
  on public.deleted_clients for select
  using (public.is_super_admin());

create trigger block_impersonated_writes
  before insert or update or delete on public.deleted_clients
  for each statement execute function public.block_impersonated_writes();

-- 2. The ledger depends on nothing that can be deleted ---------------------
alter table public.ai_usage drop constraint ai_usage_client_id_fkey;
alter table public.ai_usage drop constraint ai_usage_organization_id_fkey;
-- Invoices: financial records, the same treatment
alter table public.invoices drop constraint invoices_client_id_fkey;
alter table public.invoices drop constraint invoices_organization_id_fkey;
alter table public.invoices drop constraint invoices_subscription_id_fkey;

-- 3. Protections -------------------------------------------------------
create table public.deletion_protections (
  id uuid primary key default gen_random_uuid(),
  client_id uuid,
  email text,
  organization_id uuid,
  reason text not null,
  created_at timestamptz not null default now(),
  constraint deletion_protections_one_target check (num_nonnulls(client_id, email, organization_id) = 1)
);

create unique index deletion_protections_client on public.deletion_protections (client_id) where client_id is not null;
create unique index deletion_protections_email on public.deletion_protections (lower(email)) where email is not null;
create unique index deletion_protections_org on public.deletion_protections (organization_id) where organization_id is not null;

alter table public.deletion_protections enable row level security;

create policy "Super admins read deletion protections"
  on public.deletion_protections for select
  using (public.is_super_admin());

create trigger block_impersonated_writes
  before insert or update or delete on public.deletion_protections
  for each statement execute function public.block_impersonated_writes();

-- While Meta's App Review is open (lift with: delete from public.deletion_protections where reason like 'Meta App Review%')
insert into public.deletion_protections (client_id, reason)
  values ('7b5b2d2c-6ddf-44e0-83c8-c0168cfb5170', 'Meta App Review: the review clinic');
insert into public.deletion_protections (email, reason)
  values ('review@mudrik-ai.com', 'Meta App Review: the reviewers'' login');
-- The clinic's organization, whatever its id is here
insert into public.deletion_protections (organization_id, reason)
  select c.organization_id, 'Meta App Review: the review clinic''s organization'
    from public.clients c where c.id = '7b5b2d2c-6ddf-44e0-83c8-c0168cfb5170';

create function public.refuse_protected_client_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.deletion_protections p where p.client_id = old.id) then
    raise exception 'refused:protected' using errcode = '42501', hint = 'deletion_protections';
  end if;
  return old;
end;
$$;

revoke execute on function public.refuse_protected_client_delete() from public, anon, authenticated;

create trigger clients_refuse_protected_delete
  before delete on public.clients
  for each row execute function public.refuse_protected_client_delete();

create function public.refuse_protected_organization_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.deletion_protections p where p.organization_id = old.id) then
    raise exception 'refused:protected' using errcode = '42501', hint = 'deletion_protections';
  end if;
  return old;
end;
$$;

revoke execute on function public.refuse_protected_organization_delete() from public, anon, authenticated;

create trigger organizations_refuse_protected_delete
  before delete on public.organizations
  for each row execute function public.refuse_protected_organization_delete();

-- 4. Nobody deletes a client through the API ---------------------------------
drop policy "Client admins delete their clients" on public.clients;
drop policy "Org admins manage clients in their org" on public.clients;

-- The same rule as the dropped ALL policy, for everything but DELETE
create policy "Org admins read clients in their org"
  on public.clients for select
  using (
    public.user_role() in ('super_admin', 'org_admin')
    and (organization_id = public.user_org() or public.user_role() = 'super_admin')
  );
create policy "Org admins create clients in their org"
  on public.clients for insert
  with check (
    public.user_role() in ('super_admin', 'org_admin')
    and (organization_id = public.user_org() or public.user_role() = 'super_admin')
  );
create policy "Org admins update clients in their org"
  on public.clients for update
  using (
    public.user_role() in ('super_admin', 'org_admin')
    and (organization_id = public.user_org() or public.user_role() = 'super_admin')
  )
  with check (
    public.user_role() in ('super_admin', 'org_admin')
    and (organization_id = public.user_org() or public.user_role() = 'super_admin')
  );

-- 5. The plan: what a deletion would remove, and what stops it -------------
-- Shared by the dry run and the real run, so they cannot disagree.
create function public.delete_client_plan(p_client_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_client public.clients;
  v_org public.organizations;
  v_delete_org boolean;
  v_other_clients int;
  v_counts jsonb;
  v_users jsonb;
  v_channels jsonb;
  v_protected text;
begin
  select * into v_client from public.clients where id = p_client_id;
  if not found then return null; end if;
  select * into v_org from public.organizations where id = v_client.organization_id;
  -- A direct business IS its organization. An agency outlives any one client.
  v_delete_org := v_org.org_type = 'direct';
  select count(*) into v_other_clients from public.clients where organization_id = v_org.id and id <> p_client_id;

  -- Accounts. Candidates: the client's members, and, when the organization
  -- goes too, everyone in it. Kept (detached): super admins, anyone who is
  -- also a member of another client, anyone of another organization, and the
  -- org admin of an organization that stays.
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'email', x.email, 'role', x.role, 'organization_id', x.organization_id, 'action', x.action, 'reason', x.reason) order by x.email), '[]')
    into v_users
    from (
      select u.id, u.email, u.role, u.organization_id,
             case when r.reason is null then 'delete' else 'detach' end as action,
             r.reason
        from public.users u
        cross join lateral (
          select case
                   when u.role = 'super_admin' then 'super_admin'
                   when exists (select 1 from public.client_members m where m.user_id = u.id and m.client_id <> p_client_id) then 'member_of_other_client'
                   when u.organization_id is not null and u.organization_id <> v_org.id then 'other_organization'
                   when not v_delete_org and u.role = 'org_admin' then 'org_admin_of_kept_organization'
                 end as reason
        ) r
       where u.id in (select m.user_id from public.client_members m where m.client_id = p_client_id)
          or (v_delete_org and u.organization_id = v_org.id)
    ) x;

  -- Protected: the client, or anyone who would be touched
  select p.reason into v_protected from public.deletion_protections p
   where p.client_id = p_client_id or p.organization_id = v_org.id
   limit 1;
  if v_protected is null then
    select p.reason into v_protected
      from public.deletion_protections p
      join jsonb_to_recordset(v_users) as u(email text) on lower(u.email) = lower(p.email)
     limit 1;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'type', c.type, 'external_id', c.external_id, 'has_token', s.access_token is not null) order by c.created_at), '[]')
    into v_channels
    from public.channels c
    left join public.channel_secrets s on s.channel_id = c.id
   where c.client_id = p_client_id;

  v_counts := jsonb_build_object(
    'lead_events', (select count(*) from public.lead_events e where e.lead_id in (select l.id from public.leads l where l.client_id = p_client_id)),
    'messages', (select count(*) from public.messages m where m.conversation_id in (select c.id from public.conversations c where c.client_id = p_client_id)),
    'meta_comment_actions', (select count(*) from public.meta_comment_actions r where r.client_id = p_client_id),
    'meta_comment_replies', (select count(*) from public.meta_comment_replies r where r.channel_id in (select c.id from public.channels c where c.client_id = p_client_id)),
    'meta_pending_statuses', (select count(*) from public.meta_pending_statuses r where r.channel_id in (select c.id from public.channels c where c.client_id = p_client_id)),
    'meta_post_authors', (select count(*) from public.meta_post_authors r where r.channel_id in (select c.id from public.channels c where c.client_id = p_client_id)),
    'processed_meta_messages', (select count(*) from public.processed_meta_messages r where r.channel_id in (select c.id from public.channels c where c.client_id = p_client_id)),
    'meta_connect_pending', (select count(*) from public.meta_connect_pending r where r.client_id = p_client_id),
    'channel_secrets', (select count(*) from public.channel_secrets r where r.channel_id in (select c.id from public.channels c where c.client_id = p_client_id)),
    'leads', (select count(*) from public.leads r where r.client_id = p_client_id),
    'conversations', (select count(*) from public.conversations r where r.client_id = p_client_id),
    'branch_closures', (select count(*) from public.branch_closures r where r.client_id = p_client_id),
    'branches', (select count(*) from public.branches r where r.client_id = p_client_id),
    'knowledge_chunks', (select count(*) from public.knowledge_documents r where r.client_id = p_client_id and r.source_document_id is not null),
    'knowledge_documents', (select count(*) from public.knowledge_documents r where r.client_id = p_client_id and r.source_document_id is null),
    'channels', (select count(*) from public.channels r where r.client_id = p_client_id),
    'bot_settings', (select count(*) from public.bot_settings r where r.client_id = p_client_id),
    'client_subscription_events', (select count(*) from public.client_subscription_events r where r.client_id = p_client_id),
    'client_custom_pricing', (select count(*) from public.client_custom_pricing r where r.client_id = p_client_id),
    'client_subscriptions', (select count(*) from public.client_subscriptions r where r.client_id = p_client_id),
    'usage_alerts', (select count(*) from public.usage_alerts r where r.client_id = p_client_id or (v_delete_org and r.organization_id = v_org.id)),
    'organization_invites', (select count(*) from public.organization_invites r where r.client_id = p_client_id or (v_delete_org and r.organization_id = v_org.id)),
    'client_members', (select count(*) from public.client_members r where r.client_id = p_client_id),
    'users', (select count(*) from jsonb_array_elements(v_users) u where u->>'action' = 'delete'),
    'clients', 1,
    'custom_pricing', case when v_delete_org then (select count(*) from public.custom_pricing r where r.organization_id = v_org.id) else 0 end,
    'impersonation_sessions', case when v_delete_org then (select count(*) from public.impersonation_sessions r where r.target_organization_id = v_org.id) else 0 end,
    'subscriptions', case when v_delete_org then (select count(*) from public.subscriptions r where r.organization_id = v_org.id) else 0 end,
    'organizations', case when v_delete_org then 1 else 0 end
  );

  return jsonb_build_object(
    'client', jsonb_build_object('id', v_client.id, 'name', v_client.name),
    'organization', jsonb_build_object('id', v_org.id, 'name', v_org.name, 'org_type', v_org.org_type, 'delete', v_delete_org, 'other_clients', v_other_clients),
    'protected', v_protected,
    -- No account is left for this client (its sign-in was deleted by hand, leaving the
    -- organization and the client behind): nothing below depends on one existing
    'orphaned', jsonb_array_length(v_users) = 0,
    'counts', v_counts,
    -- Kept on purpose: the ledger
    'kept', jsonb_build_object(
      'ai_usage', (select count(*) from public.ai_usage a where a.client_id = p_client_id),
      'invoices', (select count(*) from public.invoices i where i.client_id = p_client_id or (v_delete_org and i.organization_id = v_org.id))
    ),
    'users', v_users,
    'channels', v_channels,
    'storage_prefix', v_client.id::text || '/'
  );
end;
$$;

revoke execute on function public.delete_client_plan(uuid) from public, anon, authenticated;
grant execute on function public.delete_client_plan(uuid) to service_role;

-- 6. The deletion ----------------------------------------------------------
-- p_meta: [{channel_id, outcome}], what the server did at Meta before this
--   call. Every Facebook / Instagram / WhatsApp channel must have an entry
--   with an outcome that leaves nothing subscribed, or nothing is deleted.
-- p_storage: the object paths found under the client's prefix, recorded on
--   the tombstone so the cleanup that cannot join this transaction is not lost.
-- Errors: 'refused:<why>' before anything is touched;
--   'delete_client_failed|<step>|<message>' (original SQLSTATE kept) after.
create function public.admin_delete_client(
  p_client_id uuid,
  p_actor uuid,
  p_dry_run boolean default true,
  p_confirm_name text default null,
  p_meta jsonb default '[]',
  p_storage jsonb default '[]'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan jsonb;
  v_client public.clients;
  v_actor public.users;
  v_org_id uuid;
  v_delete_org boolean;
  v_channel jsonb;
  v_step text := 'start';
  v_n bigint;
  v_done jsonb := '{}';
  v_delete_ids uuid[];
  v_keep_in_org uuid[];
begin
  select * into v_actor from public.users where id = p_actor and role = 'super_admin';
  if not found then raise exception 'refused:not_super_admin' using errcode = '42501'; end if;

  select * into v_client from public.clients where id = p_client_id for update;
  if not found then
    -- The dry run answers null (no such client); only the real run is an error
    if p_dry_run then return null; end if;
    raise exception 'refused:not_found' using errcode = 'P0002';
  end if;
  v_plan := public.delete_client_plan(p_client_id);

  -- The dry run reports a protection (the plan carries it); only the real run is refused
  if p_dry_run then return v_plan; end if;
  if v_plan->>'protected' is not null then
    raise exception 'refused:protected' using errcode = '42501', hint = v_plan->>'protected';
  end if;

  if p_confirm_name is distinct from v_client.name then
    raise exception 'refused:name_mismatch' using errcode = '22023';
  end if;
  for v_channel in select * from jsonb_array_elements(v_plan->'channels') loop
    if v_channel->>'type' in ('facebook', 'instagram', 'whatsapp') and not exists (
      select 1 from jsonb_array_elements(p_meta) m
       where m->>'channel_id' = v_channel->>'id'
         and m->>'outcome' in ('unsubscribed', 'kept', 'already_detached', 'acknowledged_no_token')
    ) then
      raise exception 'refused:meta_not_unsubscribed' using errcode = '55000', hint = v_channel->>'id';
    end if;
  end loop;

  v_org_id := v_client.organization_id;
  v_delete_org := (v_plan->'organization'->>'delete')::boolean;
  select coalesce(array_agg((u->>'id')::uuid), '{}') into v_delete_ids from jsonb_array_elements(v_plan->'users') u where u->>'action' = 'delete';
  select coalesce(array_agg((u->>'id')::uuid), '{}') into v_keep_in_org from jsonb_array_elements(v_plan->'users') u where u->>'action' = 'detach' and (u->>'organization_id')::uuid = v_org_id;

  begin
    v_step := 'tombstone';
    insert into public.deleted_clients (client_id, name, organization_id, organization_name, organization_deleted, deleted_by, deleted_by_email, counts, users, meta_outcomes, pending_cleanup)
    values (v_client.id, v_client.name, v_org_id, v_plan->'organization'->>'name', v_delete_org, v_actor.id, v_actor.email, v_plan->'counts',
            (select coalesce(jsonb_agg(jsonb_build_object('id', u->'id', 'role', u->'role', 'action', u->'action', 'reason', u->'reason')), '[]') from jsonb_array_elements(v_plan->'users') u),
            p_meta, jsonb_build_object('storage', p_storage));

    v_step := 'lead_events';
    delete from public.lead_events where lead_id in (select id from public.leads where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('lead_events', v_n);

    v_step := 'messages';
    delete from public.messages where conversation_id in (select id from public.conversations where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('messages', v_n);

    v_step := 'meta_comment_actions';
    delete from public.meta_comment_actions where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('meta_comment_actions', v_n);

    v_step := 'meta_comment_replies';
    delete from public.meta_comment_replies where channel_id in (select id from public.channels where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('meta_comment_replies', v_n);

    v_step := 'meta_pending_statuses';
    delete from public.meta_pending_statuses where channel_id in (select id from public.channels where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('meta_pending_statuses', v_n);

    v_step := 'meta_post_authors';
    delete from public.meta_post_authors where channel_id in (select id from public.channels where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('meta_post_authors', v_n);

    v_step := 'processed_meta_messages';
    delete from public.processed_meta_messages where channel_id in (select id from public.channels where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('processed_meta_messages', v_n);

    v_step := 'meta_connect_pending';
    delete from public.meta_connect_pending where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('meta_connect_pending', v_n);

    v_step := 'channel_secrets';
    delete from public.channel_secrets where channel_id in (select id from public.channels where client_id = p_client_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('channel_secrets', v_n);

    -- Leads before branches: leads_branch_fkey is NO ACTION
    v_step := 'leads';
    delete from public.leads where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('leads', v_n);

    v_step := 'conversations';
    delete from public.conversations where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('conversations', v_n);

    v_step := 'branch_closures';
    delete from public.branch_closures where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('branch_closures', v_n);

    v_step := 'branches';
    delete from public.branches where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('branches', v_n);

    v_step := 'knowledge_chunks';
    delete from public.knowledge_documents where client_id = p_client_id and source_document_id is not null;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('knowledge_chunks', v_n);

    v_step := 'knowledge_documents';
    delete from public.knowledge_documents where client_id = p_client_id and source_document_id is null;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('knowledge_documents', v_n);

    v_step := 'channels';
    delete from public.channels where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('channels', v_n);

    v_step := 'bot_settings';
    delete from public.bot_settings where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('bot_settings', v_n);

    v_step := 'client_subscription_events';
    delete from public.client_subscription_events where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('client_subscription_events', v_n);

    v_step := 'client_custom_pricing';
    delete from public.client_custom_pricing where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('client_custom_pricing', v_n);

    v_step := 'client_subscriptions';
    delete from public.client_subscriptions where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('client_subscriptions', v_n);

    -- The two that also carry the organization (a direct business). Invoices are kept.
    v_step := 'usage_alerts';
    delete from public.usage_alerts where client_id = p_client_id or (v_delete_org and organization_id = v_org_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('usage_alerts', v_n);

    v_step := 'organization_invites';
    delete from public.organization_invites where client_id = p_client_id or (v_delete_org and organization_id = v_org_id);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('organization_invites', v_n);

    v_step := 'client_members';
    delete from public.client_members where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('client_members', v_n);

    -- The sign-in accounts. Deleting auth.users removes the profile row with it.
    v_step := 'users';
    delete from auth.users where id = any (v_delete_ids);
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('users', v_n);

    -- Kept accounts that sit in an organization about to go: the cascade
    -- from the organization would take their profile. They keep it, homeless.
    if v_delete_org and cardinality(v_keep_in_org) > 0 then
      v_step := 'keep_users';
      update public.users set organization_id = null where id = any (v_keep_in_org);
    end if;

    v_step := 'clients';
    delete from public.clients where id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('clients', v_n);

    if v_delete_org then
      v_step := 'custom_pricing';
      delete from public.custom_pricing where organization_id = v_org_id;
      get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('custom_pricing', v_n);

      v_step := 'impersonation_sessions';
      delete from public.impersonation_sessions where target_organization_id = v_org_id;
      get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('impersonation_sessions', v_n);

      v_step := 'subscriptions';
      delete from public.subscriptions where organization_id = v_org_id;
      get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('subscriptions', v_n);

      v_step := 'organizations';
      delete from public.organizations where id = v_org_id;
      get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('organizations', v_n);
    else
      v_done := v_done || jsonb_build_object('custom_pricing', 0, 'impersonation_sessions', 0, 'subscriptions', 0, 'organizations', 0);
    end if;

    v_step := 'record';
    update public.deleted_clients set counts = v_done where client_id = p_client_id;
  exception when others then
    -- The subtransaction is rolled back; re-raising rolls back the rest
    raise exception 'delete_client_failed|%|%', v_step, sqlerrm using errcode = sqlstate;
  end;

  return jsonb_build_object('counts', v_done, 'plan_counts', v_plan->'counts', 'users', v_plan->'users');
end;
$$;

revoke execute on function public.admin_delete_client(uuid, uuid, boolean, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.admin_delete_client(uuid, uuid, boolean, text, jsonb, jsonb) to service_role;

-- 7. A whole organization -----------------------------------------------
-- An agency (or a husk left with no client) and everything that is only its.
-- Its clients go first, each through admin_delete_client, in the same
-- transaction. Accounts: everyone in the organization, except super admins
-- and anyone who is also a member of a client outside it.
create function public.delete_organization_plan(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org public.organizations;
  v_clients jsonb;
  v_users jsonb;
  v_counts jsonb;
  v_protected text;
begin
  select * into v_org from public.organizations where id = p_org_id;
  if not found then return null; end if;

  select coalesce(jsonb_agg(public.delete_client_plan(c.id) order by c.name), '[]')
    into v_clients
    from public.clients c where c.organization_id = p_org_id;

  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'email', x.email, 'role', x.role, 'organization_id', p_org_id, 'action', case when x.reason is null then 'delete' else 'detach' end, 'reason', x.reason) order by x.email), '[]')
    into v_users
    from (
      select u.id, u.email, u.role,
             case
               when u.role = 'super_admin' then 'super_admin'
               when exists (
                 select 1 from public.client_members m join public.clients c on c.id = m.client_id
                  where m.user_id = u.id and c.organization_id <> p_org_id
               ) then 'member_of_other_client'
             end as reason
        from public.users u
       where u.organization_id = p_org_id
    ) x;

  select p.reason into v_protected from public.deletion_protections p where p.organization_id = p_org_id;
  if v_protected is null then
    select c->>'protected' into v_protected from jsonb_array_elements(v_clients) c where c->>'protected' is not null limit 1;
  end if;
  if v_protected is null then
    select p.reason into v_protected
      from public.deletion_protections p
      join jsonb_to_recordset(v_users) as u(email text) on lower(u.email) = lower(p.email)
     limit 1;
  end if;

  v_counts := jsonb_build_object(
    'usage_alerts', (select count(*) from public.usage_alerts r where r.organization_id = p_org_id and r.client_id is null),
    'organization_invites', (select count(*) from public.organization_invites r where r.organization_id = p_org_id and r.client_id is null),
    'custom_pricing', (select count(*) from public.custom_pricing r where r.organization_id = p_org_id),
    'impersonation_sessions', (select count(*) from public.impersonation_sessions r where r.target_organization_id = p_org_id),
    'subscriptions', (select count(*) from public.subscriptions r where r.organization_id = p_org_id),
    'users', (select count(*) from jsonb_array_elements(v_users) u where u->>'action' = 'delete'),
    'organizations', 1
  );

  return jsonb_build_object(
    'organization', jsonb_build_object('id', v_org.id, 'name', v_org.name, 'org_type', v_org.org_type),
    'protected', v_protected,
    'orphaned', jsonb_array_length(v_users) = 0,
    'clients', v_clients,
    'counts', v_counts,
    'kept', jsonb_build_object(
      'ai_usage', (select count(*) from public.ai_usage a where a.organization_id = p_org_id),
      'invoices', (select count(*) from public.invoices i where i.organization_id = p_org_id)
    ),
    'users', v_users
  );
end;
$$;

revoke execute on function public.delete_organization_plan(uuid) from public, anon, authenticated;
grant execute on function public.delete_organization_plan(uuid) to service_role;

-- p_client_ids: the clients the admin saw in the dry run. It must be exactly
--   the organization's clients now, so one added since is never deleted unseen.
create function public.admin_delete_organization(
  p_org_id uuid,
  p_actor uuid,
  p_dry_run boolean default true,
  p_confirm_name text default null,
  p_client_ids uuid[] default '{}',
  p_meta jsonb default '[]',
  p_storage jsonb default '[]'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor public.users;
  v_org public.organizations;
  v_plan jsonb;
  v_client record;
  v_step text := 'start';
  v_n bigint;
  v_done jsonb := '{}';
  v_clients_done jsonb := '[]';
  v_delete_ids uuid[];
  v_keep_ids uuid[];
begin
  select * into v_actor from public.users where id = p_actor and role = 'super_admin';
  if not found then raise exception 'refused:not_super_admin' using errcode = '42501'; end if;

  select * into v_org from public.organizations where id = p_org_id for update;
  if not found then
    if p_dry_run then return null; end if;
    raise exception 'refused:not_found' using errcode = 'P0002';
  end if;
  v_plan := public.delete_organization_plan(p_org_id);
  if p_dry_run then return v_plan; end if;

  if v_plan->>'protected' is not null then
    raise exception 'refused:protected' using errcode = '42501', hint = v_plan->>'protected';
  end if;
  if p_confirm_name is distinct from v_org.name then
    raise exception 'refused:name_mismatch' using errcode = '22023';
  end if;
  -- A direct business IS its client: it is deleted as a client
  if v_org.org_type = 'direct' and jsonb_array_length(v_plan->'clients') > 0 then
    raise exception 'refused:direct_has_client' using errcode = '55000';
  end if;
  if (select coalesce(array_agg(id order by id), '{}') from public.clients where organization_id = p_org_id)
     is distinct from (select coalesce(array_agg(x order by x), '{}') from unnest(p_client_ids) x) then
    raise exception 'refused:clients_changed' using errcode = '55000';
  end if;

  -- The accounts of the whole organization, decided before its clients go
  select coalesce(array_agg((u->>'id')::uuid), '{}') into v_delete_ids from jsonb_array_elements(v_plan->'users') u where u->>'action' = 'delete';
  select coalesce(array_agg((u->>'id')::uuid), '{}') into v_keep_ids from jsonb_array_elements(v_plan->'users') u where u->>'action' = 'detach';

  -- Each client by the client path: its own checks (Meta among them), tombstone and counts
  for v_client in select id, name from public.clients where organization_id = p_org_id order by id loop
    v_clients_done := v_clients_done || jsonb_build_array(
      jsonb_build_object('client_id', v_client.id, 'counts', public.admin_delete_client(v_client.id, p_actor, false, v_client.name, p_meta, '[]')->'counts')
    );
  end loop;

  begin
    v_step := 'usage_alerts';
    delete from public.usage_alerts where organization_id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('usage_alerts', v_n);

    v_step := 'organization_invites';
    delete from public.organization_invites where organization_id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('organization_invites', v_n);

    v_step := 'users';
    delete from auth.users where id = any (v_delete_ids);
    -- Some went with their client above; the record is of all of them
    v_done := v_done || jsonb_build_object('users', cardinality(v_delete_ids));

    v_step := 'keep_users';
    update public.users set organization_id = null where id = any (v_keep_ids) and organization_id = p_org_id;

    v_step := 'custom_pricing';
    delete from public.custom_pricing where organization_id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('custom_pricing', v_n);

    v_step := 'impersonation_sessions';
    delete from public.impersonation_sessions where target_organization_id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('impersonation_sessions', v_n);

    v_step := 'subscriptions';
    delete from public.subscriptions where organization_id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('subscriptions', v_n);

    v_step := 'organizations';
    delete from public.organizations where id = p_org_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('organizations', v_n);

    v_step := 'record';
    update public.deleted_clients set organization_deleted = true where organization_id = p_org_id;
    insert into public.deleted_clients (kind, client_id, name, organization_id, organization_name, organization_deleted, deleted_by, deleted_by_email, counts, users, meta_outcomes, pending_cleanup)
    values ('organization', null, v_org.name, p_org_id, v_org.name, true, v_actor.id, v_actor.email, v_done,
            (select coalesce(jsonb_agg(jsonb_build_object('id', u->'id', 'role', u->'role', 'action', u->'action', 'reason', u->'reason')), '[]') from jsonb_array_elements(v_plan->'users') u),
            p_meta, jsonb_build_object('storage', p_storage));
  exception when others then
    raise exception 'delete_client_failed|%|%', v_step, sqlerrm using errcode = sqlstate;
  end;

  return jsonb_build_object('counts', v_done, 'clients', v_clients_done);
end;
$$;

revoke execute on function public.admin_delete_organization(uuid, uuid, boolean, text, uuid[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.admin_delete_organization(uuid, uuid, boolean, text, uuid[], jsonb, jsonb) to service_role;

-- 8. The AI usage report keeps deleted clients that used the AI in the period
create or replace function public.get_ai_usage_report(p_from timestamptz, p_to timestamptz, p_org_id uuid default null)
returns table (
  client_id uuid,
  client_name text,
  organization_id uuid,
  organization_name text,
  org_type text,
  plan_id uuid,
  plan_slug text,
  plan_name text,
  plan_name_ar text,
  subscription_status text,
  monthly_price numeric,
  requests int,
  prompt_tokens bigint,
  completion_tokens bigint,
  total_tokens bigint,
  cost_usd numeric,
  unpriced_requests int,
  cost_alert boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.name, o.id, o.name, o.org_type,
         p.id, p.slug, p.name, p.name_ar, cs.status,
         case when cs.id is null then null else public.get_client_effective_price(c.id) end,
         coalesce(u.requests, 0), coalesce(u.prompt_tokens, 0), coalesce(u.completion_tokens, 0),
         coalesce(u.total_tokens, 0), coalesce(u.cost_usd, 0), coalesce(u.unpriced, 0),
         exists (
           select 1 from public.usage_alerts a
            where a.client_id = c.id and a.limit_type = 'ai_cost'
              and a.created_at >= public.messages_window_start(cs.messages_period_start)
         )
    from public.clients c
    join public.organizations o on o.id = c.organization_id
    left join public.client_subscriptions cs on cs.client_id = c.id
    left join public.plans p on p.id = cs.plan_id
    left join lateral (
      select count(*)::int as requests,
             sum(a.prompt_tokens)::bigint as prompt_tokens,
             sum(a.completion_tokens)::bigint as completion_tokens,
             sum(a.total_tokens)::bigint as total_tokens,
             sum(a.estimated_cost_usd) as cost_usd,
             count(*) filter (where a.estimated_cost_usd is null)::int as unpriced
        from public.ai_usage a
       where a.client_id = c.id and a.created_at >= p_from and a.created_at < p_to
    ) u on true
   where public.is_super_admin()
     and (p_org_id is null or c.organization_id = p_org_id)
  union all
  -- Deleted clients: only those with usage in the period, so the list is not filled with the dead
  select d.client_id, d.name, d.organization_id, d.organization_name, null::text,
         null::uuid, null::text, null::text, null::text, null::text, null::numeric,
         u.requests, u.prompt_tokens, u.completion_tokens, u.total_tokens, u.cost_usd, u.unpriced, false
    from public.deleted_clients d
    cross join lateral (
      select count(*)::int as requests,
             coalesce(sum(a.prompt_tokens), 0)::bigint as prompt_tokens,
             coalesce(sum(a.completion_tokens), 0)::bigint as completion_tokens,
             coalesce(sum(a.total_tokens), 0)::bigint as total_tokens,
             coalesce(sum(a.estimated_cost_usd), 0) as cost_usd,
             count(*) filter (where a.estimated_cost_usd is null)::int as unpriced
        from public.ai_usage a
       where a.client_id = d.client_id and a.created_at >= p_from and a.created_at < p_to
    ) u
   where public.is_super_admin()
     and u.requests > 0
     and (p_org_id is null or d.organization_id = p_org_id)
   order by 16 desc, 2
$$;

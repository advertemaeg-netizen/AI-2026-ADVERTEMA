-- ============================================================
-- AUTOMATIC FOLLOW-UP ON MESSENGER AND INSTAGRAM (19 December 2026)
--
-- WAITING FOR: nothing. Moved into migrations/ with the code that reads it;
-- pushed by the owner before that code deploys (update.sh refuses otherwise).
-- APPLY BEFORE the code: bot_settings_defaults() is a positional row, so code
-- written against the new shape fails on the old one.
--
-- When a customer asked, the assistant answered, and the customer went quiet
-- before leaving their details, the assistant may send a short follow-up it
-- writes itself: for clients who switch it on, on Messenger and Instagram
-- only, and only inside Meta's 24 hours from the customer's last message.
-- A job called every five minutes finds them (src/lib/follow-up.ts). This is
-- everything it needs in the database.
--
-- What it does
--   1. bot_settings: follow_up_enabled (DEFAULT FALSE: every client that
--      exists and every new one has it off), follow_up_first_delay_minutes
--      (30, 60 or 180; default 60), follow_up_second (default false), and
--      follow_up_enabled_at: WHEN THE SWITCH LAST WENT ON, written by a
--      trigger and by nothing else. A conversation whose customer wrote
--      before that moment gets one follow-up only, so switching it on does
--      not send two messages to everyone who wrote that day.
--   2. conversations.ad_started_at: a message or a referral said the
--      conversation came from an ad. CAPTURED ONLY: nothing sends by it yet.
--   3. conversation_follow_ups: one row per follow-up, INSERTED BEFORE
--      ANYTHING IS SENT. The unique key (conversation, the customer's last
--      message, the number) is what makes "never twice" true: a second run,
--      or two at once, cannot insert it again. outcome is null while it is in
--      hand, then sent, skipped or failed, with the reason. A row left null is
--      a follow-up a crash swallowed: it is never sent, which is the trade.
--      Service role only: no policy, like processed_meta_messages.
--   4. ai_usage.operation accepts 'follow_up'.
--   5. "No reply yet" counts from our last REAL reply: a follow-up does not
--      restart its clock (conversation_last_real_reply_at, conversation_alert).
--   6. Deleting or resetting a client covers the new table
--      (delete_client_plan, admin_delete_client, admin_reset_client: copied by
--      script from 20261125100000 and 20261127100000 with the one table added).
--
-- Locks
--   add column with a constant default: no rewrite, brief ACCESS EXCLUSIVE on
--     bot_settings and conversations.
--   the ai_usage check is added NOT VALID and validated after.
--   lock_timeout: if it gives up, run it again.
--
-- Rollback (nothing depends on these until the code ships)
--   drop table conversation_follow_ups; drop the five columns and the trigger;
--   restore the functions from the migrations named above and
--   conversation_alert from 20261129100000; re-add the ai_usage check without
--   'follow_up' after deleting any rows that use it.
-- ============================================================

SET lock_timeout = '3s';

-- --------------------------------------------
-- 1. The settings, off
-- --------------------------------------------
alter table public.bot_settings
  add column follow_up_enabled boolean not null default false,
  add column follow_up_first_delay_minutes integer not null default 60 check (follow_up_first_delay_minutes in (30, 60, 180)),
  add column follow_up_second boolean not null default false,
  add column follow_up_enabled_at timestamptz;

-- When the switch goes on, and only then. Whatever a client sends for the column is overwritten
create function public.bot_settings_follow_up_activation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.follow_up_enabled_at := case when new.follow_up_enabled then now() end;
  elsif new.follow_up_enabled and not old.follow_up_enabled then
    new.follow_up_enabled_at := now();
  else
    new.follow_up_enabled_at := old.follow_up_enabled_at;
  end if;
  return new;
end;
$$;

revoke execute on function public.bot_settings_follow_up_activation() from public, anon, authenticated;

create trigger bot_settings_follow_up_activation before insert or update on public.bot_settings
  for each row execute function public.bot_settings_follow_up_activation();

-- A new client's defaults: copied from 20261126100000 with the four values appended
create or replace function public.bot_settings_defaults(p_client_id uuid)
returns public.bot_settings
language sql
stable
set search_path = public
as $$
  select
    null::uuid, -- filled by the bot_settings_fill_id trigger on insert
    p_client_id,
    'أنت مساعد ذكي ودود بيتكلم عربي بشكل طبيعي وبسيط. '
      || 'مهمتك تساعد زوار الموقع وترد على أسئلتهم عن النشاط وخدماته بدقة ولطف، '
      || 'وتفهم هم محتاجين إيه بالظبط وتوجّههم للخطوة الجاية.',
    'friendly',
    'ar',
    0.7::float,
    500,
    'أهلاً بيك! 👋 إزاي أقدر أساعدك النهارده؟',
    'للأسف مش عندي المعلومة دي دلوقتي، بس سيب لي اسمك ورقم تليفونك وحد من فريقنا هيتواصل معاك في أقرب وقت.',
    true,
    null::jsonb,
    now(),
    now(),
    true,
    'فيه ضغط على النظام دلوقتي ومش قادر أرد. الفريق هيشوف رسالتك ويرد عليك قريب — ولو مستعجل اتصل بينا.',
    null, -- booking_mode: follows the opening hours until someone chooses
    'single',
    false, -- understand_voice: off until the client switches it on
    false, -- understand_images: off until the client switches it on
    false, -- follow_up_enabled: off until the client switches it on
    60,    -- follow_up_first_delay_minutes
    false, -- follow_up_second
    null::timestamptz -- follow_up_enabled_at: set by the trigger when the switch goes on
$$;

-- --------------------------------------------
-- 2. A conversation an ad started
-- --------------------------------------------
alter table public.conversations
  add column ad_started_at timestamptz;

-- --------------------------------------------
-- 3. The follow-ups
-- --------------------------------------------
create table public.conversation_follow_ups (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  -- 1 or 2: the first follow-up after this customer message, or the second
  number smallint not null check (number in (1, 2)),
  -- messages.seq of the customer's last message when it was claimed: a reply from them starts a new count
  customer_message_seq bigint not null,
  -- null: claimed and in hand. A row that stays null was swallowed by a crash, and is never sent
  outcome text check (outcome in ('sent', 'skipped', 'failed')),
  -- model_declined, withheld, outside_window, send_failed…: why it was not sent, or how it failed
  reason text,
  -- The message it became, when it was written
  message_id uuid references public.messages(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (conversation_id, customer_message_seq, number)
);

create index conversation_follow_ups_client on public.conversation_follow_ups (client_id, created_at desc);

alter table public.conversation_follow_ups enable row level security;
-- No policy, on purpose: the job is the service role, and nobody else reads or writes it.
revoke all on table public.conversation_follow_ups from public, anon, authenticated;
grant all on table public.conversation_follow_ups to service_role;

-- Impersonation is read-only on every table (tests/access/table-guards.test.ts)
create trigger block_impersonated_writes before insert or update or delete on public.conversation_follow_ups
  for each statement execute function public.block_impersonated_writes();

-- --------------------------------------------
-- 4. The follow-up's model call
-- --------------------------------------------
alter table public.ai_usage drop constraint if exists ai_usage_operation_check;
alter table public.ai_usage
  add constraint ai_usage_operation_check
  check (operation in ('chat_reply', 'lead_analysis', 'embedding', 'playground', 'bot_preview', 'transcription', 'image_read', 'follow_up'))
  not valid;
alter table public.ai_usage validate constraint ai_usage_operation_check;

-- --------------------------------------------
-- 5. "No reply yet" counts from our last real reply
-- --------------------------------------------
-- When we last wrote something that was not a follow-up: a reply of the
-- assistant's or a person's. Security invoker, like the alert that reads it.
create function public.conversation_last_real_reply_at(c public.conversations)
returns timestamptz
language sql
stable
security invoker
set search_path = public
as $$
  select max(m.created_at)
    from public.messages m
   where m.conversation_id = c.id
     and m.role in ('assistant', 'agent')
     and (m.metadata -> 'follow_up') is null;
$$;

revoke execute on function public.conversation_last_real_reply_at(public.conversations) from public, anon;
grant execute on function public.conversation_last_real_reply_at(public.conversations) to authenticated, service_role;

-- Copied from 20261129100000 with the no_reply branch reading that time
create or replace function public.conversation_alert(c public.conversations)
returns text
language sql
stable
security invoker
set search_path = public
as $$
  select case
    when c.status = 'closed' then null
    when c.needs_human_since is not null then 'needs_team'
    when c.upset_since is not null then 'upset'
    when c.last_message_role = 'user'
     and c.last_message_at < now() - make_interval(secs => t.waiting_grace_seconds) then 'waiting'
    when c.last_message_role in ('assistant', 'agent')
     -- Cheap first: a conversation we wrote in less than the hours ago can only be newer still
     and c.last_message_at > now() - make_interval(days => t.no_reply_max_days)
     -- With no such row to read (a conversation older than its messages), the row's own time stands
     and coalesce(public.conversation_last_real_reply_at(c), c.last_message_at) < now() - make_interval(hours => t.no_reply_after_hours)
     and coalesce(public.conversation_last_real_reply_at(c), c.last_message_at) > now() - make_interval(days => t.no_reply_max_days)
     and public.conversation_stage(c) in ('enquiry', 'numbers_sent') then 'no_reply'
  end
  from public.conversation_alert_thresholds() t;
$$;

-- --------------------------------------------
-- 6. Deleting and resetting a client cover the new table
-- --------------------------------------------
create or replace function public.delete_client_plan(p_client_id uuid)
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
    'conversation_follow_ups', (select count(*) from public.conversation_follow_ups r where r.client_id = p_client_id),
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

create or replace function public.admin_delete_client(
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

    v_step := 'conversation_follow_ups';
    delete from public.conversation_follow_ups where client_id = p_client_id;
    get diagnostics v_n = row_count; v_done := v_done || jsonb_build_object('conversation_follow_ups', v_n);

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

create or replace function public.admin_reset_client(p_client_id uuid, p_dry_run boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client public.clients;
  v_channels uuid[];
  v_before jsonb;
  v_after jsonb;
  v_kept_before jsonb;
  v_kept_after jsonb;
  v_counter jsonb;
begin
  select * into v_client from public.clients where id = p_client_id;
  if not found then raise exception 'client_not_found' using errcode = 'P0002'; end if;
  select coalesce(array_agg(id), '{}') into v_channels from public.channels where client_id = p_client_id;

  -- What there is to remove, counted
  v_before := jsonb_build_object(
    'conversations', (select count(*) from public.conversations where client_id = p_client_id),
    'messages', (select count(*) from public.messages m join public.conversations c on c.id = m.conversation_id where c.client_id = p_client_id),
    'conversations_marked_for_a_person', (select count(*) from public.conversations where client_id = p_client_id and needs_human_since is not null),
    'leads', (select count(*) from public.leads where client_id = p_client_id),
    'leads_with_an_appointment', (select count(*) from public.leads where client_id = p_client_id and appointment_at is not null),
    'lead_events', (select count(*) from public.lead_events e join public.leads l on l.id = e.lead_id where l.client_id = p_client_id),
    'meta_comment_replies', (select count(*) from public.meta_comment_replies where channel_id = any (v_channels)),
    'meta_comment_actions', (select count(*) from public.meta_comment_actions where client_id = p_client_id),
    'usage_alerts', (select count(*) from public.usage_alerts where client_id = p_client_id),
    'conversation_follow_ups', (select count(*) from public.conversation_follow_ups where client_id = p_client_id)
  );

  -- What must come out of this exactly as it went in
  v_kept_before := jsonb_build_object(
    'ai_usage_rows', (select count(*) from public.ai_usage where client_id = p_client_id),
    'ai_usage_cost', (select coalesce(sum(estimated_cost_usd), 0) from public.ai_usage where client_id = p_client_id),
    'channels', (select count(*) from public.channels where client_id = p_client_id),
    'channel_secrets', (select count(*) from public.channel_secrets where channel_id = any (v_channels)),
    'bot_settings', (select count(*) from public.bot_settings where client_id = p_client_id),
    'knowledge_documents', (select count(*) from public.knowledge_documents where client_id = p_client_id),
    'branches', (select count(*) from public.branches where client_id = p_client_id),
    'client_members', (select count(*) from public.client_members where client_id = p_client_id),
    'subscription', (select md5(concat_ws('|', plan_id, status, trial_ends_at, current_period_start, current_period_end, messages_period_start))
                       from public.client_subscriptions where client_id = p_client_id)
  );

  v_counter := coalesce((select jsonb_build_object('messages_used', messages_used, 'lead_capture_used', lead_capture_used)
                           from public.client_subscriptions where client_id = p_client_id), '{}'::jsonb);

  if p_dry_run then
    return jsonb_build_object('dry_run', true, 'client', jsonb_build_object('id', v_client.id, 'name', v_client.name),
                              'removed', v_before, 'counter_before', v_counter, 'kept', v_kept_before);
  end if;

  -- The counter first, so the usage-alert trigger sees zero; then the alerts; then the rest, dependants first
  update public.client_subscriptions set messages_used = 0, lead_capture_used = 0 where client_id = p_client_id;
  delete from public.usage_alerts where client_id = p_client_id;
  delete from public.meta_comment_actions where client_id = p_client_id;
  delete from public.meta_comment_replies where channel_id = any (v_channels);
  delete from public.conversation_follow_ups where client_id = p_client_id;
  delete from public.leads where client_id = p_client_id;
  delete from public.conversations where client_id = p_client_id;

  v_after := jsonb_build_object(
    'conversations', (select count(*) from public.conversations where client_id = p_client_id),
    'messages', (select count(*) from public.messages m join public.conversations c on c.id = m.conversation_id where c.client_id = p_client_id),
    'leads', (select count(*) from public.leads where client_id = p_client_id),
    'lead_events', (select count(*) from public.lead_events e join public.leads l on l.id = e.lead_id where l.client_id = p_client_id),
    'meta_comment_replies', (select count(*) from public.meta_comment_replies where channel_id = any (v_channels)),
    'meta_comment_actions', (select count(*) from public.meta_comment_actions where client_id = p_client_id),
    'usage_alerts', (select count(*) from public.usage_alerts where client_id = p_client_id),
    'conversation_follow_ups', (select count(*) from public.conversation_follow_ups where client_id = p_client_id)
  );
  if exists (select 1 from jsonb_each_text(v_after) where value <> '0') then
    raise exception 'reset_left_rows: %', v_after using errcode = 'P0001';
  end if;

  v_kept_after := jsonb_build_object(
    'ai_usage_rows', (select count(*) from public.ai_usage where client_id = p_client_id),
    'ai_usage_cost', (select coalesce(sum(estimated_cost_usd), 0) from public.ai_usage where client_id = p_client_id),
    'channels', (select count(*) from public.channels where client_id = p_client_id),
    'channel_secrets', (select count(*) from public.channel_secrets where channel_id = any (v_channels)),
    'bot_settings', (select count(*) from public.bot_settings where client_id = p_client_id),
    'knowledge_documents', (select count(*) from public.knowledge_documents where client_id = p_client_id),
    'branches', (select count(*) from public.branches where client_id = p_client_id),
    'client_members', (select count(*) from public.client_members where client_id = p_client_id),
    'subscription', (select md5(concat_ws('|', plan_id, status, trial_ends_at, current_period_start, current_period_end, messages_period_start))
                       from public.client_subscriptions where client_id = p_client_id)
  );
  if v_kept_after is distinct from v_kept_before then
    raise exception 'reset_touched_what_it_keeps: before % after %', v_kept_before, v_kept_after using errcode = 'P0001';
  end if;

  return jsonb_build_object('dry_run', false, 'client', jsonb_build_object('id', v_client.id, 'name', v_client.name),
                            'removed', v_before, 'counter_before', v_counter, 'counter_after', jsonb_build_object('messages_used', 0, 'lead_capture_used', 0),
                            'kept', v_kept_after);
end;
$$;

-- ============================================================
-- RESET ONE CLIENT TO A CLEAN START, WITHOUT TOUCHING ITS SETUP (2026-12-17).
--
-- admin_reset_client(client, dry_run): for the one client id it is given,
-- in ONE transaction (a function body is one), it removes what its visitors
-- and its testing left behind and nothing else. service_role only: called by
-- scripts/reset-client.ts, which prints the counts first and acts only with
-- --write. Dry run is the default here too.
--
-- REMOVED (every statement filtered by the client id, or by the ids of that
-- client's own channels):
--   conversations           (their messages go by cascade; so do the
--                            needs-a-person marks, which are columns of them)
--   leads                   (their lead_events go by cascade; appointments are
--                            columns of leads, there is no table of them)
--   meta_comment_replies    one row per comment acted on, of its channels
--   meta_comment_actions    what the comments tab did, of the client
--   usage_alerts            the client's own (client_id), never the
--                            organization's (client_id null)
-- RESET, nothing else on that row:
--   client_subscriptions.messages_used and lead_capture_used to 0. The monthly
--   count lives there, not in ai_usage; the window start, the plan, the
--   status, the trial and the period dates are not written.
--
-- NEVER TOUCHED, and checked before the function returns (a difference
-- raises, which undoes everything):
--   ai_usage (every row: its count and the sum of its cost; its
--   conversation_id becomes null where the conversation went, by the foreign
--   key's own rule), channels, channel_secrets, bot_settings,
--   knowledge_documents, branches, client_members, and the subscription's
--   plan, status, trial and period dates.
--   Also left alone: processed_meta_messages (Meta's message ids, no text,
--   no person: they keep a redelivery of an old message from being answered
--   twice), meta_pending_statuses, meta_post_authors, invoices.
--
-- AFTER A RESET A RETURNING COMMENTER IS A FIRST-TIME ONE. "A private reply
-- once per person" and "one public reply per person per post" are read from
-- the person's comment-thread rows (src/lib/meta/comments.ts alreadyOpened,
-- alreadyRepliedOnPost), which are conversations; the claim table
-- meta_comment_replies is keyed by Meta's comment id and only stops the
-- SAME comment being handled twice. A new comment has a new id.
--
-- Locks: none on tables beyond the row locks the deletes take. Nothing here
-- changes a table's shape. Drop the function after use if you want it gone:
--   drop function public.admin_reset_client(uuid, boolean);
-- ============================================================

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
    'usage_alerts', (select count(*) from public.usage_alerts where client_id = p_client_id)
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
  delete from public.leads where client_id = p_client_id;
  delete from public.conversations where client_id = p_client_id;

  v_after := jsonb_build_object(
    'conversations', (select count(*) from public.conversations where client_id = p_client_id),
    'messages', (select count(*) from public.messages m join public.conversations c on c.id = m.conversation_id where c.client_id = p_client_id),
    'leads', (select count(*) from public.leads where client_id = p_client_id),
    'lead_events', (select count(*) from public.lead_events e join public.leads l on l.id = e.lead_id where l.client_id = p_client_id),
    'meta_comment_replies', (select count(*) from public.meta_comment_replies where channel_id = any (v_channels)),
    'meta_comment_actions', (select count(*) from public.meta_comment_actions where client_id = p_client_id),
    'usage_alerts', (select count(*) from public.usage_alerts where client_id = p_client_id)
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

revoke execute on function public.admin_reset_client(uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_reset_client(uuid, boolean) to service_role;

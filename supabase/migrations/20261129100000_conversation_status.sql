-- ============================================
-- CUSTOMER STATUS ON A CONVERSATION: one stage, and at most one alert
-- ============================================
-- WAITING FOR: nothing. Written 19 December 2026; moved into migrations/ with
-- the code that reads it, and pushed by the owner before that code deploys.
--
-- NUMBERING: 20261128100000 is the trial plan's, named by the owner and not
-- written yet. This file takes the day after. If the trial plan's migration
-- is written after this one is applied, it must be numbered after this one
-- (supabase/README.md: a file that sorts before an applied one is refused).
--
-- Every conversation shows where the customer stands (the STAGE) and, when
-- something needs attention, why (the ALERT). Both are READ, never stored: a
-- stored stage would need a trigger inside every lead write, which is the
-- assistant's most sensitive path, and a stored alert would go stale with the
-- clock. What is stored is only what nothing else records:
--
--   numbers_sent_at            the assistant's reply carried one of the
--                              business's own phone numbers (set once, by code)
--   upset_since                the assistant read the customer as upset, and
--   upset_message_seq          which of their messages it was (messages.seq)
--   upset_cleared_through_seq  a person marked it handled: nothing at or before
--   upset_cleared_by           this message may raise it again; who, and when
--   upset_cleared_at
--
-- Clearing empties upset_since and upset_message_seq, so "raised and not
-- cleared" is upset_since is not null, and keeps the cleared-through number,
-- which is what stops the same message raising it a second time.
--
-- All six columns are nullable and have no default: nothing is rewritten, and
-- every existing row reads as "no numbers sent, never upset".
--
-- NO HEALTH WORDING: a stage or an alert says where a sale stands and whether
-- someone must answer. Neither ever says anything about the person.

alter table public.conversations
  add column numbers_sent_at timestamptz,
  add column upset_since timestamptz,
  add column upset_message_seq bigint,
  add column upset_cleared_through_seq bigint,
  add column upset_cleared_by uuid references public.users(id) on delete set null,
  add column upset_cleared_at timestamptz;

-- --------------------------------------------
-- The three numbers the alerts turn on, in one place. The app's copy
-- (CONVERSATION_ALERT_THRESHOLDS, src/lib/types/conversations.ts) only words a
-- hint; tests/dashboard/conversation-status.test.ts holds the two equal.
-- --------------------------------------------
create function public.conversation_alert_thresholds()
returns table (waiting_grace_seconds integer, no_reply_after_hours integer, no_reply_max_days integer)
language sql
immutable
set search_path = public
as $$
  select 120, 3, 7;
$$;

-- --------------------------------------------
-- THE STAGE, exactly one, from the conversation's open lead (a lead that is
-- not showed_up, no_show or lost; a conversation has at most one):
--   booked            it has an appointment, or its status says booked
--   details_captured  it has both a name and a phone number
--   numbers_sent      numbers_sent_at is set
--   enquiry           otherwise
-- With no open lead: numbers_sent or enquiry. A closed conversation has no
-- stage (null): it shows its closed badge instead.
--
-- Security invoker: the lead is read as the caller reads leads. A member does
-- not see a lead without a name and a phone (leads.is_complete), and such a
-- lead can only ever make the stage enquiry or numbers_sent, which is what
-- reading no lead gives too, EXCEPT a visit a person booked by hand for a lead
-- with no phone number: a member reads that conversation as enquiry.
--
-- Takes the row, so PostgREST offers it as a computed column: selected, and
-- filtered on, like a stored one (conversation_stage=eq.booked).
-- --------------------------------------------
create function public.conversation_stage(c public.conversations)
returns text
language sql
stable
security invoker
set search_path = public
as $$
  select case
    when c.status = 'closed' then null
    else coalesce(
      (
        select case
                 when l.appointment_at is not null or l.status = 'appointment_booked' then 'booked'
                 when l.is_complete then 'details_captured'
               end
          from public.leads l
         where l.conversation_id = c.id
           and l.status not in ('showed_up', 'no_show', 'lost')
         order by l.created_at desc
         limit 1
      ),
      case when c.numbers_sent_at is not null then 'numbers_sent' else 'enquiry' end
    )
  end;
$$;

-- --------------------------------------------
-- THE ALERT, none or one, the first that applies:
--   needs_team  the existing mark (needs_human_since)
--   upset       raised and not cleared
--   waiting     the last message is the customer's, and older than the grace
--               period (a message the assistant is still answering is not
--               "waiting")
--   no_reply    the last message is ours, older than the hours and newer than
--               the days, and the stage is enquiry or numbers_sent
-- A closed conversation has none. Reads the clock, so it is stable, not
-- immutable, and is never stored.
-- --------------------------------------------
create function public.conversation_alert(c public.conversations)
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
     and c.last_message_at < now() - make_interval(hours => t.no_reply_after_hours)
     and c.last_message_at > now() - make_interval(days => t.no_reply_max_days)
     and public.conversation_stage(c) in ('enquiry', 'numbers_sent') then 'no_reply'
  end
  from public.conversation_alert_thresholds() t;
$$;

-- --------------------------------------------
-- The counts above the inbox: every private-message conversation the caller
-- can see (optionally one client's), per stage and per alert. Security
-- invoker, like needs_human_counts: RLS decides which rows are counted.
-- kind 'all' has one row; a stage or alert nobody is in has none.
-- --------------------------------------------
create function public.conversation_status_counts(p_client_id uuid default null)
returns table (kind text, key text, conversations bigint)
language sql
stable
security invoker
set search_path = public
as $$
  with visible as (
    select public.conversation_stage(c) as stage, public.conversation_alert(c) as alert
      from public.conversations c
     where c.thread <> 'comments'
       and (p_client_id is null or c.client_id = p_client_id)
  )
  select 'all', 'all', count(*) from visible
  union all
  select 'stage', stage, count(*) from visible where stage is not null group by stage
  union all
  select 'alert', alert, count(*) from visible where alert is not null group by alert;
$$;

-- --------------------------------------------
-- A person marks the upset alert handled. Security invoker: the update is the
-- caller's own, so RLS limits it to conversations they handle, and the
-- impersonation guard refuses it to a super admin viewing a customer.
-- Cleared through the conversation's newest message: an analysis of any
-- message already written cannot raise it again. Returns whether there was an
-- alert to clear.
-- --------------------------------------------
create function public.clear_conversation_upset(p_conversation_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
begin
  update public.conversations c
     set upset_since = null,
         upset_message_seq = null,
         upset_cleared_through_seq = coalesce((select max(m.seq) from public.messages m where m.conversation_id = c.id), 0),
         upset_cleared_by = (select auth.uid()),
         upset_cleared_at = now()
   where c.id = p_conversation_id
     and c.upset_since is not null;
  return found;
end;
$$;

revoke execute on function public.conversation_alert_thresholds() from public, anon;
revoke execute on function public.conversation_stage(public.conversations) from public, anon;
revoke execute on function public.conversation_alert(public.conversations) from public, anon;
revoke execute on function public.conversation_status_counts(uuid) from public, anon;
revoke execute on function public.clear_conversation_upset(uuid) from public, anon;
grant execute on function public.conversation_alert_thresholds() to authenticated, service_role;
grant execute on function public.conversation_stage(public.conversations) to authenticated, service_role;
grant execute on function public.conversation_alert(public.conversations) to authenticated, service_role;
grant execute on function public.conversation_status_counts(uuid) to authenticated, service_role;
grant execute on function public.clear_conversation_upset(uuid) to authenticated;

-- No index: the stage reads the open lead through idx_leads_conversation_created
-- (20261015100000), and the list is already read newest first by
-- idx_conversations_last_message. A filter on a stage or an alert walks that
-- order until it has its 100 rows.

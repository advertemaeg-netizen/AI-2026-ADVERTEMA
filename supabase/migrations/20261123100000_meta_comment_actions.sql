-- ============================================
-- WHO MODERATED WHICH COMMENT, AND WHAT META ANSWERED
-- (decided 2026-12-10)
-- ============================================
--
-- A manager can now reply to, hide, unhide and delete Instagram and Facebook
-- Page comments from the comments tab, and edit our own replies on Facebook.
-- Delete cannot be undone on Meta's side, and the server's
-- log goes with the container, so each attempt is kept here: who, which
-- comment, what, whether it worked, and Meta's answer. For a reply, comment_id
-- is the comment replied to; the new reply's id is in the response.
--
-- No comment text and no commenter's name or id. Written by the server alone
-- (service role), like meta_comment_replies. The actions refuse to call Meta
-- while this table cannot be read, so nothing is deleted unrecorded.
--
-- Locks: a new table, no backfill. The foreign keys briefly block writes (not
-- reads) on clients, channels and users until commit.
-- ============================================

create table public.meta_comment_actions (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients(id) on delete cascade,
  channel_id uuid not null references public.channels(id) on delete cascade,
  actor_id uuid references public.users(id) on delete set null,
  comment_id text not null,
  action text not null check (action in ('reply','edit','hide','unhide','delete')),
  ok boolean not null,
  response jsonb,
  created_at timestamptz not null default now()
);

create index idx_meta_comment_actions_client on public.meta_comment_actions (client_id, created_at);

alter table public.meta_comment_actions enable row level security;
-- No policy, on purpose: see the header.

revoke all on table public.meta_comment_actions from public, anon, authenticated;
grant all on table public.meta_comment_actions to service_role;

-- Impersonation is read-only on every table (tests/access/table-guards.test.ts)
create trigger block_impersonated_writes before insert or update or delete on public.meta_comment_actions
  for each statement execute function public.block_impersonated_writes();

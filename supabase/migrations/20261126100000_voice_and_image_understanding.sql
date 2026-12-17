-- ============================================================
-- UNDERSTANDING VOICE NOTES AND IMAGES: THE FIRST MIGRATION (2026-12-17).
--
-- PENDING: written, not applied. Nothing reads these columns yet, and the
-- code that will (the transcription call, the settings form, the pipeline)
-- is not deployed. APPLY BEFORE the commit that first selects
-- bot_settings.understand_voice: bot_settings_defaults() is a positional
-- row, so code written against the new shape fails on the old one.
--
-- What it does
--   1. bot_settings.understand_voice, understand_images: two per-client
--      switches, DEFAULT FALSE. Every client that exists, and every one
--      created from now on, has both off, which is today's behaviour
--      exactly (a voice note or an image is stored as a placeholder and
--      answered "text only"). bot_settings_defaults() gets the two values.
--   2. conversations.needs_human_reason accepts 'media_failed' (a voice note
--      or an image could not be read) and 'medical_image' (an image the
--      assistant is not to interpret). Both are only a MARK, like the
--      others: the bot keeps answering typed messages; only a person's reply
--      clears it (clear_needs_human, 20261018100000).
--   3. ai_usage.duration_seconds, model_pricing.price_per_minute_usd: audio
--      is billed by the minute, and the API returns the seconds. A row with
--      seconds and a model with a per-minute price is costed from those;
--      anything else keeps the per-token formula. gpt-transcribe is priced
--      here ($0.0045 a minute, OpenAI list price, 2026-12-17, its model
--      page), with 0 and 0 for the two token prices it does not have.
--   4. ai_usage.operation accepts 'transcription' (speech to text) and
--      'image_read' (the call that classifies and describes an image).
--
-- What it does NOT do
--   The storage bucket for images and its policies: that is the next
--   migration, with the deletion paths that must go with it.
--
-- Locks
--   add column with a constant default: no rewrite (PostgreSQL 11+), brief
--     ACCESS EXCLUSIVE on bot_settings, ai_usage, model_pricing.
--   the two check constraints are added NOT VALID and validated after: the
--     validation scans under SHARE UPDATE EXCLUSIVE, which lets reads and
--     writes go on. lock_timeout: if it gives up, run it again.
--   create or replace function: none on tables.
--
-- Rollback (nothing depends on these until the code ships)
--   alter table bot_settings drop column understand_voice, drop column understand_images;
--   restore bot_settings_defaults() from 20261030100000, prepare_ai_usage()
--   from 20261012120000; re-add the two check constraints without the new values
--   (after deleting any rows that use them); drop the two columns and the price row.
-- ============================================================

SET lock_timeout = '3s';

-- --------------------------------------------
-- 1. The two switches, off
-- --------------------------------------------
alter table public.bot_settings
  add column understand_voice boolean not null default false,
  add column understand_images boolean not null default false;

-- A new client's defaults: copied from 20261030100000 with the two values appended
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
    false  -- understand_images: off until the client switches it on
$$;

-- --------------------------------------------
-- 2. Two reasons a conversation is marked for a person
-- --------------------------------------------
alter table public.conversations drop constraint if exists conversations_needs_human_reason_check;
alter table public.conversations
  add constraint conversations_needs_human_reason_check
  check (needs_human_reason in ('service_down', 'limit_reached', 'inactive', 'no_answer', 'send_failed', 'media_failed', 'medical_image'))
  not valid;
alter table public.conversations validate constraint conversations_needs_human_reason_check;

-- --------------------------------------------
-- 3. Audio is billed by the minute
-- --------------------------------------------
alter table public.ai_usage
  add column duration_seconds numeric(10, 2) check (duration_seconds >= 0);

alter table public.model_pricing
  add column price_per_minute_usd numeric(10, 6) check (price_per_minute_usd >= 0);

-- USD per minute of audio (OpenAI list price, 2026-12-17). It has no token prices
insert into public.model_pricing (model, input_price_per_million, output_price_per_million, price_per_minute_usd) values
  ('gpt-transcribe', 0, 0, 0.0045)
on conflict (model) do nothing;

-- The cost of a row, per token as before, or per minute where the row has seconds and the model a per-minute price.
-- Copied from 20261012120000 with that one branch added.
create or replace function public.prepare_ai_usage()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_price public.model_pricing;
begin
  if new.client_id is not null then
    select c.organization_id into new.organization_id from public.clients c where c.id = new.client_id;
  end if;
  if new.total_tokens = 0 then
    new.total_tokens := new.prompt_tokens + new.completion_tokens;
  end if;
  if new.estimated_cost_usd is null then
    select * into v_price from public.model_pricing where model = new.model;
    if v_price.model is not null then
      if new.duration_seconds is not null and v_price.price_per_minute_usd is not null then
        -- Audio is billed by the minute, not by the token
        new.estimated_cost_usd := round(new.duration_seconds / 60.0 * v_price.price_per_minute_usd, 6);
      else
        new.estimated_cost_usd := round(
          (new.prompt_tokens * v_price.input_price_per_million
            + new.completion_tokens * v_price.output_price_per_million) / 1000000.0,
          6);
      end if;
    end if;
  end if;
  return new;
end;
$$;

-- --------------------------------------------
-- 4. The two new operations
-- --------------------------------------------
alter table public.ai_usage drop constraint if exists ai_usage_operation_check;
alter table public.ai_usage
  add constraint ai_usage_operation_check
  check (operation in ('chat_reply', 'lead_analysis', 'embedding', 'playground', 'bot_preview', 'transcription', 'image_read'))
  not valid;
alter table public.ai_usage validate constraint ai_usage_operation_check;

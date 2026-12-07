-- 2026-12-07 — Paid plans expire, and each payment is applied once
--
-- Before this, a captured payment set profiles.plan_id for good: a monthly plan
-- paid once never lapsed. And the webhook had no record of what it had already
-- applied, so a redelivered event ran again.
--
-- Apply in the SQL editor, or:
--   npx supabase db query --linked -f supabase/migrations/20261207_payment_hardening.sql

-- ---------------------------------------------------------------------------
-- 1. Expiry
--
-- Null means "does not expire": every plan set before this migration (manual
-- upgrades, invoiced customers) keeps working exactly as it did. Only payments
-- through the webhook set a date.
-- ---------------------------------------------------------------------------

alter table public.profiles add column if not exists plan_expires_at timestamptz;

-- The plan a user is actually on right now. Everything that gates on plan reads
-- this instead of plan_id, so a lapsed plan behaves as free everywhere at once.
create or replace function public.effective_plan(p_user_id uuid)
returns text as $$
  select case
    when p.plan_id is null then 'free'
    when p.plan_expires_at is not null and p.plan_expires_at < now() then 'free'
    else p.plan_id
  end
  from profiles p where p.id = p_user_id;
$$ language sql stable security definer;

create or replace function public.can_see_contacts()
returns boolean as $$
  select coalesce(
    (select p.role = 'admin' or coalesce(public.effective_plan(p.id), 'free') <> 'free'
       from profiles p where p.id = auth.uid()),
    false
  );
$$ language sql stable security definer;

-- Same body as 20260804, except the plan comes from effective_plan().
create or replace function public.check_lead_quota(p_user_id uuid)
returns json as $$
declare
  v_month_limit int;
  v_day_limit   int;
  v_month_used  int;
  v_day_used    int;
  v_plan        text;
  v_month_rem   int;
  v_day_rem     int;
begin
  v_plan := coalesce(public.effective_plan(p_user_id), 'free');

  select pl.leads_per_month, coalesce(pl.leads_per_day, 999999)
    into v_month_limit, v_day_limit
  from plans pl where pl.id = v_plan;

  if v_month_limit is null then v_month_limit := 10; end if;
  if v_day_limit   is null then v_day_limit   := 5;  end if;

  select
    count(*) filter (where l.created_at >= date_trunc('month', now())),
    count(*) filter (
      where (l.created_at at time zone 'Asia/Kolkata')::date
          = (now()         at time zone 'Asia/Kolkata')::date
    )
  into v_month_used, v_day_used
  from leads l
  where l.user_id = p_user_id
    and l.created_at >= timestamptz '2026-08-04'
    and coalesce(l.summary, '') not like '%unavailable%'
    and coalesce(l.summary, '') <> '';

  v_month_rem := case when v_month_limit < 0 then 999999
                      else greatest(v_month_limit - v_month_used, 0) end;
  v_day_rem   := greatest(v_day_limit - v_day_used, 0);

  return json_build_object(
    'plan',          v_plan,
    'limit',         v_month_limit,
    'used',          v_month_used,
    'remaining',     v_month_rem,
    'unlimited',     v_month_limit < 0,
    'day_limit',     v_day_limit,
    'day_used',      v_day_used,
    'day_remaining', v_day_rem,
    'allowed',       least(v_month_rem, v_day_rem),
    'blocked_by',    case when v_day_rem   <= 0 then 'daily'
                          when v_month_rem <= 0 then 'monthly'
                          else null end
  );
end;
$$ language plpgsql security definer;

-- Users must not be able to push their own expiry out. Same guard as
-- 20260930_close_plan_bypasses, with plan_expires_at added.
create or replace function public.guard_profile_privileged_columns()
returns trigger
language plpgsql
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.plan_id                := 'free';
    new.role                   := 'rep';
    new.leads_used             := 0;
    new.stripe_customer_id     := null;
    new.stripe_subscription_id := null;
    new.plan_expires_at        := null;
    return new;
  end if;

  if new.plan_id                is distinct from old.plan_id
  or new.role                   is distinct from old.role
  or new.leads_used             is distinct from old.leads_used
  or new.stripe_customer_id     is distinct from old.stripe_customer_id
  or new.stripe_subscription_id is distinct from old.stripe_subscription_id
  or new.plan_expires_at        is distinct from old.plan_expires_at then
    raise exception 'plan, role and usage can only be changed by the server'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Payments applied
--
-- One row per Razorpay payment the webhook has acted on. The primary key is
-- what makes a redelivered event a no-op. Service role only.
-- ---------------------------------------------------------------------------

create table if not exists public.payments (
  payment_id  text primary key,
  order_id    text not null,
  user_id     uuid not null references public.profiles(id),
  plan_id     text not null,
  amount      integer not null,
  currency    text not null,
  applied_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

alter table public.payments enable row level security;
revoke all on public.payments from anon, authenticated;

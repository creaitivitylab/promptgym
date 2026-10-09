-- M2 core: profiles, attempts, usage_daily.
-- Players (authenticated) can only read their own rows, and only player-safe columns.
-- Every write goes through the server with the service role (which bypasses RLS).
-- Supabase grants all privileges on new public tables to anon/authenticated by default,
-- so each table revokes everything first and grants back explicit columns.

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) <= 60),
  plan text not null default 'free' check (plan in ('free', 'pro')),
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles: select own" on public.profiles
  for select to authenticated
  using ((select auth.uid()) = id);

create policy "profiles: update own" on public.profiles
  for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (display_name) on public.profiles to authenticated; -- never plan
grant all on public.profiles to service_role;

-- Create a profile for every new auth user.
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id);
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Users who signed up before this migration.
insert into public.profiles (id) select id from auth.users on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- attempts
-- ---------------------------------------------------------------------------

create table public.attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  challenge_slug text not null,
  challenge_version int not null,
  executor_model text not null,
  judge_model text not null,
  judge_reasoning text not null,
  config jsonb not null,
  cache_key text not null,
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  player_result jsonb,
  outcome numeric(5, 2),
  quality numeric(5, 2),
  efficiency numeric(5, 2),
  total numeric(5, 2),
  capped boolean,
  cached_from uuid references public.attempts (id) on delete set null,
  error text, -- player-safe message only; details go to engine_result
  usage_day date not null default (now() at time zone 'utc')::date, -- quota day, for release_attempt
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  -- Private: never granted to players.
  engine_result jsonb,
  cost_usd numeric(10, 6) not null default 0,
  cost_unknown boolean not null default false
);

create index attempts_user_challenge_idx on public.attempts (user_id, challenge_slug, created_at desc);
create index attempts_cache_idx on public.attempts (cache_key) where status = 'done' and cached_from is null;
create index attempts_running_idx on public.attempts (created_at) where status = 'running';

alter table public.attempts enable row level security;

create policy "attempts: select own" on public.attempts
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.attempts from anon, authenticated;
grant select (
  id, user_id, challenge_slug, challenge_version, executor_model, config, status, player_result,
  outcome, quality, efficiency, total, capped, cached_from, error, created_at, finished_at
) on public.attempts to authenticated;
grant all on public.attempts to service_role;

-- ---------------------------------------------------------------------------
-- usage_daily
-- ---------------------------------------------------------------------------

create table public.usage_daily (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  attempts int not null default 0,
  cache_hits int not null default 0,
  cost_usd numeric(10, 6) not null default 0,
  cost_unknown_calls int not null default 0,
  primary key (user_id, day)
);

alter table public.usage_daily enable row level security;

create policy "usage_daily: select own" on public.usage_daily
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.usage_daily from anon, authenticated;
grant select (user_id, day, attempts, cache_hits) on public.usage_daily to authenticated; -- not cost
grant all on public.usage_daily to service_role;

-- ---------------------------------------------------------------------------
-- Quota and cost functions (service role only)
-- ---------------------------------------------------------------------------

-- Atomically take one attempt from today's (UTC) quota. False when the limit is reached.
create function public.reserve_attempt(p_user uuid, p_limit int)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempts int;
begin
  if p_limit <= 0 then
    return false;
  end if;
  insert into public.usage_daily as u (user_id, day, attempts)
  values (p_user, (now() at time zone 'utc')::date, 1)
  on conflict (user_id, day) do update
    set attempts = u.attempts + 1
    where u.attempts < p_limit
  returning u.attempts into v_attempts;
  return v_attempts is not null;
end;
$$;

-- Give an attempt back after a failed run (our failure, not the player's).
create function public.release_attempt(p_user uuid, p_day date)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.usage_daily
  set attempts = greatest(attempts - 1, 0)
  where user_id = p_user and day = p_day;
$$;

-- Log real cost (and cache hits) per user and day.
create function public.record_cost(p_user uuid, p_day date, p_cost numeric, p_unknown_calls int, p_cache_hit boolean)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.usage_daily as u (user_id, day, cost_usd, cost_unknown_calls, cache_hits)
  values (p_user, p_day, p_cost, p_unknown_calls, case when p_cache_hit then 1 else 0 end)
  on conflict (user_id, day) do update
    set cost_usd = u.cost_usd + excluded.cost_usd,
        cost_unknown_calls = u.cost_unknown_calls + excluded.cost_unknown_calls,
        cache_hits = u.cache_hits + excluded.cache_hits;
$$;

revoke execute on function public.reserve_attempt(uuid, int) from public, anon, authenticated;
revoke execute on function public.release_attempt(uuid, date) from public, anon, authenticated;
revoke execute on function public.record_cost(uuid, date, numeric, int, boolean) from public, anon, authenticated;
grant execute on function public.reserve_attempt(uuid, int) to service_role;
grant execute on function public.release_attempt(uuid, date) to service_role;
grant execute on function public.record_cost(uuid, date, numeric, int, boolean) to service_role;

-- «Світло» — графіки вимкнень Прикарпаттяобленерго + пуш-нагадування
-- Виконати один раз у Supabase → SQL Editor.

-- Графік по підчергах (джерело: be-svitlo.oe.if.ua)
create table if not exists public.schedules (
  queue          text not null,
  event_date     date not null,
  intervals      jsonb not null default '[]',   -- [{"from":"08:00","to":"10:30","status":1}]
  approved_since text,
  source_created text,
  fetched_at     timestamptz not null default now(),
  changed_at     timestamptz not null default now(),
  primary key (queue, event_date)
);

-- Історія змін графіка
create table if not exists public.schedule_changes (
  id            bigserial primary key,
  queue         text not null,
  event_date    date not null,
  old_intervals jsonb,
  new_intervals jsonb not null,
  changed_at    timestamptz not null default now()
);
create index if not exists schedule_changes_q on public.schedule_changes (queue, changed_at desc);

-- Пристрої, які отримують пуші (без реєстрації: ключ — endpoint пушу)
create table if not exists public.subscriptions (
  id             uuid primary key default gen_random_uuid(),
  endpoint       text not null unique,
  p256dh         text not null,
  auth           text not null,
  queue          text not null,
  before_off     int[] not null default '{30,5}',
  before_on      int[] not null default '{30,1}',
  notify_changes boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  last_push_at   timestamptz
);

-- Які нагадування вже надіслано (щоб не дублювати)
create table if not exists public.sent_reminders (
  sub_id  uuid not null references public.subscriptions(id) on delete cascade,
  key     text not null,
  sent_at timestamptz not null default now(),
  primary key (sub_id, key)
);

alter table public.schedules        enable row level security;
alter table public.schedule_changes enable row level security;
alter table public.subscriptions    enable row level security;
alter table public.sent_reminders   enable row level security;

-- Графік і зміни — публічні для читання (це відкриті дані обленерго)
drop policy if exists schedules_read on public.schedules;
create policy schedules_read on public.schedules for select to anon, authenticated using (true);
drop policy if exists changes_read on public.schedule_changes;
create policy changes_read on public.schedule_changes for select to anon, authenticated using (true);
-- subscriptions / sent_reminders: жодних політик — доступ лише через функції нижче та сервер

grant select on public.schedules, public.schedule_changes to anon, authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

create or replace function public._check_offsets(a int[]) returns int[] language plpgsql immutable as $$
declare r int[];
begin
  if a is null then return '{}'; end if;
  if array_length(a, 1) > 6 then raise exception 'Забагато нагадувань (максимум 6)'; end if;
  select coalesce(array_agg(distinct x order by x desc), '{}') into r from unnest(a) x;
  if exists (select 1 from unnest(r) x where x < 0 or x > 240) then raise exception 'Хвилини мають бути від 0 до 240'; end if;
  return r;
end $$;

create or replace function public.save_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_queue text,
  p_before_off int[], p_before_on int[], p_notify_changes boolean
) returns void language plpgsql security definer set search_path = public as $$
begin
  if p_endpoint is null or p_endpoint !~ '^https://' or length(p_endpoint) > 1000 then raise exception 'Невірна підписка'; end if;
  if p_queue !~ '^[1-6]\.[12]$' then raise exception 'Невідома черга'; end if;
  insert into subscriptions (endpoint, p256dh, auth, queue, before_off, before_on, notify_changes)
  values (p_endpoint, p_p256dh, p_auth, p_queue, _check_offsets(p_before_off), _check_offsets(p_before_on), coalesce(p_notify_changes, true))
  on conflict (endpoint) do update set
    p256dh = excluded.p256dh, auth = excluded.auth, queue = excluded.queue,
    before_off = excluded.before_off, before_on = excluded.before_on,
    notify_changes = excluded.notify_changes, updated_at = now();
end $$;

create or replace function public.delete_subscription(p_endpoint text)
returns void language sql security definer set search_path = public as $$
  delete from subscriptions where endpoint = p_endpoint;
$$;

grant execute on function public.save_subscription(text, text, text, text, int[], int[], boolean) to anon, authenticated;
grant execute on function public.delete_subscription(text) to anon, authenticated;

select 'svitlo ready' as status;

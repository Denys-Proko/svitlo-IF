-- «Світло»: секрет для виклику tick (генерує сама база) + запуск щохвилини
create table if not exists public.app_config (key text primary key, value text not null);
alter table public.app_config enable row level security;   -- без політик: читає лише сервер
grant all on public.app_config to service_role;
insert into public.app_config (key, value) values ('tick_secret', encode(extensions.gen_random_bytes(24), 'hex'))
  on conflict (key) do nothing;

create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('svitlo-tick') where exists (select 1 from cron.job where jobname = 'svitlo-tick');
select cron.schedule('svitlo-tick', '* * * * *', $$
  select net.http_post(
    url := 'https://quosxtzexstzhjamswnp.supabase.co/functions/v1/tick',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'apikey', 'sb_publishable_CYPZ8ccmUPxz-fuV2fyq7w_gtn23hGD',
      'x-tick-secret', (select value from public.app_config where key = 'tick_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
$$);
select jobname, schedule from cron.job where jobname = 'svitlo-tick';

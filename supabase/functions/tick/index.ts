// «Світло»: щохвилини (pg_cron) — перевіряє графік Прикарпаттяобленерго, фіксує зміни
// і надсилає пуш-нагадування. Захищено заголовком x-tick-secret (секрет у таблиці app_config).
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const API = "https://be-svitlo.oe.if.ua";
const QUEUES = ["1.1","1.2","2.1","2.2","3.1","3.2","4.1","4.2","5.1","5.2","6.1","6.2"];
const POLL_EVERY_MIN = 2;          // як часто питати обленерго
const WINDOW_MIN = 4;              // скільки хвилин після потрібного моменту ще можна надіслати пропущене нагадування

type Iv = { from: string; to: string; status: number };

function serviceKey(): string {
  const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (k) return k;
  try { const m = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); return Object.values(m)[0] as string; } catch { return ""; }
}

// ---------- час у Києві ----------
function kyivOffsetMin(utcMs: number): number {
  const s = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Kyiv", timeZoneName: "shortOffset" })
    .formatToParts(new Date(utcMs)).find(p => p.type === "timeZoneName")?.value ?? "GMT+2";
  const m = s.match(/GMT([+-]\d+)(?::(\d+))?/);
  return m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] ?? 0) : 120;
}
// "2026-12-14" + "08:30" (київський) → UTC мс; "24:00" = початок наступного дня
function kyivMs(isoDate: string, hm: string): number {
  const [y, mo, d] = isoDate.split("-").map(Number);
  const [h, mi] = hm.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ms = guess - kyivOffsetMin(guess) * 60000;
  ms = guess - kyivOffsetMin(ms) * 60000;
  return ms;
}
function kyivDateISO(utcMs: number): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" }).format(new Date(utcMs));
}
function kyivMinute(utcMs: number): number {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", minute: "2-digit" }).format(new Date(utcMs));
  return Number(p);
}
const toISO = (ddmmyyyy: string) => { const [d, m, y] = ddmmyyyy.split("."); return `${y}-${m}-${d}`; };
const human = (iso: string) => { const [, m, d] = iso.split("-"); return `${d}.${m}`; };
const norm = (a: Iv[]) => (a ?? []).map(i => ({ from: i.from, to: i.to, status: Number(i.status ?? 1) }))
  .sort((x, y) => x.from.localeCompare(y.from));
const ivText = (a: Iv[]) => a.length ? a.map(i => `${i.from}–${i.to}${i.status === 2 ? " (можливо)" : ""}`).join(", ") : "без вимкнень";

// ---------- 1. Опитування обленерго ----------
type Change = { queue: string; date: string; old: Iv[] | null; now: Iv[] };
// deno-lint-ignore no-explicit-any
async function poll(db: any): Promise<Change[]> {
  const changes: Change[] = [];
  const { data: stored } = await db.from("schedules").select("queue,event_date,intervals")
    .gte("event_date", kyivDateISO(Date.now() - 86400000));
  const have = new Map<string, Iv[]>((stored ?? []).map((r: any) => [`${r.queue}|${r.event_date}`, r.intervals as Iv[]]));
  const firstRun = have.size === 0;

  await Promise.all(QUEUES.map(async q => {
    let days: any[];
    try {
      const r = await fetch(`${API}/schedule-by-queue?queue=${q}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) return;
      days = await r.json();
      if (!Array.isArray(days)) return;
    } catch { return; }
    for (const day of days) {
      if (!day?.eventDate || !/^\d\d\.\d\d\.\d{4}$/.test(day.eventDate)) continue;
      const date = toISO(day.eventDate);
      const now = norm(day.queues?.[q] ?? []);
      const key = `${q}|${date}`;
      const old = have.get(key);
      const same = old && JSON.stringify(norm(old)) === JSON.stringify(now);
      const row: Record<string, unknown> = { queue: q, event_date: date, intervals: now, approved_since: day.scheduleApprovedSince ?? null, source_created: day.createdAt ?? null, fetched_at: new Date().toISOString() };
      if (!same) row.changed_at = new Date().toISOString();
      await db.from("schedules").upsert(row);
      if (!same) {
        await db.from("schedule_changes").insert({ queue: q, event_date: date, old_intervals: old ?? null, new_intervals: now });
        if (!firstRun) changes.push({ queue: q, date, old: old ?? null, now });
      }
    }
  }));
  return changes;
}

// ---------- 2. Події «вимкнуть / увімкнуть» з урахуванням переходу через північ ----------
type Ev = { start: number; end: number; from: string; to: string; date: string; status: number };
function outages(rows: { event_date: string; intervals: Iv[] }[]): Ev[] {
  const list: Ev[] = [];
  for (const r of rows) for (const i of norm(r.intervals)) {
    list.push({ start: kyivMs(r.event_date, i.from), end: kyivMs(r.event_date, i.to === "00:00" ? "24:00" : i.to), from: i.from, to: i.to, date: r.event_date, status: i.status });
  }
  list.sort((a, b) => a.start - b.start);
  const merged: Ev[] = [];
  for (const e of list) {
    const last = merged[merged.length - 1];
    if (last && e.start <= last.end) { if (e.end > last.end) { last.end = e.end; last.to = e.to; } }
    else merged.push({ ...e });
  }
  return merged;
}

function offText(m: number, e: Ev, q: string) {
  const when = `${e.from}–${e.to}`;
  const maybe = e.status === 2 ? "Можливе вимкнення" : "Вимкнуть світло";
  if (m === 0) return { title: `🔌 ${e.status === 2 ? "Можливе вимкнення зараз" : "Зараз вимкнуть світло"}`, body: `Черга ${q}: ${when}. 🛗 Не заходьте в ліфт.` };
  return { title: `⚡ ${maybe} через ${m} хв`, body: `Черга ${q}: ${when}. 🛗 Не заходьте в ліфт, зарядіть телефон і павербанк.` };
}
function onText(m: number, e: Ev, q: string) {
  if (m === 0) return { title: "💡 Світло має з'явитися", body: `Черга ${q}: вимкнення до ${e.to} закінчилось.` };
  return { title: `💡 Світло з'явиться через ${m} хв`, body: `Черга ${q}: о ${e.to}.` };
}

Deno.serve(async (req) => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey(), { auth: { persistSession: false } });
  // секрет генерує сама база (таблиця app_config), його ж надсилає pg_cron
  const { data: cfg } = await db.from("app_config").select("value").eq("key", "tick_secret").maybeSingle();
  const secret = cfg?.value ?? Deno.env.get("TICK_SECRET");
  if (!secret || req.headers.get("x-tick-secret") !== secret) return new Response("forbidden", { status: 403 });
  webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com", Deno.env.get("VAPID_PUBLIC_KEY")!, Deno.env.get("VAPID_PRIVATE_KEY")!);

  const nowMs = Date.now();
  const force = new URL(req.url).searchParams.has("poll");
  const doPoll = force || kyivMinute(nowMs) % POLL_EVERY_MIN === 0;
  const changes = doPoll ? await poll(db) : [];

  const today = kyivDateISO(nowMs), tomorrow = kyivDateISO(nowMs + 86400000), yesterday = kyivDateISO(nowMs - 86400000);
  const { data: rows } = await db.from("schedules").select("queue,event_date,intervals").in("event_date", [yesterday, today, tomorrow]);
  const byQueue = new Map<string, Ev[]>();
  for (const q of QUEUES) byQueue.set(q, outages((rows ?? []).filter(r => r.queue === q) as any));

  const { data: subs } = await db.from("subscriptions").select("*");
  let sent = 0, removed = 0;

  for (const s of subs ?? []) {
    const msgs: { key: string | null; title: string; body: string; tag: string }[] = [];

    // а) графік змінився
    if (s.notify_changes) for (const c of changes.filter(c => c.queue === s.queue)) {
      const isNewDay = !c.old;
      msgs.push({
        key: null, tag: `change-${c.date}`,
        title: isNewDay ? `📅 Графік на ${human(c.date)} опубліковано` : `🔄 Графік на ${human(c.date)} оновили!`,
        body: `Черга ${s.queue}: ${ivText(c.now)}${!isNewDay && c.old ? `\nБуло: ${ivText(c.old)}` : ""}`,
      });
    }

    // б) нагадування
    for (const e of byQueue.get(s.queue) ?? []) {
      for (const m of s.before_off ?? []) {
        const t = e.start - m * 60000;
        if (nowMs >= t && nowMs < t + WINDOW_MIN * 60000 && nowMs < e.start + 60000)
          msgs.push({ key: `${e.date} ${e.from} off ${m}`, tag: `off-${e.start}`, ...offText(m, e, s.queue) });
      }
      for (const m of s.before_on ?? []) {
        const t = e.end - m * 60000;
        if (nowMs >= t && nowMs < t + WINDOW_MIN * 60000 && nowMs >= e.start)
          msgs.push({ key: `${e.date} ${e.to} on ${m} ${e.start}`, tag: `on-${e.end}`, ...onText(m, e, s.queue) });
      }
    }

    for (const msg of msgs) {
      if (msg.key) {
        const { error } = await db.from("sent_reminders").insert({ sub_id: s.id, key: msg.key });
        if (error) continue; // уже надсилали
      }
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: msg.title, body: msg.body, tag: msg.tag, url: "./" }), { TTL: 600, urgency: "high" });
        sent++;
        await db.from("subscriptions").update({ last_push_at: new Date().toISOString() }).eq("id", s.id);
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) { await db.from("subscriptions").delete().eq("id", s.id); removed++; break; }
        console.error("push failed", err?.statusCode, err?.body);
      }
    }
  }

  // прибирання
  if (kyivMinute(nowMs) === 7) {
    await db.from("sent_reminders").delete().lt("sent_at", new Date(nowMs - 3 * 86400000).toISOString());
    await db.from("schedules").delete().lt("event_date", kyivDateISO(nowMs - 14 * 86400000));
  }

  return Response.json({ polled: doPoll, changes: changes.length, subs: subs?.length ?? 0, sent, removed });
});

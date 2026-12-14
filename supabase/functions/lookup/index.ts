// «Світло»: визначити підчергу за особовим рахунком (проксі до be-svitlo.oe.if.ua, бо в нього немає CORS)
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, apikey, authorization, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });
  try {
    const { account } = await req.json();
    const acc = String(account ?? "").replace(/\s+/g, "");
    if (!/^\d{5,20}$/.test(acc)) return json({ error: "Введіть номер особового рахунку (лише цифри)" }, 400);
    const r = await fetch("https://be-svitlo.oe.if.ua/schedule-by-search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ accountNumber: acc, userSearchChoice: "pob", address: "" }),
      signal: AbortSignal.timeout(12000),
    });
    if (r.status === 204) return json({ error: "Цей рахунок не входить у жодну чергу графіка погодинних вимкнень" }, 404);
    if (r.status === 404) return json({ error: "Рахунок не знайдено" }, 404);
    if (!r.ok) return json({ error: `Обленерго відповіло помилкою ${r.status}` }, 502);
    const data = await r.json();
    const days = Array.isArray(data) ? data : [data];
    const queue = days.flatMap((d: any) => Object.keys(d?.queues ?? {})).find((q: string) => /^[1-6]\.[12]$/.test(q))
      ?? (typeof data?.queue === "string" ? data.queue : null);
    if (!queue) return json({ error: "Не вдалося визначити чергу — оберіть її вручну" }, 404);
    return json({ queue });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

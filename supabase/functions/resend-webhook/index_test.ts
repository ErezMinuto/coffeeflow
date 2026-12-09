// Concurrency test for resend-webhook's campaign counters, run against a fake
// PostgREST that answers slowly enough for overlapping webhooks to interleave.
//
//   deno run --allow-net --allow-env supabase/functions/resend-webhook/index_test.ts
//
// The handler used to read open_count, add 1 in JS and write it back, so two
// opens arriving together counted once. It now calls increment_campaign_stat,
// which the fake applies atomically, as Postgres does. The fake also records any
// direct write to campaigns, which must no longer happen.

const PORT_DB = 8793;
const PORT_FN = 8000;   // std@0.168.0 serve() default
const SECRET_BYTES = new TextEncoder().encode("resend-webhook-test-secret");
const SECRET = "whsec_" + btoa(String.fromCharCode(...SECRET_BYTES));

Deno.env.set("SUPABASE_URL", `http://localhost:${PORT_DB}`);
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role");
Deno.env.set("RESEND_WEBHOOK_SECRET", SECRET);
Deno.env.set("RESEND_API_KEY", "re_test");

// ── the fake backend ────────────────────────────────────────────────────────

const CAMPAIGN_ID = 42;
let campaign = { id: CAMPAIGN_ID, open_count: 0, click_count: 0, bounce_count: 0 } as Record<string, number>;
let events: Array<Record<string, unknown>> = [];
let rpcCalls: string[] = [];
let campaignWrites = 0;
let sentLookups = new Map<string, number>();
let contactUpdates: string[] = [];
// ops_profile 'resend_optout_mirror' row (undefined = no row) and the calls
// the handler made to api.resend.com (stubbed below, never the real API).
let optoutCfg: unknown = undefined;
let resendCalls: string[] = [];

function reset() {
  campaign = { id: CAMPAIGN_ID, open_count: 0, click_count: 0, bounce_count: 0 };
  events = [];
  rpcCalls = [];
  campaignWrites = 0;
  sentLookups = new Map();
  contactUpdates = [];
  optoutCfg = undefined;
  resendCalls = [];
}

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://api.resend.com/")) {
    const method = init?.method ?? "GET";
    resendCalls.push(`${method} ${url.replace("https://api.resend.com", "")}`);
    const body = method === "GET" ? { object: "contact", unsubscribed: false } : { id: "c1" };
    return Promise.resolve(json(body));
  }
  return realFetch(input, init);
}) as typeof fetch;

const jitter = () => new Promise(r => setTimeout(r, Math.random() * 15));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve({ port: PORT_DB, onListen() {} }, async (req) => {
  const url = new URL(req.url);
  const p = url.searchParams;
  await jitter();

  if (url.pathname === "/rest/v1/campaign_events" && req.method === "GET") {
    const id = (p.get("resend_email_id") ?? "").replace(/^eq\./, "");
    const type = (p.get("event_type") ?? "").replace(/^eq\./, "");
    if (type === "sent") {
      // "late-*": the sender writes the sent row only after the webhook's
      // first lookup, as when Resend reports before the batch's rows land.
      const seen = (sentLookups.get(id) ?? 0) + 1;
      sentLookups.set(id, seen);
      const has = id.startsWith("sent-") || (id.startsWith("late-") && seen > 1);
      const row = has ? { campaign_id: CAMPAIGN_ID, user_id: "u1" } : null;
      const wantsObject = req.headers.get("accept")?.includes("vnd.pgrst.object") ?? false;
      if (wantsObject) return row ? json(row) : json({ code: "PGRST116", message: "no rows" }, 406);
      return json(row ? [row] : []);
    }
    return json(events.filter(e => e.resend_email_id === id && e.event_type === type).map(() => ({ id: 1 })));
  }
  if (url.pathname === "/rest/v1/campaign_events" && req.method === "POST") {
    events.push(await req.json());
    return new Response(null, { status: 201 });
  }
  if (url.pathname === "/rest/v1/campaign_events" && req.method === "PATCH") {
    // UPDATE … WHERE resend_email_id = ? AND event_type = ? AND campaign_id IS NULL
    const id = (p.get("resend_email_id") ?? "").replace(/^eq\./, "");
    const type = (p.get("event_type") ?? "").replace(/^eq\./, "");
    const onlyNull = p.get("campaign_id") === "is.null";
    const patch = await req.json();
    const hit = events.filter(e =>
      e.resend_email_id === id && e.event_type === type && (!onlyNull || e.campaign_id == null));
    for (const e of hit) Object.assign(e, patch);
    return json(hit.map(() => ({ id: 1 })));
  }
  if (url.pathname === "/rest/v1/rpc/increment_campaign_stat" && req.method === "POST") {
    const { p_campaign_id, p_column } = await req.json();
    rpcCalls.push(p_column);
    if (!["open_count", "click_count", "bounce_count"].includes(p_column)) {
      return json({ code: "22023", message: "column not allowed" }, 400);
    }
    if (p_campaign_id !== CAMPAIGN_ID) return json(null);
    campaign[p_column] += 1;   // single step, like UPDATE … SET c = c + 1
    return json(campaign[p_column]);
  }
  if (url.pathname === "/rest/v1/campaigns") {
    if (req.method === "PATCH") {
      // The old code path: write back whatever JS computed from its earlier read.
      campaignWrites++;
      Object.assign(campaign, await req.json());
    }
    return json(req.headers.get("accept")?.includes("object") ? campaign : [campaign]);
  }
  if (url.pathname === "/rest/v1/ops_profile" && req.method === "GET") {
    const row = optoutCfg === undefined ? null : { value: optoutCfg };
    const wantsObject = req.headers.get("accept")?.includes("vnd.pgrst.object") ?? false;
    if (wantsObject) return row ? json(row) : json({ code: "PGRST116", message: "no rows" }, 406);
    return json(row ? [row] : []);
  }
  if (url.pathname === "/rest/v1/system_logs") return new Response(null, { status: 201 });
  if (url.pathname === "/rest/v1/marketing_contacts") {
    if (req.method === "PATCH") contactUpdates.push((p.get("email") ?? "").replace(/^eq\./, ""));
    return json([]);
  }
  return json({ message: `unexpected ${req.method} ${url.pathname}` }, 404);
});

await import("./index.ts");

// ── helpers ─────────────────────────────────────────────────────────────────

async function sign(id: string, ts: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", SECRET_BYTES, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return "v1," + btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function webhook(type: string, emailId: string, extra: Record<string, unknown> = {}): Promise<number> {
  const body = JSON.stringify({ type, data: { email_id: emailId, to: ["a@example.com"], ...extra } });
  const id = crypto.randomUUID();
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`http://localhost:${PORT_FN}/`, {
    method: "POST",
    body,
    headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": await sign(id, ts, body) },
  });
  await res.body?.cancel();
  return res.status;
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

// ── tests ───────────────────────────────────────────────────────────────────

{
  reset();
  const N = 25;
  const statuses = await Promise.all(
    Array.from({ length: N }, (_, i) => webhook(i % 5 === 0 ? "email.clicked" : "email.opened", `sent-${i}`)),
  );
  check("all concurrent webhooks answered 200", statuses.every(s => s === 200), statuses.join(","));
  check("every open counted", campaign.open_count === 20, `open_count=${campaign.open_count}`);
  check("every click counted", campaign.click_count === 5, `click_count=${campaign.click_count}`);
  check("no read-then-write on campaigns", campaignWrites === 0, `PATCH count=${campaignWrites}`);
}

{
  reset();
  const statuses = await Promise.all([
    webhook("email.delivered", "sent-1"),   // not a counted event
    webhook("email.opened", "orphan-1"),    // no campaign behind it
  ]);
  check("uncounted events still answered 200", statuses.every(s => s === 200), statuses.join(","));
  check("no counter call without a counted event + campaign", rpcCalls.length === 0, rpcCalls.join(","));
}

{
  reset();
  // Resend reports before generate-campaign has written the batch's sent rows.
  const statuses = await Promise.all([
    webhook("email.opened", "late-1"),
    webhook("email.delivered", "late-2"),
  ]);
  check("late events answered 200", statuses.every(s => s === 200), statuses.join(","));
  const open = events.find(e => e.resend_email_id === "late-1");
  const del = events.find(e => e.resend_email_id === "late-2");
  check("late open linked to its campaign on the re-check", open?.campaign_id === CAMPAIGN_ID, `campaign_id=${open?.campaign_id}`);
  check("late delivered linked to its campaign on the re-check", del?.campaign_id === CAMPAIGN_ID, `campaign_id=${del?.campaign_id}`);
  check("late open counted once", campaign.open_count === 1, `open_count=${campaign.open_count}`);
}

{
  reset();
  // A true orphan (no sent row ever) stays NULL and is not counted.
  await webhook("email.opened", "orphan-2");
  const ev = events.find(e => e.resend_email_id === "orphan-2");
  check("orphan stays unlinked", ev?.campaign_id == null, `campaign_id=${ev?.campaign_id}`);
  check("orphan not counted", campaign.open_count === 0, `open_count=${campaign.open_count}`);
}

{
  reset();
  // Resend's bounce types are "Permanent" / "Transient" (capitalised).
  await webhook("email.bounced", "sent-b1", { bounce: { type: "Permanent", message: "no such user" } });
  check("Permanent bounce unsubscribes the address", contactUpdates.length === 1, contactUpdates.join(","));
  reset();
  await webhook("email.bounced", "sent-b2", { bounce: { type: "Transient", message: "mailbox full" } });
  check("Transient bounce keeps the address", contactUpdates.length === 0, contactUpdates.join(","));
}

{
  // Resend opt-out mirror (ops_profile 'resend_optout_mirror').
  reset();
  await webhook("email.complained", "sent-c1");
  check("complaint opts out locally", contactUpdates.length === 1, contactUpdates.join(","));
  check("no ops_profile row: Resend untouched", resendCalls.length === 0, resendCalls.join(","));

  reset();
  optoutCfg = { enabled: true, dry_run: true };
  await webhook("email.complained", "sent-c2");
  check("dry run: reads the contact, writes nothing",
    resendCalls.join(",") === "GET /contacts/a%40example.com", resendCalls.join(","));

  reset();
  optoutCfg = { enabled: true, dry_run: false };
  await webhook("email.bounced", "sent-b3", { bounce: { type: "Permanent", message: "no such user" } });
  check("live, hard bounce: reads then PATCHes the Resend contact",
    resendCalls.join(",") === "GET /contacts/a%40example.com,PATCH /contacts/a%40example.com", resendCalls.join(","));

  reset();
  optoutCfg = { enabled: true, dry_run: false };
  await webhook("email.bounced", "sent-b4", { bounce: { type: "Transient", message: "mailbox full" } });
  check("live, transient bounce: Resend untouched", resendCalls.length === 0, resendCalls.join(","));

  reset();
  optoutCfg = { enabled: false, dry_run: false };
  await webhook("email.complained", "sent-c3");
  check("enabled:false: Resend untouched", resendCalls.length === 0, resendCalls.join(","));

  reset();
  optoutCfg = { enabled: true, dry_run: false };
  // Make the mirror throw outside its own catches: createLogger() calls
  // crypto.randomUUID(). The first call is the test's own svix-id.
  const realUuid = crypto.randomUUID.bind(crypto);
  let uuidCalls = 0;
  crypto.randomUUID = (() => {
    if (++uuidCalls > 1) throw new Error("uuid exploded");
    return realUuid();
  }) as typeof crypto.randomUUID;
  let status = 0;
  try { status = await webhook("email.complained", "sent-c4"); } finally { crypto.randomUUID = realUuid; }
  check("the mirror really threw", uuidCalls >= 2, `randomUUID calls=${uuidCalls}`);
  check("a throw inside the mirror still answers 200", status === 200, `status=${status}`);
}

console.log(failures === 0 ? "\nall passed" : `\n${failures} failed`);
Deno.exit(failures === 0 ? 0 : 1);

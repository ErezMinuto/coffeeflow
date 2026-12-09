import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { mirrorOptoutToResend, parseOptoutConfig } from "./resend_optout.ts";

interface Call { url: string; method: string; body: unknown; auth: string | null }

function fakeFetch(responses: Array<{ status: number; body: string } | Error>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
      auth: new Headers(init?.headers).get("Authorization"),
    });
    const r = responses.shift();
    if (!r) throw new Error("unexpected fetch");
    if (r instanceof Error) throw r;
    return new Response(r.body, { status: r.status });
  }) as typeof fetch;
  return { fn, calls };
}

const LIVE = { enabled: true, dryRun: false };
const DRY = { enabled: true, dryRun: true };
const subscribed = { status: 200, body: '{"object":"contact","email":"a@b.co","unsubscribed":false}' };
const unsubscribed = { status: 200, body: '{"object":"contact","email":"a@b.co","unsubscribed":true}' };

Deno.test("parseOptoutConfig: missing or bad value is off; dry_run defaults to true", () => {
  assertEquals(parseOptoutConfig(undefined), { enabled: false, dryRun: true });
  assertEquals(parseOptoutConfig(null), { enabled: false, dryRun: true });
  assertEquals(parseOptoutConfig("yes"), { enabled: false, dryRun: true });
  assertEquals(parseOptoutConfig({ enabled: "true" }), { enabled: false, dryRun: true });
  assertEquals(parseOptoutConfig({ enabled: true }), { enabled: true, dryRun: true });
  assertEquals(parseOptoutConfig({ enabled: true, dry_run: "false" }), { enabled: true, dryRun: true });
  assertEquals(parseOptoutConfig({ enabled: true, dry_run: false }), { enabled: true, dryRun: false });
});

Deno.test("off: no request at all", async () => {
  const f = fakeFetch([]);
  const r = await mirrorOptoutToResend("a@b.co", { enabled: false, dryRun: false }, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "off");
  assertEquals(f.calls.length, 0);
});

Deno.test("live, subscribed: reads then PATCHes unsubscribed:true on the top-level path", async () => {
  const f = fakeFetch([subscribed, { status: 200, body: '{"id":"c1"}' }]);
  const r = await mirrorOptoutToResend(" X+Y@B.co ", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r, { outcome: "unsubscribed", previous: false });
  assertEquals(f.calls.map(c => c.method), ["GET", "PATCH"]);
  for (const c of f.calls) {
    assertEquals(c.url, "https://api.resend.com/contacts/x%2By%40b.co");
    assertEquals(c.auth, "Bearer re_x");
  }
  assertEquals(f.calls[1].body, { unsubscribed: true });
});

Deno.test("dry run, subscribed: reads only, reports would_unsubscribe", async () => {
  const f = fakeFetch([subscribed]);
  const r = await mirrorOptoutToResend("a@b.co", DRY, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r, { outcome: "would_unsubscribe", previous: false });
  assertEquals(f.calls.map(c => c.method), ["GET"]);
});

Deno.test("already unsubscribed in Resend: no PATCH", async () => {
  const f = fakeFetch([unsubscribed]);
  const r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r, { outcome: "already", previous: true });
  assertEquals(f.calls.length, 1);
});

Deno.test("contact not in Resend: not_found, no PATCH", async () => {
  const f = fakeFetch([{ status: 404, body: '{"message":"Contact not found"}' }]);
  const r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "not_found");
  assertEquals(f.calls.length, 1);
});

Deno.test("GET error or a response without the flag: error, no PATCH", async () => {
  let f = fakeFetch([{ status: 500, body: "boom" }]);
  let r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "error");
  assert(r.error?.includes("GET 500"));
  assertEquals(f.calls.length, 1);

  f = fakeFetch([{ status: 200, body: '{"object":"contact"}' }]);
  r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "error");
  assertEquals(f.calls.length, 1);
});

Deno.test("PATCH failure keeps the previous value and reports the error", async () => {
  const f = fakeFetch([subscribed, { status: 422, body: "nope" }]);
  const r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "error");
  assertEquals(r.previous, false);
  assert(r.error?.includes("PATCH 422"));
});

Deno.test("network error is caught", async () => {
  const f = fakeFetch([new Error("connection reset")]);
  const r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "re_x", fetchFn: f.fn });
  assertEquals(r.outcome, "error");
  assert(r.error?.includes("connection reset"));
});

Deno.test("missing API key: error, no request", async () => {
  const f = fakeFetch([]);
  const r = await mirrorOptoutToResend("a@b.co", LIVE, { apiKey: "", fetchFn: f.fn });
  assertEquals(r.outcome, "error");
  assertEquals(f.calls.length, 0);
});

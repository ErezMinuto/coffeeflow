import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { pushToResendAudience } from "./resend_audience.ts";

interface Call { url: string; method: string; body: any; auth: string | null }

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

const opts = (fetchFn: typeof fetch) => ({ apiKey: "re_test", audienceId: "aud_1", fetchFn, retryDelayMs: 0 });

Deno.test("new contact: one POST to the audience, no PATCH", async () => {
  const f = fakeFetch([{ status: 200, body: '{"id":"c1"}' }]);
  const r = await pushToResendAudience("a@b.co", "Dana Levi Cohen", opts(f.fn));
  assertEquals(r, { ok: true });
  assertEquals(f.calls.length, 1);
  assertEquals(f.calls[0].url, "https://api.resend.com/audiences/aud_1/contacts");
  assertEquals(f.calls[0].method, "POST");
  assertEquals(f.calls[0].auth, "Bearer re_test");
  assertEquals(f.calls[0].body, {
    email: "a@b.co", first_name: "Dana", last_name: "Levi Cohen", unsubscribed: false,
  });
});

Deno.test("existing (previously unsubscribed) contact: 422 then top-level PATCH unsubscribed:false", async () => {
  const f = fakeFetch([
    { status: 422, body: '{"name":"validation_error","message":"Contact already exists"}' },
    { status: 200, body: '{"id":"c1"}' },
  ]);
  const r = await pushToResendAudience("x+y@b.co", undefined, opts(f.fn));
  assertEquals(r, { ok: true, resubscribed: true, patchAttempts: 1 });
  assertEquals(f.calls.length, 2);
  // Top-level path — the audience-nested one 404s for existing contacts.
  assertEquals(f.calls[1].url, "https://api.resend.com/contacts/x%2By%40b.co");
  assertEquals(f.calls[1].method, "PATCH");
  assertEquals(f.calls[1].auth, "Bearer re_test");
  assertEquals(f.calls[1].body, { unsubscribed: false });
});

Deno.test("duplicate wording variant also triggers the PATCH", async () => {
  const f = fakeFetch([
    { status: 422, body: "duplicate contact" },
    { status: 200, body: "{}" },
  ]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.resubscribed, true);
  assertEquals(f.calls[1].method, "PATCH");
});

Deno.test("PATCH failure is reported with step 'patch' after one retry, not swallowed as success", async () => {
  const f = fakeFetch([
    { status: 422, body: "Contact already exists" },
    { status: 500, body: "boom" },
    { status: 503, body: "still down" },
  ]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(r.step, "patch");
  assertEquals(r.patchAttempts, 2);
  assert(r.error?.includes("PATCH 503"));
  assertEquals(f.calls.length, 3);
});

Deno.test("transient PATCH failure (429) is retried once and then succeeds", async () => {
  const f = fakeFetch([
    { status: 422, body: "Contact already exists" },
    { status: 429, body: "rate limited" },
    { status: 200, body: "{}" },
  ]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r, { ok: true, resubscribed: true, patchAttempts: 2 });
  assertEquals(f.calls.map(c => c.method), ["POST", "PATCH", "PATCH"]);
});

Deno.test("PATCH network error is retried once, and reported as step 'patch' if it fails again", async () => {
  const f = fakeFetch([
    { status: 422, body: "Contact already exists" },
    new Error("connection reset"),
    new Error("connection reset again"),
  ]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(r.step, "patch");
  assert(r.error?.includes("connection reset again"));
});

Deno.test("permanent PATCH failure (401) is not retried", async () => {
  const f = fakeFetch([
    { status: 422, body: "Contact already exists" },
    { status: 401, body: "unauthorized" },
  ]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(r.step, "patch");
  assertEquals(r.patchAttempts, 1);
  assertEquals(f.calls.length, 2);
});

Deno.test("422 that is not a duplicate: error, no PATCH", async () => {
  const f = fakeFetch([{ status: 422, body: "Invalid email" }]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(f.calls.length, 1);
});

Deno.test("other POST errors: error, no PATCH", async () => {
  const f = fakeFetch([{ status: 401, body: "unauthorized" }]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(r.step, "post");
  assert(r.error?.includes("POST 401"));
  assertEquals(f.calls.length, 1);
});

Deno.test("network error is caught (form submission must not fail)", async () => {
  const f = fakeFetch([new Error("connection reset")]);
  const r = await pushToResendAudience("a@b.co", "", opts(f.fn));
  assertEquals(r.ok, false);
  assertEquals(r.step, "post");
  assert(r.error?.includes("connection reset"));
});

Deno.test("missing API key: no request at all", async () => {
  const f = fakeFetch([]);
  const r = await pushToResendAudience("a@b.co", "", { apiKey: "", audienceId: "aud_1", fetchFn: f.fn });
  assertEquals(r.ok, false);
  assertEquals(f.calls.length, 0);
});

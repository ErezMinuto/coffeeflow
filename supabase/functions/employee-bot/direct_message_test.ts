import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { MAX_DM_LENGTH, parseDirectMessage, refuseRecipient, sendDirectMessage } from "./direct_message.ts";

const VALID = { employee_id: 7, name: "דנה כהן", text: "שלום" };
const EMP = { id: 7, name: "דנה כהן", active: true, telegram_id: 123456 };

Deno.test("parse: previews unless send is exactly true", () => {
  assertEquals(parseDirectMessage(VALID), { employeeId: 7, name: "דנה כהן", text: "שלום", send: false });
  for (const send of ["true", 1, null, false]) {
    assertEquals((parseDirectMessage({ ...VALID, send }) as { send: boolean }).send, false);
  }
  assertEquals((parseDirectMessage({ ...VALID, send: true }) as { send: boolean }).send, true);
});

Deno.test("parse: rejects bad input", () => {
  for (const bad of [
    null, [], "x", {}, { ...VALID, employee_id: "7" }, { ...VALID, employee_id: 0 }, { ...VALID, employee_id: 1.5 },
    { ...VALID, name: " " }, { ...VALID, text: "  " }, { ...VALID, text: "א".repeat(MAX_DM_LENGTH + 1) },
  ]) assert("error" in parseDirectMessage(bad), JSON.stringify(bad)?.slice(0, 60));
});

Deno.test("recipient: only the named, active employee's private chat", () => {
  assertEquals(refuseRecipient(EMP, "דנה כהן"), null);
  assertEquals(refuseRecipient({ ...EMP, telegram_id: "123456" }, "דנה כהן"), null);
  assert(refuseRecipient(null, "דנה כהן"));
  assert(refuseRecipient(EMP, "דנה לוי"));
  assert(refuseRecipient({ ...EMP, active: false }, "דנה כהן"));
  assert(refuseRecipient({ ...EMP, active: null }, "דנה כהן"));
  assert(refuseRecipient({ ...EMP, telegram_id: null }, "דנה כהן"));
  assert(refuseRecipient({ ...EMP, telegram_id: -100123 }, "דנה כהן"));
});

const opts = (fetchFn: typeof fetch) => ({ token: "TOKEN", chatId: "123456", text: "<b> & שלום", keyboard: { k: 1 }, fetchFn });

Deno.test("send: exact text and keyboard, no parse_mode, one call", async () => {
  const bodies: unknown[] = [];
  const r = await sendDirectMessage(opts((_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Promise.resolve(Response.json({ ok: true, result: { message_id: 55 } }));
  }));
  assertEquals(r, { ok: true, sent: 1, message_id: 55 });
  assertEquals(bodies, [{ chat_id: "123456", text: "<b> & שלום", reply_markup: { k: 1 } }]);
});

Deno.test("send: 403 is reported and not retried", async () => {
  let calls = 0;
  const r = await sendDirectMessage(opts(() => {
    calls++;
    return Promise.resolve(Response.json({ ok: false, error_code: 403, description: "Forbidden" }, { status: 403 }));
  }));
  assertEquals(calls, 1);
  assertEquals(r.ok, false);
  assertEquals((r as { error_code: number }).error_code, 403);
});

Deno.test("send: a network error or unreadable reply is unknown, and never leaks the token", async () => {
  const unknown = { ok: false, sent: null, reason: "delivery unknown" } as const;
  assertEquals(await sendDirectMessage(opts((u) => Promise.reject(new Error(`failed for ${u}`)))), unknown);
  assertEquals(await sendDirectMessage(opts(() => Promise.resolve(new Response("<html>", { status: 502 })))), unknown);
});

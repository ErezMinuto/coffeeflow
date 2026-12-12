import { assert, assertEquals } from "jsr:@std/assert@1";
import { emptyAnswerFallback, isEmptyAnswer, RETRY_NUDGE_HE, withRetryNudge } from "./strategist_answer.ts";

Deno.test("isEmptyAnswer", () => {
  assert(isEmptyAnswer(""));
  assert(isEmptyAnswer("  \n "));
  assert(isEmptyAnswer(undefined));
  assert(!isEmptyAnswer("שלום"));
});

Deno.test("nudge joins a string user turn without adding a turn", () => {
  const msgs = [{ role: "user", content: "מה המצב?" }];
  const out = withRetryNudge(msgs);
  assertEquals(out.length, 1);
  assertEquals(out[0].content, [
    { type: "text", text: "מה המצב?" },
    { type: "text", text: RETRY_NUDGE_HE },
  ]);
  assertEquals(msgs[0].content, "מה המצב?"); // input untouched
});

Deno.test("nudge keeps tool_result blocks first in the user turn", () => {
  const tr = { type: "tool_result", tool_use_id: "t1", content: "{}" };
  const msgs = [
    { role: "user", content: "q" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
    { role: "user", content: [tr] },
  ];
  const out = withRetryNudge(msgs);
  assertEquals(out.length, 3);
  assertEquals(out[2].content, [tr, { type: "text", text: RETRY_NUDGE_HE }]);
  assertEquals((msgs[2].content as unknown[]).length, 1);
});

Deno.test("nudge after an assistant turn becomes a new user turn", () => {
  const out = withRetryNudge([{ role: "user", content: "q" }, { role: "assistant", content: "a" }]);
  assertEquals(out.at(-1), { role: "user", content: RETRY_NUDGE_HE });
});

Deno.test("fallback is never empty and names tools once", () => {
  assert(emptyAnswerFallback([]).includes("שום פעולה לא בוצעה"));
  const t = emptyAnswerFallback(["draft_meta_campaign", "draft_meta_campaign", "get_x"]);
  assert(t.includes("draft_meta_campaign, get_x"));
});

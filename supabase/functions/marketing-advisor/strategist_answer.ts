// meta_ads_strategist (the dashboard's "מוח שיווקי" chat) must never answer
// with an empty string. On 2026-12-12 the model ended several turns with no
// text (a malformed tool call, or the output budget spent on thinking), the
// loop treated that as a finished answer, and the chat showed empty bubbles.
//
// Pure helpers so the loop's empty-answer path can be tested without the API.

export const RETRY_NUDGE_HE =
  "התשובה הקודמת הגיעה ריקה. נדרשת עכשיו תשובה בטקסט, בעברית, בקצרה. " +
  "אם בוצעו פעולות, יש לסכם מה נעשה ומה התוצאה. בלי קריאות נוספות לכלים.";

/** True when the model produced no visible text. */
export function isEmptyAnswer(text: string | null | undefined): boolean {
  return !text || text.trim() === "";
}

/**
 * The retry request: the same conversation with a nudge added to the LAST user
 * turn (never a new turn, so user/assistant still alternate and any
 * tool_result blocks stay paired with their tool_use). The input is not mutated.
 */
export function withRetryNudge(messages: any[]): any[] {
  const out = messages.slice();
  const lastIdx = out.length - 1;
  const last = out[lastIdx];
  if (!last || last.role !== "user") {
    out.push({ role: "user", content: RETRY_NUDGE_HE });
    return out;
  }
  const content = typeof last.content === "string"
    ? [{ type: "text", text: last.content }, { type: "text", text: RETRY_NUDGE_HE }]
    : [...(Array.isArray(last.content) ? last.content : []), { type: "text", text: RETRY_NUDGE_HE }];
  out[lastIdx] = { ...last, content };
  return out;
}

/**
 * What the chat shows when even the retry came back empty. Names the tools
 * that did run, so the admin knows whether something was already drafted.
 */
export function emptyAnswerFallback(toolNames: string[]): string {
  const ran = [...new Set(toolNames.filter(Boolean))];
  const base = "לא הצלחתי לנסח תשובה הפעם (המודל החזיר תשובה ריקה).";
  if (ran.length === 0) {
    return `${base} שום פעולה לא בוצעה. כדאי לשאול שוב, אפשר גם בניסוח קצר יותר.`;
  }
  return `${base} כלים שהופעלו בתור הזה: ${ran.join(", ")}. ` +
    "כדאי לבדוק את התוצאה בדשבורד לפני בקשה נוספת, כדי לא ליצור טיוטה כפולה.";
}

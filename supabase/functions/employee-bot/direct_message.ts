// ?action=direct-message: one plain-text DM to one named employee.
// Kept free of env and DB access so it can be tested without booting the bot.

export const MAX_DM_LENGTH = 4096; // Telegram's limit for one message

export interface DirectMessageRequest {
  employeeId: number;
  name: string;
  text: string;
  send: boolean;
}

export interface DmEmployee {
  id: number;
  name: string | null;
  active: boolean | null;
  telegram_id: number | string | null;
}

// `send` must be exactly true. Anything else is a preview that sends nothing.
export function parseDirectMessage(body: unknown): DirectMessageRequest | { error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const employeeId = b.employee_id;
  if (typeof employeeId !== "number" || !Number.isSafeInteger(employeeId) || employeeId <= 0) {
    return { error: "employee_id must be a positive integer" };
  }
  if (typeof b.name !== "string" || !b.name.trim()) return { error: "name required" };
  if (typeof b.text !== "string" || !b.text.trim()) return { error: "text required" };
  if (b.text.length > MAX_DM_LENGTH) return { error: `text is longer than ${MAX_DM_LENGTH} characters` };
  return { employeeId, name: b.name.trim(), text: b.text, send: b.send === true };
}

// Why this employee must not be messaged, or null when they may be.
// The caller names the employee as well as giving the id, so a wrong id
// cannot reach the wrong person. Group chat ids are negative.
export function refuseRecipient(emp: DmEmployee | null, expectedName: string): string | null {
  if (!emp) return "employee not found";
  if ((emp.name ?? "").trim() !== expectedName) return "name does not match employee_id";
  if (emp.active !== true) return "employee is not active";
  if (!emp.telegram_id) return "employee has no telegram_id";
  if (!/^[1-9]\d*$/.test(String(emp.telegram_id))) return "telegram_id is not a private chat";
  return null;
}

export type DmResult =
  | { ok: true; sent: 1; message_id: number | null }
  | { ok: false; sent: 0; reason: string; error_code: number | null; description: string | null }
  | { ok: false; sent: null; reason: "delivery unknown" };

// One attempt, no retry. A network error or unreadable reply is "delivery
// unknown", because Telegram may have delivered the message. The caught error
// is dropped on purpose: Deno puts the request URL, which holds the bot token,
// in its message.
export async function sendDirectMessage(
  opts: { token: string; chatId: string; text: string; keyboard: unknown; fetchFn?: typeof fetch },
): Promise<DmResult> {
  let status = 0;
  // deno-lint-ignore no-explicit-any
  let tg: any = null;
  try {
    const res = await (opts.fetchFn ?? fetch)(`https://api.telegram.org/bot${opts.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // No parse_mode: the text arrives exactly as written.
      body: JSON.stringify({ chat_id: opts.chatId, text: opts.text, reply_markup: opts.keyboard }),
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    tg = await res.json();
  } catch {
    return { ok: false, sent: null, reason: "delivery unknown" };
  }
  if (tg?.ok === true) return { ok: true, sent: 1, message_id: tg.result?.message_id ?? null };
  if (tg?.ok !== false) return { ok: false, sent: null, reason: "delivery unknown" };
  const code = Number(tg.error_code) || status || null;
  return {
    ok: false,
    sent: 0,
    reason: code === 403 ? "employee has not opened a private chat with the bot, or blocked it" : "telegram rejected",
    error_code: code,
    description: typeof tg.description === "string" ? tg.description.slice(0, 200) : null,
  };
}

/**
 * CoffeeFlow — Employee Bot (Supabase Edge Function)
 *
 * Onboarding: employees write their Hebrew name in the group → auto-registered
 * Availability: employees reply with days in the group → auto-saved
 * Manager sets roles in CoffeeFlow after registration
 * Vehicle log: private-DM "🚙 יומן רכב" menu — take/return the shared work car
 *   (vehicle_trips; admin view in CoffeeFlow → יומן רכב)
 *
 * ?action=onboard  → post "write your name" message to group
 * ?action=remind   → post weekly availability request to group
 * ?action=publish  → publish approved schedule to group
 *
 * Manager tasks (משימות לצוות, table manager_tasks; see manager_tasks.ts):
 * ?action=task-notify       → DM the assignee a new task with a ✅ button (page, staff)
 * ?action=task-done-notify  → tell the creator a task was ticked on the page (page, staff)
 * ?action=task-reminders    → daily cron: re-send every open task that's due/overdue
 * Private "משימות" → the sender's open tasks; "mtask:<id>" button → mark done
 *
 * ?action=direct-message    → plain-text DM to one employee, with the attendance
 *   keyboard (service key only; previews unless send:true; see direct_message.ts)
 */

import { serve }        from "https://deno.land/std@0.168.0/http/server.ts";
import { isServiceCaller } from "../_shared/service_caller.ts";
import { forbidden, hasRole, isStaff } from "../_shared/role_caller.ts";
import {
  buildTaskMessage, doneNoticeText, dropButton, dueLabel, matchEmployees, needsReminder,
  parseCancelCallback, parseTaskCallback, parseTaskMessage, stripCandidateName,
  TASK_CANCEL_PREFIX, TASK_HELP_TEXT, type TaskMessageKind, type TaskRow,
} from "./manager_tasks.ts";
import { parseDirectMessage, refuseRecipient, sendDirectMessage } from "./direct_message.ts";
import { runLogged } from "../_shared/run_logged.ts";
import { claudeBody, claudeHeaders, claudeText } from "../_shared/claude.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.116.0";

const BOT_TOKEN      = Deno.env.get("EMPLOYEE_BOT_TOKEN")          ?? "";
const GROUP_ID       = Deno.env.get("EMPLOYEE_GROUP_CHAT_ID")      ?? "";
const SUPA_URL       = Deno.env.get("SUPABASE_URL")                ?? "";
const SUPA_KEY       = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")   ?? "";
const CLAUDE_KEY     = Deno.env.get("ANTHROPIC_API_KEY")           ?? "";
const WEBHOOK_SECRET = Deno.env.get("EMPLOYEE_BOT_WEBHOOK_SECRET") ?? "";
// Where "opening not confirmed" alerts go. Defaults to the employee group if a
// dedicated manager chat isn't configured.
const MANAGER_CHAT_ID = Deno.env.get("MANAGER_TELEGRAM_ID") || GROUP_ID;

const supabase = createClient(SUPA_URL, SUPA_KEY);

const ALLOWED_ORIGIN = Deno.env.get("COFFEEFLOW_ORIGIN") ?? "https://coffeeflow-thaf.vercel.app";
const corsHeaders = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-coffeeflow-secret, x-action",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ── Security helpers ─────────────────────────────────────────────────────────

const RATE_LIMIT_PER_WINDOW = 20;
const RATE_LIMIT_WINDOW_SECONDS = 60;

async function checkRateLimit(telegramId: string | number | undefined): Promise<boolean> {
  if (!telegramId) return true;
  try {
    const { data, error } = await supabase.rpc("check_bot_rate_limit", {
      p_telegram_id:    String(telegramId),
      p_bot_name:       "employee-bot",
      p_limit:          RATE_LIMIT_PER_WINDOW,
      p_window_seconds: RATE_LIMIT_WINDOW_SECONDS,
    });
    if (error) {
      console.error("rate-limit RPC error, allowing request:", error.message);
      return true;
    }
    return data === true;
  } catch (e: any) {
    console.error("rate-limit RPC threw, allowing request:", e?.message);
    return true;
  }
}

const INJECTION_PATTERNS = [
  /ignore\s+(all|previous|the|above|prior)/i,
  /disregard\s+(all|previous|the|above|prior)/i,
  /forget\s+(everything|all|previous|the\s+above)/i,
  /new\s+instructions?/i,
  /system\s*:\s*/i,
  /\[INST\]/i,
  /\[\/INST\]/i,
  /<\|im_start\|>/i,
  /<\|im_end\|>/i,
  /you\s+are\s+(now|actually)/i,
];

function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Persistent reply keyboard for active employees in private DM. Tapping a
// button sends the button text as a normal message, which the existing
// regex handlers pick up.
const ATTENDANCE_KEYBOARD = {
  keyboard: [
    [{ text: "🟢 נכנסתי" }, { text: "🔴 יצאתי" }],
    [{ text: "📊 דוח" }, { text: "🗓️ סידור" }, { text: "📅 זמינות" }],
    [{ text: "🚙 יומן רכב" }],
  ],
  resize_keyboard:  true,
  is_persistent:    true,
};

// Vehicle-log menu. Deliberately a separate keyboard (reached via "🚙 יומן רכב")
// so car take/return can never be confused with shift in/out: different
// screen, car icons, and every label says "הרכב".
const VEHICLE_KEYBOARD = {
  keyboard: [
    [{ text: "🚗 לקחתי את הרכב" }, { text: "🅿️ החזרתי את הרכב" }],
    [{ text: "📍 איפה הרכב?" }],
    [{ text: "⬅️ חזרה לנוכחות" }],
  ],
  resize_keyboard:  true,
  is_persistent:    true,
};

const POSITION_LABEL_HE: Record<string, string> = {
  opening:  "פתיחת קפה",
  cafe:     "בית קפה",
  roasting: "קלייה",
  store1:   "חנות",
  store2:   "חנות",
  store3:   "חנות",
  store4:   "חנות",
};

async function send(
  chatId: number | string,
  text: string,
  opts: {
    keyboard?: typeof ATTENDANCE_KEYBOARD | { remove_keyboard: true };
    inline?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  } = {},
) {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
  };
  if (opts.inline)   body.reply_markup = opts.inline;
  else if (opts.keyboard) body.reply_markup = opts.keyboard;
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function editMessage(chatId: number | string, messageId: number, text: string) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId, message_id: messageId,
      text, parse_mode: "HTML",
    }),
  });
}

async function answerCallback(callbackId: string, text?: string) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackId, text: text ?? "" }),
  });
}

function israelTimeOf(d: Date): string {
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
}

// Israel-local calendar date (YYYY-MM-DD) offset by N days. Anchors at noon UTC
// on Israel's *current* date so a DST shift can never bump the result across
// midnight. offsetDays=1 → tomorrow, 0 → today.
function israelDateStr(offsetDays = 0): string {
  const todayIL = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const d = new Date(`${todayIL}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

const DOW_CODES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
function dayCodeOf(dateStr: string): string {
  return DOW_CODES[new Date(`${dateStr}T12:00:00Z`).getUTCDay()];
}
// Sunday (week_start) of the week containing dateStr, as YYYY-MM-DD.
function weekStartOf(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}
// DD/MM label for a YYYY-MM-DD date.
function ddmm(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const DAY_CODES = ["sun", "mon", "tue", "wed", "thu", "fri"];
const DAY_HE: Record<string, string> = {
  sun: "ראשון", mon: "שני", tue: "שלישי",
  wed: "רביעי", thu: "חמישי", fri: "שישי",
};

function nextSunday(): string {
  const d = new Date();
  const dow = d.getDay();
  // If today is Sunday, use today (current week). Otherwise jump to next Sunday.
  const diff = dow === 0 ? 0 : 7 - dow;
  d.setDate(d.getDate() + diff);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

// ── Claude: classify message ──────────────────────────────────────────────────

interface ParseResult {
  type: "name" | "availability" | "other";
  name?: string;
  phone?: string;
  days?: Record<string, boolean | string>;
}

async function classifyMessage(text: string): Promise<ParseResult> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: claudeHeaders(CLAUDE_KEY),
    body: JSON.stringify(claudeBody({
      maxTokens: 200,
      system: `You help a coffee shop manager with employee scheduling.
Classify a Hebrew group chat message into one of three types and return JSON only.

1. "name" — employee writing their Hebrew name and optionally phone number to register
   {"type":"name","name":"טליה אלבז","phone":"050-1234567"}
   phone is optional, extract if present, otherwise omit

2. "availability" — employee reporting available work days
   {"type":"availability","days":{"sun":true,"tue":"14:00","fri":true}}
   Keys: sun=ראשון, mon=שני, tue=שלישי, wed=רביעי, thu=חמישי, fri=שישי
   Value: true=full day, "HH:MM"=until that time
   "כל הימים"→all 6 true, "לא יכול"→{}

3. "other" — anything else (greetings, questions, unrelated)
   {"type":"other"}`,
      messages: [{ role: "user", content: text }],
    })),
  });
  const json = await res.json();
  const raw  = claudeText(json) || "{}";
  try {
    const clean = raw.replace(/```json?\n?/g, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(clean);

    if (parsed.type === "name" && parsed.name) {
      return { type: "name", name: parsed.name, phone: parsed.phone };
    }

    if (parsed.type === "availability") {
      const days: Record<string, boolean | string> = {};
      for (const [k, v] of Object.entries(parsed.days ?? {})) {
        if (!DAY_CODES.includes(k)) continue;
        if (v === true || (typeof v === "string" && /^\d{2}:\d{2}$/.test(v))) {
          days[k] = v as boolean | string;
        }
      }
      return { type: "availability", days };
    }

    return { type: "other" };
  } catch {
    return { type: "other" };
  }
}

// ── Handlers ──────────────────────────────────────────────────────────────────

async function handleOnboard() {
  await send(GROUP_ID,
    `👋 <b>ברוכים הבאים לסידור העבודה של מינוטו!</b>\n\n` +
    `כדי להצטרף — שלחו את שמכם המלא ומספר טלפון כאן בקבוצה 👇\n\n` +
    `לדוגמה: <code>טליה אלבז 0501234567</code>`
  );
  return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders });
}

async function handleRemind() {
  const { data: employees, error: empError } = await supabase
    .from("employees")
    .select("telegram_id, name")
    .eq("active", true)
    .not("telegram_id", "is", null);

  if (empError) {
    console.error("handleRemind DB error:", empError);
    return new Response(JSON.stringify({ ok: false, error: empError.message, sent: 0 }), {
      status: 500, headers: corsHeaders,
    });
  }

  console.log(`handleRemind: found ${employees?.length ?? 0} employees`);

  let sent = 0, failed = 0;
  for (const emp of employees ?? []) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: String(emp.telegram_id),
          text:
            `📅 <b>היי ${emp.name}!</b>\n\n` +
            `שלח/י את הימים שאתה/את פנוי/ה השבוע הבא 👇\n\n` +
            `הימים האפשריים: <b>ראשון, שני, שלישי, רביעי, חמישי, שישי</b>\n\n` +
            `דוגמאות לפורמט:\n` +
            `<code>ראשון, שני, שישי</code>\n` +
            `<code>שני, חמישי עד 14:00, שישי</code>\n` +
            `<code>כל הימים</code>  |  <code>לא יכול השבוע</code>`,
          parse_mode: "HTML",
        }),
      });
      const tg = await res.json();
      if (tg.ok) {
        sent++;
      } else {
        failed++;
        console.error(`Telegram reject for ${emp.name} (${emp.telegram_id}):`, tg.description);
      }
    } catch (e) {
      failed++;
      console.error(`Send error for ${emp.name}:`, e);
    }
  }

  console.log(`handleRemind done: sent=${sent}, failed=${failed}`);
  return new Response(JSON.stringify({ ok: true, sent, failed }), { headers: corsHeaders });
}

async function handlePublish(req: Request) {
  const { text } = await req.json();
  await send(GROUP_ID, text);
  return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders });
}

// ── Opening-shift confirmation ─────────────────────────────────────────────
// The 07:30 opener (schedule_assignments.position='opening') confirms their
// shift a day ahead via an inline button. Driven off the PUBLISHED, hand-edited
// schedule only. Two crons: confirm-opening (evening before) and
// confirm-opening-followup (morning of — re-remind + alert the manager).

// Resolve the opener for a calendar date off the LATEST saved schedule for that
// week. The manager finalizes by exporting to Google Sheets rather than clicking
// "publish", so we don't gate on status='published' — the newest schedule row
// for the week is the operative one. null → no schedule for that week, day not
// worked, or the opening slot is empty.
async function resolveOpening(
  dateStr: string,
): Promise<{ schedule_id: number; day_code: string; employee_name: string } | null> {
  const dayCode = dayCodeOf(dateStr);
  if (dayCode === "sat") return null; // coffee shop closed Saturday

  const { data: sched } = await supabase
    .from("schedules")
    .select("id")
    .eq("week_start", weekStartOf(dateStr))
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!sched) return null;

  const { data: asn } = await supabase
    .from("schedule_assignments")
    .select("employee_name")
    .eq("schedule_id", sched.id)
    .eq("day", dayCode)
    .eq("position", "opening")
    .maybeSingle();

  const name = asn?.employee_name?.trim();
  if (!name) return null;
  return { schedule_id: sched.id, day_code: dayCode, employee_name: name };
}

// Send the confirm DM with the ✅ button. Returns whether Telegram accepted it.
async function sendOpeningConfirm(
  chatId: string, rowId: string, name: string, shiftDate: string, isFollowup: boolean,
): Promise<boolean> {
  const dateLabel = `${DAY_HE[dayCodeOf(shiftDate)] ?? ""} ${ddmm(shiftDate)}`.trim();
  const header = isFollowup
    ? `🔔 <b>תזכורת — פתיחת בית הקפה היום (${dateLabel}) בשעה 07:30</b>`
    : `☕ <b>פתיחת בית הקפה מחר (${dateLabel}) בשעה 07:30</b>`;
  const text =
    `${header}\n\n` +
    `היי ${name}, את/ה משובצ/ת לפתיחה.\n` +
    `אנא אשר/י שתגיע/י 👇`;

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId, text, parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✅ מאשר/ת הגעה", callback_data: `openconf:${rowId}` }]] },
    }),
  });
  const tg = await res.json().catch(() => ({ ok: false }));
  if (!tg.ok) console.error(`confirm-opening send reject for ${chatId}:`, tg.description);
  return tg.ok === true;
}

// Evening-before cron: message tomorrow's opener.
async function handleConfirmOpening() {
  const shiftDate = israelDateStr(1); // tomorrow (Israel-local)
  const opening = await resolveOpening(shiftDate);
  if (!opening) {
    console.log(`confirm-opening: nothing to send for ${shiftDate}`);
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: "no published opening" }), { headers: corsHeaders });
  }

  const { data: emp } = await supabase
    .from("employees")
    .select("id, name, telegram_id")
    .ilike("name", opening.employee_name)
    .limit(1)
    .maybeSingle();
  const telegramId = emp?.telegram_id ? String(emp.telegram_id) : null;

  // One tracking row per (schedule, date). Idempotent across re-runs.
  const { data: existing } = await supabase
    .from("opening_shift_confirmations")
    .select("*")
    .eq("schedule_id", opening.schedule_id)
    .eq("shift_date", shiftDate)
    .maybeSingle();

  if (existing?.status === "confirmed") {
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: "already confirmed" }), { headers: corsHeaders });
  }
  // Already messaged this same opener today → don't nag again.
  if (existing?.sent_at && existing.employee_name === opening.employee_name) {
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: "already sent" }), { headers: corsHeaders });
  }

  let rowId = existing?.id as string | undefined;
  if (!rowId) {
    const { data: inserted, error } = await supabase
      .from("opening_shift_confirmations")
      .insert({
        schedule_id:   opening.schedule_id,
        shift_date:    shiftDate,
        day_code:      opening.day_code,
        employee_name: opening.employee_name,
        telegram_id:   telegramId,
        status:        "pending",
      })
      .select("id")
      .single();
    if (error) {
      console.error("confirm-opening insert error:", error);
      return new Response(JSON.stringify({ ok: false, error: error.message }), { status: 500, headers: corsHeaders });
    }
    rowId = inserted.id;
  } else {
    // Opener changed after publish → re-point the row at the new barista.
    await supabase.from("opening_shift_confirmations")
      .update({
        employee_name: opening.employee_name,
        telegram_id:   telegramId,
        status:        "pending",
        confirmed_at:  null,
      })
      .eq("id", rowId);
  }

  if (!telegramId) {
    console.warn(`confirm-opening: no telegram_id for opener "${opening.employee_name}" on ${shiftDate}`);
    await send(MANAGER_CHAT_ID,
      `⚠️ <b>פתיחה מחר (${ddmm(shiftDate)}) 07:30</b>\n` +
      `${opening.employee_name} משובצ/ת לפתיחה אבל אין טלגרם רשום — אי אפשר לשלוח בקשת אישור.`);
    return new Response(JSON.stringify({ ok: true, sent: 0, reason: "no telegram" }), { headers: corsHeaders });
  }

  const ok = await sendOpeningConfirm(telegramId, rowId!, opening.employee_name, shiftDate, false);
  if (ok) {
    await supabase.from("opening_shift_confirmations")
      .update({ sent_at: new Date().toISOString() })
      .eq("id", rowId!);
  }
  console.log(`confirm-opening: ${shiftDate} opener=${opening.employee_name} sent=${ok}`);
  return new Response(JSON.stringify({ ok: true, sent: ok ? 1 : 0 }), { headers: corsHeaders });
}

// Morning-of cron: for any still-pending opening today, re-remind the barista
// AND alert the manager (once).
async function handleConfirmOpeningFollowup() {
  const shiftDate = israelDateStr(0); // today (Israel-local)
  if (dayCodeOf(shiftDate) === "sat") {
    return new Response(JSON.stringify({ ok: true, reminded: 0, alerted: 0 }), { headers: corsHeaders });
  }

  const { data: pending } = await supabase
    .from("opening_shift_confirmations")
    .select("*")
    .eq("shift_date", shiftDate)
    .eq("status", "pending");

  let reminded = 0, alerted = 0;
  for (const row of pending ?? []) {
    if (row.telegram_id) {
      const ok = await sendOpeningConfirm(String(row.telegram_id), row.id, row.employee_name, shiftDate, true);
      if (ok) {
        reminded++;
        await supabase.from("opening_shift_confirmations")
          .update({ reminder_count: (row.reminder_count ?? 0) + 1, last_reminded_at: new Date().toISOString() })
          .eq("id", row.id);
      }
    }
    if (!row.manager_alerted_at) {
      await send(MANAGER_CHAT_ID,
        `⚠️ <b>פתיחה לא אושרה — היום (${ddmm(shiftDate)}) 07:30</b>\n` +
        `${row.employee_name} עדיין לא אישר/ה את משמרת הפתיחה. כדאי לוודא טלפונית.`);
      alerted++;
      await supabase.from("opening_shift_confirmations")
        .update({ manager_alerted_at: new Date().toISOString() })
        .eq("id", row.id);
    }
  }
  console.log(`confirm-opening-followup: ${shiftDate} reminded=${reminded} alerted=${alerted}`);
  return new Response(JSON.stringify({ ok: true, reminded, alerted }), { headers: corsHeaders });
}

// ── Vehicle log (יומן רכב) ────────────────────────────────────────────────────
// Shared work car: an active employee taps "לקחתי את הרכב" / "החזרתי את הרכב"
// in the vehicle menu, confirms, and a row in vehicle_trips opens / closes.
// If someone takes the car while another trip is still open, that trip is
// closed at the handover moment with end_reason='handover' and its driver is
// told. Admins read the log on the CoffeeFlow "יומן רכב" page.

// Car events go to the manager only when a dedicated manager chat is set —
// never to the employee group (MANAGER_CHAT_ID falls back to the group).
const VEHICLE_NOTIFY_CHAT_ID = Deno.env.get("MANAGER_TELEGRAM_ID") ?? "";

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function israelDateTimeOf(d: Date): string {
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: "Asia/Jerusalem",
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
}

function durationHe(from: Date, to: Date): string {
  const mins = Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
  const h = Math.floor(mins / 60);
  return h ? `${h} ש׳ ${mins % 60} ד׳` : `${mins} ד׳`;
}

async function activeEmployeeByTelegram(telegramId: number | string | undefined) {
  if (!telegramId) return null;
  const { data } = await supabase
    .from("employees")
    .select("id, name")
    .eq("telegram_id", telegramId)
    .eq("active", true)
    .limit(1);
  return data?.[0] ?? null;
}

async function openVehicleTrip() {
  const { data, error } = await supabase
    .from("vehicle_trips")
    .select("id, employee_id, driver_name, started_at")
    .is("ended_at", null)
    .maybeSingle();
  if (error) console.error("vehicle: open-trip lookup error:", error.message);
  return data;
}

async function notifyVehicleManager(text: string) {
  if (!VEHICLE_NOTIFY_CHAT_ID) return;
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: VEHICLE_NOTIFY_CHAT_ID, text, parse_mode: "HTML", disable_notification: true,
    }),
  });
}

// Message-side: menu navigation, status, and the confirm prompt for take/return.
// Returns a Response when the text was a vehicle command, otherwise null.
async function handleVehicleMessage(
  chatId: string, telegramId: number | undefined, matchText: string,
): Promise<Response | null> {
  const isMenu   = /^יומן\s+רכב/.test(matchText);
  const isBack   = /^חזרה\s+לנוכחות/.test(matchText);
  const isTake   = /^לקחתי\s+את\s+הרכב/.test(matchText);
  const isReturn = /^החזרתי\s+את\s+הרכב/.test(matchText);
  const isWhere  = /^איפה\s+הרכב/.test(matchText);
  if (!isMenu && !isBack && !isTake && !isReturn && !isWhere) return null;

  if (isBack) {
    await send(chatId, "🕒 חזרה לתפריט הנוכחות.", { keyboard: ATTENDANCE_KEYBOARD });
    return new Response("ok");
  }

  const emp = await activeEmployeeByTelegram(telegramId);
  if (!emp) {
    await send(chatId,
      `שלח קודם את שמך ומספר טלפון כדי להירשם 👆\nלדוגמה: <code>ישראל ישראלי 0501234567</code>`,
    );
    return new Response("ok");
  }

  if (isMenu) {
    await send(chatId,
      `🚙 <b>יומן רכב</b>\n\n` +
      `זה <b>לא</b> שעון הנוכחות — כאן רושמים רק את רכב העבודה.\n\n` +
      `🚗 <b>לקחתי את הרכב</b> — כשעולים לרכב\n` +
      `🅿️ <b>החזרתי את הרכב</b> — כשמחזירים אותו\n\n` +
      `לסיום לחצו <b>⬅️ חזרה לנוכחות</b>.`,
      { keyboard: VEHICLE_KEYBOARD },
    );
    return new Response("ok");
  }

  const open = await openVehicleTrip();

  if (isWhere) {
    if (open) {
      await send(chatId,
        `🚗 הרכב אצל <b>${escHtml(open.driver_name)}</b> מ-${israelDateTimeOf(new Date(open.started_at))}`,
        { keyboard: VEHICLE_KEYBOARD });
    } else {
      const { data: last } = await supabase
        .from("vehicle_trips")
        .select("driver_name, ended_at")
        .not("ended_at", "is", null)
        .order("ended_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      await send(chatId,
        last
          ? `🅿️ הרכב פנוי. הוחזר לאחרונה ע״י ${escHtml(last.driver_name)} ב-${israelDateTimeOf(new Date(last.ended_at))}`
          : "🅿️ הרכב פנוי.",
        { keyboard: VEHICLE_KEYBOARD });
    }
    return new Response("ok");
  }

  // Take / return: early answers that need no confirmation.
  if (isTake && open && open.employee_id === emp.id) {
    await send(chatId,
      `🚗 הרכב כבר רשום עליך מ-${israelDateTimeOf(new Date(open.started_at))}.`,
      { keyboard: VEHICLE_KEYBOARD });
    return new Response("ok");
  }
  if (isReturn && !open) {
    await send(chatId, "🅿️ הרכב לא רשום כרגע על אף אחד.", { keyboard: VEHICLE_KEYBOARD });
    return new Response("ok");
  }
  if (isReturn && open && open.employee_id !== emp.id) {
    await send(chatId,
      `הרכב רשום כרגע על <b>${escHtml(open.driver_name)}</b> מ-${israelDateTimeOf(new Date(open.started_at))}, לא עליך.`,
      { keyboard: VEHICLE_KEYBOARD });
    return new Response("ok");
  }

  // Confirm first (same pattern as attendance): the timestamp is when they
  // tapped, not when they confirm.
  const now  = new Date();
  const kind = isTake ? "take" : "ret";
  const question = isTake
    ? `🚗 <b>יומן רכב</b>: לרשום ש<b>לקחת את הרכב</b> ב-${israelTimeOf(now)}?` +
      (open ? `\n\n⚠️ הרכב רשום כרגע על ${escHtml(open.driver_name)} — הנסיעה שלו/ה תיסגר.` : "")
    : `🅿️ <b>יומן רכב</b>: לרשום ש<b>החזרת את הרכב</b> ב-${israelTimeOf(now)}?`;
  await send(chatId, question, {
    inline: {
      inline_keyboard: [[
        { text: "✅ כן",     callback_data: `veh:${kind}:${now.getTime()}` },
        { text: "❌ ביטול", callback_data: "veh:cancel" },
      ]],
    },
  });
  return new Response("ok");
}

// Callback-side: record a confirmed take/return.
async function handleVehicleCallback(
  callbackId: string, chatId: number, messageId: number, fromId: number, data: string,
): Promise<Response> {
  if (data === "veh:cancel") {
    await answerCallback(callbackId, "בוטל");
    await editMessage(chatId, messageId, "❌ בוטל — לא נרשם דבר ביומן הרכב.");
    return new Response("ok");
  }

  const m = data.match(/^veh:(take|ret):(\d+)$/);
  if (!m) { await answerCallback(callbackId); return new Response("ok"); }
  const kind    = m[1];
  const eventAt = new Date(parseInt(m[2]));

  if (Date.now() - eventAt.getTime() > 5 * 60 * 1000) {
    await answerCallback(callbackId, "פג תוקף");
    await editMessage(chatId, messageId, "⏱️ פג תוקף הבקשה. לחצו שוב על הכפתור.");
    return new Response("ok");
  }

  const emp = await activeEmployeeByTelegram(fromId);
  if (!emp) {
    await answerCallback(callbackId);
    await editMessage(chatId, messageId, "❌ לא רשום/ה במערכת. פנו למנהל.");
    return new Response("ok");
  }

  const open = await openVehicleTrip();

  if (kind === "ret") {
    if (!open || open.employee_id !== emp.id) {
      await answerCallback(callbackId);
      await editMessage(chatId, messageId,
        open ? `הרכב רשום כרגע על ${escHtml(open.driver_name)}, לא עליך.` : "🅿️ הרכב לא רשום כרגע על אף אחד.");
      return new Response("ok");
    }
    const startedAt = new Date(open.started_at);
    const endAt = eventAt < startedAt ? new Date() : eventAt;
    const { error } = await supabase.from("vehicle_trips")
      .update({ ended_at: endAt.toISOString(), end_reason: "returned" })
      .eq("id", open.id)
      .is("ended_at", null);
    if (error) {
      console.error(`vehicle: return update error for ${emp.name}:`, error.message);
      await answerCallback(callbackId, "שגיאה");
      await editMessage(chatId, messageId, "❌ שגיאה ברישום. נסו שוב.");
      return new Response("ok");
    }
    await answerCallback(callbackId, "נשמר");
    await editMessage(chatId, messageId,
      `🅿️ נרשם ביומן הרכב: החזרת ב-${israelTimeOf(endAt)} (הרכב היה אצלך ${durationHe(startedAt, endAt)}). תודה!`);
    await notifyVehicleManager(`🅿️ ${escHtml(emp.name)} החזיר/ה את הרכב (${durationHe(startedAt, endAt)})`);
    console.log(`vehicle: ${emp.name} (${emp.id}) returned trip ${open.id}`);
    return new Response("ok");
  }

  // kind === "take"
  if (open && open.employee_id === emp.id) {
    await answerCallback(callbackId);
    await editMessage(chatId, messageId,
      `🚗 הרכב כבר רשום עליך מ-${israelDateTimeOf(new Date(open.started_at))}.`);
    return new Response("ok");
  }

  let takeAt = eventAt;
  if (open) {
    // Close the forgotten trip at the handover moment.
    const prevStart = new Date(open.started_at);
    if (takeAt < prevStart) takeAt = new Date();
    await supabase.from("vehicle_trips")
      .update({ ended_at: takeAt.toISOString(), end_reason: "handover" })
      .eq("id", open.id)
      .is("ended_at", null);
    if (open.employee_id) {
      const { data: prev } = await supabase
        .from("employees").select("telegram_id").eq("id", open.employee_id).maybeSingle();
      if (prev?.telegram_id) {
        await send(prev.telegram_id,
          `⚠️ <b>יומן רכב</b>: ${escHtml(emp.name)} לקח/ה את הרכב, אז הנסיעה שלך נסגרה אוטומטית ב-${israelTimeOf(takeAt)}.\n` +
          `בפעם הבאה לא לשכוח ללחוץ <b>🅿️ החזרתי את הרכב</b> 🙏`);
      }
    }
  }

  const { error } = await supabase.from("vehicle_trips").insert({
    employee_id: emp.id, driver_name: emp.name, started_at: takeAt.toISOString(),
  });
  if (error) {
    console.error(`vehicle: take insert error for ${emp.name}:`, error.message);
    await answerCallback(callbackId, "שגיאה");
    await editMessage(chatId, messageId, "❌ שגיאה ברישום. נסו שוב.");
    return new Response("ok");
  }
  await answerCallback(callbackId, "נשמר");
  await editMessage(chatId, messageId,
    `🚗 נרשם ביומן הרכב: לקחת את הרכב ב-${israelTimeOf(takeAt)}. נסיעה טובה!\n` +
    `כשמחזירים — <b>🅿️ החזרתי את הרכב</b>.`);
  await notifyVehicleManager(
    `🚗 ${escHtml(emp.name)} לקח/ה את הרכב` +
    (open ? ` (${escHtml(open.driver_name)} לא סימן/ה החזרה)` : ""));
  console.log(`vehicle: ${emp.name} (${emp.id}) took the car${open ? ` (handover from trip ${open.id})` : ""}`);
  return new Response("ok");
}

// ── Manager tasks (משימות לצוות) ──────────────────────────────────────────────
// Any linked staff member adds a task for anyone on the CoffeeFlow page
// "משימות לצוות" (table manager_tasks) or by messaging the bot. The page calls ?action=task-notify → the assignee gets a DM
// with a ✅ button. ?action=task-reminders (daily cron) re-sends every open
// task that is due or overdue. Marking done (button here, or the page, which
// then calls ?action=task-done-notify) tells the creator. Message text and
// buttons are built in ./manager_tasks.ts.

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const israelDateOfIso = (iso: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date(iso));

async function sendTaskMessage(
  chatId: string, kind: TaskMessageKind, tasks: TaskRow[], name?: string,
  extraButton?: { text: string; callback_data: string },
): Promise<boolean> {
  const { text, reply_markup } = buildTaskMessage(kind, tasks, israelDateStr(0), name);
  if (extraButton && reply_markup.inline_keyboard[0]) reply_markup.inline_keyboard[0].push(extraButton);
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", reply_markup }),
  });
  const tg = await res.json().catch(() => ({ ok: false }));
  if (!tg.ok) console.error(`manager-task send reject for ${chatId}:`, tg.description);
  return tg.ok === true;
}

async function readTaskId(req: Request): Promise<number | null> {
  const body = await req.json().catch(() => ({}));
  const id = Number(body?.task_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Tell whoever created the task that it's done. Claims creator_notified_at
// first, so a double tap or the page and the button racing send one notice.
async function notifyTaskCreator(taskId: number): Promise<{ ok: boolean; sent: number; reason?: string }> {
  const { data: claimed } = await supabase
    .from("manager_tasks")
    .update({ creator_notified_at: new Date().toISOString() })
    .eq("id", taskId)
    .eq("status", "done")
    .is("creator_notified_at", null)
    .select("id, title, created_by, done_via, assignee_employee_id")
    .maybeSingle();
  if (!claimed) return { ok: true, sent: 0, reason: "not done or already notified" };
  if (!claimed.created_by) return { ok: true, sent: 0, reason: "no creator" };

  const [{ data: creator }, { data: assignee }] = await Promise.all([
    supabase.from("employees").select("id, telegram_id").eq("clerk_user_id", claimed.created_by).maybeSingle(),
    supabase.from("employees").select("name").eq("id", claimed.assignee_employee_id).maybeSingle(),
  ]);
  // A task someone added for themselves: they already know it's done.
  if (creator?.id === claimed.assignee_employee_id) return { ok: true, sent: 0, reason: "self task" };
  if (!creator?.telegram_id) return { ok: true, sent: 0, reason: "creator has no telegram" };

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(creator.telegram_id),
      text: doneNoticeText(assignee?.name ?? "המשימה", claimed.title, claimed.done_via),
      parse_mode: "HTML",
    }),
  });
  const tg = await res.json().catch(() => ({ ok: false }));
  if (!tg.ok) {
    console.error("manager-task done notice reject:", tg.description);
    // Let a later call try again.
    await supabase.from("manager_tasks").update({ creator_notified_at: null }).eq("id", taskId);
    return { ok: false, sent: 0, reason: "send failed" };
  }
  return { ok: true, sent: 1 };
}

// ?action=task-notify  { task_id } — first DM for a new task (from the page).
async function handleTaskNotify(req: Request) {
  const taskId = await readTaskId(req);
  if (!taskId) return jsonRes({ ok: false, error: "task_id required" }, 400);

  // Claim before sending, so a re-click can't DM twice.
  const { data: task } = await supabase
    .from("manager_tasks")
    .update({ notified_at: new Date().toISOString() })
    .eq("id", taskId)
    .eq("status", "open")
    .is("notified_at", null)
    .select("id, title, notes, due_date, assignee_employee_id")
    .maybeSingle();
  if (!task) return jsonRes({ ok: true, sent: 0, reason: "already sent or not open" });

  const unclaim = () => supabase.from("manager_tasks").update({ notified_at: null }).eq("id", taskId);

  const { data: emp } = await supabase
    .from("employees").select("name, telegram_id, active").eq("id", task.assignee_employee_id).maybeSingle();
  if (!emp?.telegram_id || !emp.active) {
    await unclaim();
    return jsonRes({ ok: false, sent: 0, reason: "no telegram" });
  }

  const ok = await sendTaskMessage(String(emp.telegram_id), "new", [task], emp.name?.split(" ")[0]);
  if (!ok) {
    await unclaim();
    return jsonRes({ ok: false, sent: 0, failed: 1, reason: "send failed" });
  }
  return jsonRes({ ok: true, sent: 1 });
}

// ?action=direct-message  { employee_id, name, text, send } — one DM to one
// employee. Without send:true it only reports whether the message could go out.
async function handleDirectMessage(req: Request) {
  const dm = parseDirectMessage(await req.json().catch(() => null));
  if ("error" in dm) return jsonRes({ ok: false, sent: 0, reason: dm.error }, 400);

  const { data: emp, error } = await supabase
    .from("employees").select("id, name, active, telegram_id").eq("id", dm.employeeId).maybeSingle();
  if (error) return jsonRes({ ok: false, sent: 0, reason: "employee lookup failed" }, 500);
  const refused = refuseRecipient(emp, dm.name);
  if (refused) return jsonRes({ ok: false, sent: 0, reason: refused }, 409);
  if (!BOT_TOKEN) return jsonRes({ ok: false, sent: 0, reason: "bot token not set" }, 500);
  if (!dm.send) return jsonRes({ ok: true, sent: 0, dry_run: true, reason: "preview" });

  const result = await sendDirectMessage({
    token: BOT_TOKEN, chatId: String(emp!.telegram_id), text: dm.text, keyboard: ATTENDANCE_KEYBOARD,
  });
  return jsonRes(result, result.ok ? 200 : 502);
}

// ?action=task-done-notify  { task_id } — the page marked a task done.
async function handleTaskDoneNotify(req: Request) {
  const taskId = await readTaskId(req);
  if (!taskId) return jsonRes({ ok: false, error: "task_id required" }, 400);
  return jsonRes(await notifyTaskCreator(taskId));
}

// ?action=task-reminders — daily cron. One DM per assignee listing every open
// task that is due today or overdue. Skips Saturday (shop closed).
async function handleTaskReminders() {
  const today = israelDateStr(0);
  if (dayCodeOf(today) === "sat") return jsonRes({ ok: true, sent: 0, reason: "saturday" });

  const { data: open, error } = await supabase
    .from("manager_tasks")
    .select("id, title, notes, due_date, status, assignee_employee_id, last_reminded_on, notified_at, reminder_count")
    .eq("status", "open")
    .lte("due_date", today);
  if (error) {
    console.error("task-reminders: load error:", error.message);
    return jsonRes({ ok: false, sent: 0, failed: 0, reason: "load failed" });
  }

  const due = (open ?? []).filter((t) => needsReminder(t, today, israelDateOfIso));
  const byAssignee = new Map<number, typeof due>();
  for (const t of due) byAssignee.set(t.assignee_employee_id, [...(byAssignee.get(t.assignee_employee_id) ?? []), t]);

  let sent = 0, failed = 0, noTelegram = 0;
  for (const [empId, tasks] of byAssignee) {
    const { data: emp } = await supabase
      .from("employees").select("name, telegram_id, active").eq("id", empId).maybeSingle();
    if (!emp?.telegram_id || !emp.active) { noTelegram++; continue; }

    const ok = await sendTaskMessage(String(emp.telegram_id), "reminder", tasks, emp.name?.split(" ")[0]);
    if (!ok) { failed++; continue; }
    sent++;
    for (const t of tasks) {
      await supabase.from("manager_tasks")
        .update({ last_reminded_on: today, reminder_count: (t.reminder_count ?? 0) + 1 })
        .eq("id", t.id);
    }
  }
  console.log(`task-reminders: ${today} tasks=${due.length} sent=${sent} failed=${failed} no_telegram=${noTelegram}`);
  return jsonRes({ ok: true, sent, failed, tasks: due.length, ...(noTelegram ? { reason: "no telegram" } : {}) });
}

// "✅" button on a task DM: only the assignee can close their own task.
async function handleTaskCallback(cq: any, taskId: number): Promise<Response> {
  const chatId    = cq.message.chat.id;
  const messageId = cq.message.message_id;

  const emp = await activeEmployeeByTelegram(cq.from?.id);
  if (!emp) {
    await answerCallback(cq.id, "לא רשום/ה במערכת");
    return new Response("ok");
  }

  const { data: done, error } = await supabase
    .from("manager_tasks")
    .update({ status: "done", done_at: new Date().toISOString(), done_via: "telegram" })
    .eq("id", taskId)
    .eq("status", "open")
    .eq("assignee_employee_id", emp.id)
    .select("id, title")
    .maybeSingle();
  if (error) {
    console.error("manager-task done update error:", error.message);
    await answerCallback(cq.id, "שגיאה, נסו שוב");
    return new Response("ok");
  }

  // Drop the pressed button either way, so the message shows only what's left.
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId, message_id: messageId,
      // Its ❌ ביטול (self-created tasks) goes too: a done task isn't cancelled.
      reply_markup: {
        inline_keyboard: dropButton(
          dropButton(cq.message.reply_markup?.inline_keyboard, cq.data),
          `${TASK_CANCEL_PREFIX}${taskId}`,
        ),
      },
    }),
  });

  if (!done) {
    await answerCallback(cq.id, "המשימה כבר סגורה");
    return new Response("ok");
  }
  await answerCallback(cq.id, "סומן כבוצע, תודה!");
  await send(chatId, `✅ סומן כבוצע: <b>${escHtml(done.title.trim())}</b>`);
  await notifyTaskCreator(done.id);
  return new Response("ok");
}

// Private "משימה ..." → create a task (parsing in manager_tasks.ts).
// Senders need a linked CoffeeFlow login (employees.clerk_user_id) — the same
// people who can use the page. Anyone linked may assign to anyone (themselves
// included). Returns null when the text isn't a "משימה" command.
async function handleCreateTaskMessage(
  chatId: string, telegramId: number | undefined, matchText: string,
): Promise<Response | null> {
  const today = israelDateStr(0);
  const parsed = parseTaskMessage(matchText, today);
  if (!parsed) return null;

  const { data: sender } = await supabase
    .from("employees")
    .select("id, name, telegram_id, clerk_user_id")
    .eq("telegram_id", telegramId ?? -1)
    .eq("active", true)
    .maybeSingle();
  if (!sender?.clerk_user_id) {
    await send(chatId, "❌ הוספת משימות פתוחה רק לצוות עם חשבון מחובר ב-CoffeeFlow. פנו למנהל.");
    return new Response("ok");
  }
  if ("help" in parsed) { await send(chatId, TASK_HELP_TEXT); return new Response("ok"); }
  if ("error" in parsed) { await send(chatId, `⚠️ ${parsed.error}\n\n${TASK_HELP_TEXT}`); return new Response("ok"); }

  let assignee: { id: number; name: string; telegram_id: number | null } = sender;
  let title = parsed.title;
  if (parsed.assigneeName) {
    const { data: staff } = await supabase
      .from("employees").select("id, name, telegram_id").eq("active", true).not("telegram_id", "is", null);
    const matches = matchEmployees(parsed.assigneeName, staff ?? []);
    if (parsed.explicitName) {
      if (matches.length === 0) {
        await send(chatId, `⚠️ לא מצאתי עובד/ת בשם "${escHtml(parsed.assigneeName)}". אפשר לכתוב שם מלא.`);
        return new Response("ok");
      }
      if (matches.length > 1) {
        await send(chatId, `🔎 יש כמה עם השם הזה: ${matches.map((e) => escHtml(e.name)).join(", ")}. כתבו שם מלא, למשל:\n<code>משימה ל${escHtml(matches[0].name)}: ...</code>`);
        return new Response("ok");
      }
      assignee = matches[0];
    } else if (matches.length === 1) {
      // "משימה לפלג להזמין חלב": ל<name> was a name after all.
      assignee = matches[0];
      title = stripCandidateName(title, parsed.assigneeName);
      if (!title) { await send(chatId, "⚠️ חסר תיאור למשימה"); return new Response("ok"); }
    }
  }

  const forSelf = assignee.id === sender.id;

  const { data: task, error } = await supabase
    .from("manager_tasks")
    .insert({
      title, notes: parsed.notes, due_date: parsed.due,
      assignee_employee_id: assignee.id, created_by: sender.clerk_user_id,
      notified_at: new Date().toISOString(),
    })
    .select("id, title, notes, due_date")
    .single();
  if (error || !task) {
    console.error("manager-task create from telegram failed:", error?.message);
    await send(chatId, "❌ שגיאה בשמירת המשימה. נסו שוב.");
    return new Response("ok");
  }
  const cancel = { text: "❌ ביטול", callback_data: `${TASK_CANCEL_PREFIX}${task.id}` };

  if (forSelf) {
    // One message: the task with its ✅, plus ❌ in case it was misread.
    await sendTaskMessage(chatId, "new", [task], undefined, cancel);
    return new Response("ok");
  }

  const firstName = assignee.name.split(" ")[0];
  const delivered = assignee.telegram_id
    ? await sendTaskMessage(String(assignee.telegram_id), "new", [task], firstName)
    : false;
  if (!delivered) {
    // Saved, not delivered: let the morning reminder pick it up.
    await supabase.from("manager_tasks").update({ notified_at: null }).eq("id", task.id);
  }
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      parse_mode: "HTML",
      text: delivered
        ? `📤 נשלח ל${escHtml(firstName)}: <b>${escHtml(task.title)}</b> · ${dueLabel(task.due_date, today)}\nכשיסמנ/ו בוצע תקבל/י הודעה.`
        : `⚠️ המשימה נשמרה, אבל לא הצלחתי לשלוח ל${escHtml(firstName)} (אולי לא פתח/ה צ׳אט עם הבוט). התזכורת של הבוקר תנסה שוב.`,
      reply_markup: { inline_keyboard: [[cancel]] },
    }),
  });
  return new Response("ok");
}

// "❌ ביטול" under a task just created from Telegram: the creator (or an
// admin) deletes it; if someone else got it, they're told.
async function handleTaskCancel(cq: any, taskId: number): Promise<Response> {
  const chatId = cq.message.chat.id, messageId = cq.message.message_id;
  const { data: me } = await supabase
    .from("employees").select("id, clerk_user_id").eq("telegram_id", cq.from?.id ?? -1).eq("active", true).maybeSingle();
  const { data: task } = await supabase
    .from("manager_tasks").select("id, title, created_by, assignee_employee_id, notified_at").eq("id", taskId).maybeSingle();
  if (!task) {
    await answerCallback(cq.id, "המשימה כבר לא קיימת");
    await editMessage(chatId, messageId, "🗑️ המשימה בוטלה");
    return new Response("ok");
  }
  const { data: roleRow } = me?.clerk_user_id
    ? await supabase.from("user_roles").select("role").eq("user_id", me.clerk_user_id).maybeSingle()
    : { data: null };
  if (!me?.clerk_user_id || (task.created_by !== me.clerk_user_id && roleRow?.role !== "admin")) {
    await answerCallback(cq.id, "רק מי שיצר/ה את המשימה יכול/ה לבטל");
    return new Response("ok");
  }
  const { error } = await supabase.from("manager_tasks").delete().eq("id", taskId);
  if (error) { await answerCallback(cq.id, "שגיאה, נסו שוב"); return new Response("ok"); }

  await answerCallback(cq.id, "בוטל");
  await editMessage(chatId, messageId, `🗑️ בוטלה: <s>${escHtml(task.title)}</s>`);
  if (task.assignee_employee_id !== me.id && task.notified_at) {
    const { data: assignee } = await supabase
      .from("employees").select("telegram_id").eq("id", task.assignee_employee_id).maybeSingle();
    if (assignee?.telegram_id) await send(assignee.telegram_id, `🗑️ המשימה בוטלה: ${escHtml(task.title)}`);
  }
  return new Response("ok");
}

// Private "משימות" / "המשימות שלי" → the sender's open tasks with buttons.
async function handleMyTasks(chatId: string, telegramId: number | undefined): Promise<Response> {
  const emp = await activeEmployeeByTelegram(telegramId);
  if (!emp) {
    await send(chatId, "❌ לא רשום/ה במערכת. פנו למנהל.");
    return new Response("ok");
  }
  const { data: tasks } = await supabase
    .from("manager_tasks")
    .select("id, title, notes, due_date")
    .eq("assignee_employee_id", emp.id)
    .eq("status", "open");
  if (!tasks?.length) {
    await send(chatId, "✅ אין לך משימות פתוחות 🎉");
    return new Response("ok");
  }
  await sendTaskMessage(chatId, "list", tasks);
  return new Response("ok");
}

async function handleCallback(cq: any): Promise<Response> {
  const callbackId = cq.id;
  const data       = cq.data ?? "";
  const chatId     = cq.message?.chat?.id;
  const messageId  = cq.message?.message_id;
  const fromId     = cq.from?.id;

  if (!chatId || !messageId || !fromId) {
    await answerCallback(callbackId);
    return new Response("ok");
  }

  // Manager task done: "mtask:<taskId>".
  const taskId = parseTaskCallback(data);
  if (taskId) return await handleTaskCallback(cq, taskId);
  const cancelId = parseCancelCallback(data);
  if (cancelId) return await handleTaskCancel(cq, cancelId);

  // Vehicle log confirmations: "veh:take:<ms>", "veh:ret:<ms>", "veh:cancel".
  if (data.startsWith("veh:")) {
    return await handleVehicleCallback(callbackId, chatId, messageId, fromId, data);
  }

  // Opening-shift confirmation: "openconf:<rowId>".
  if (data.startsWith("openconf:")) {
    const rowId = data.slice("openconf:".length);
    const { data: row } = await supabase
      .from("opening_shift_confirmations")
      .select("*")
      .eq("id", rowId)
      .maybeSingle();

    if (!row) {
      await answerCallback(callbackId);
      await editMessage(chatId, messageId, "⚠️ הבקשה לא נמצאה.");
      return new Response("ok");
    }
    if (row.status === "confirmed") {
      await answerCallback(callbackId, "כבר אושר");
      return new Response("ok");
    }

    await supabase.from("opening_shift_confirmations")
      .update({ status: "confirmed", confirmed_at: new Date().toISOString() })
      .eq("id", rowId);
    await answerCallback(callbackId, "אושר, תודה!");
    const dateLabel = `${DAY_HE[row.day_code] ?? ""} ${ddmm(row.shift_date)}`.trim();
    await editMessage(chatId, messageId,
      `✅ אישרת/ה את פתיחת בית הקפה — ${dateLabel} בשעה 07:30. תודה! ☕`);
    console.log(`confirm-opening: row ${rowId} confirmed by tg=${fromId}`);
    return new Response("ok");
  }

  // Cancel button.
  if (data === "att:cancel") {
    await answerCallback(callbackId, "בוטל");
    await editMessage(chatId, messageId, "❌ בוטל");
    return new Response("ok");
  }

  // Confirm: "att:in:<ms>" or "att:out:<ms>".
  const m = data.match(/^att:(in|out):(\d+)$/);
  if (m) {
    const eventType = m[1] as "in" | "out";
    const tsMs      = parseInt(m[2]);

    // Reject stale prompts (>5 min old) — recorded time would no longer
    // reflect when the employee actually tapped the button.
    if (Date.now() - tsMs > 5 * 60 * 1000) {
      await answerCallback(callbackId, "פג תוקף");
      await editMessage(chatId, messageId,
        "⏱️ פג תוקף הבקשה. שלחו שוב את ההודעה.");
      return new Response("ok");
    }

    const { data: empRows } = await supabase
      .from("employees")
      .select("id, name")
      .eq("telegram_id", fromId)
      .eq("active", true)
      .limit(1);
    const emp = empRows?.[0];
    if (!emp) {
      await answerCallback(callbackId);
      await editMessage(chatId, messageId,
        "❌ לא רשום/ה במערכת. פנו למנהל.");
      return new Response("ok");
    }

    const eventAt = new Date(tsMs);
    const { error } = await supabase.from("attendance_events").insert({
      employee_id: emp.id,
      event_type:  eventType,
      event_at:    eventAt.toISOString(),
      source:      "telegram",
    });
    if (error) {
      console.error(`attendance callback insert error for ${emp.name}:`, error);
      await answerCallback(callbackId, "שגיאה");
      await editMessage(chatId, messageId, "❌ שגיאה ברישום. נסו שוב.");
      return new Response("ok");
    }

    const verb = eventType === "in" ? "נכנסת" : "יצאת";
    await answerCallback(callbackId, "נשמר");
    await editMessage(chatId, messageId,
      `✅ ${verb} ב-${israelTimeOf(eventAt)}`);
    console.log(`attendance: ${emp.name} (${emp.id}) ${eventType} @ ${eventAt.toISOString()} (confirmed)`);
    return new Response("ok");
  }

  await answerCallback(callbackId);
  return new Response("ok");
}

async function handleWebhook(req: Request) {
  const body = await req.json();

  // Inline-keyboard button press (confirmation flow).
  if (body.callback_query) {
    return await handleCallback(body.callback_query);
  }

  const message = body.message;
  if (!message?.text) return new Response("ok");

  const chatId     = String(message.chat.id);
  const chatType   = message.chat.type;
  // Strip zero-width chars and directional marks (U+200B–U+200F, U+202A–U+202E, U+FEFF)
  // that mobile keyboards sometimes prepend to RTL Hebrew text. Without this,
  // /^נכנסתי/ silently fails to match on phones.
  const rawText    = message.text;
  const text       = rawText.replace(/[​-‏‪-‮﻿]/g, "").trim();
  const telegramId = message.from?.id;
  const firstName  = message.from?.first_name ?? "";

  if (rawText !== text) {
    console.log(`webhook: stripped invisible chars from text. raw_len=${rawText.length} clean_len=${text.length}`);
  }
  console.log(`webhook: chatType=${chatType} chatId=${chatId} telegramId=${telegramId} text="${text}"`);

  // Allow private chats for availability, only allow our group for registration
  const isPrivate = chatType === "private";
  if (!isPrivate && chatId !== GROUP_ID) {
    console.log(`webhook: ignored — not private and not group (GROUP_ID=${GROUP_ID})`);
    return new Response("ok");
  }

  // /start in private DM → welcome + persistent keyboard.
  if (isPrivate && (text === "/start" || text.startsWith("/start "))) {
    const greet = firstName ? `שלום ${firstName}! 👋` : "שלום! 👋";
    await send(chatId,
      `${greet}\n\nברוכים הבאים לבוט הנוכחות של מינוטו.\n\n` +
      `לחצו על כפתור למטה כדי להחתים כניסה / יציאה או לראות את שעות החודש. ⌨️\n\n` +
      `אם עוד לא נרשמתם, שלחו את השם המלא ומספר טלפון בהודעה אחת:\n` +
      `<code>ישראל ישראלי 0501234567</code>`,
      { keyboard: ATTENDANCE_KEYBOARD },
    );
    return new Response("ok");
  }

  if (text.startsWith("/")) return new Response("ok");

  // Strip leading non-Hebrew chars (emojis, spaces, punctuation) so tapping
  // a "🟢 נכנסתי" button matches the same regex as plain typed text.
  const matchText = text.replace(/^[^א-ת]+/, "");

  // ── Rate limit ─────────────────────────────────────────────────────────
  if (!(await checkRateLimit(telegramId))) {
    console.warn(`employee-bot rate-limited telegram_id=${telegramId}`);
    return new Response("ok");
  }

  // ── Injection pre-filter ───────────────────────────────────────────────
  if (looksLikeInjection(text)) {
    console.warn(`employee-bot rejected injection attempt from telegram_id=${telegramId}: "${text.slice(0, 100)}"`);
    return new Response("ok");
  }

  // ── Group redirect: נכנסתי / יצאתי in the group falls through silently
  // otherwise. Send a one-liner pointing the employee at the private DM
  // so they know where to go next time.
  if (!isPrivate && /^(?:נכנסתי|יצאתי)(?![֐-׿])/.test(matchText)) {
    const word = /^נכנסתי(?![֐-׿])/.test(matchText) ? "נכנסתי" : "יצאתי";
    await send(chatId,
      `${firstName || "היי"}, שלחו <b>${word}</b> בצ'אט הפרטי איתי, ` +
      `לא בקבוצה: <a href="https://t.me/minuto_team_bot">@minuto_team_bot</a>`,
    );
    return new Response("ok");
  }

  // ── Manager tasks (private DM only) ─────────────────────────────────────
  // "משימות" / "המשימות שלי" → list; "משימה ..." → create.
  if (/^(?:ה?משימות(?:\s+שלי)?|משימות\s+פתוחות)\s*$/.test(matchText) || /^משימה(?![֐-׿])/.test(matchText)) {
    if (!isPrivate) {
      await send(chatId,
        `${firstName || "היי"}, משימות שולחים ומקבלים בצ'אט הפרטי איתי: ` +
        `<a href="https://t.me/minuto_team_bot">@minuto_team_bot</a>`,
      );
      return new Response("ok");
    }
    if (/^משימה(?![֐-׿])/.test(matchText)) {
      const created = await handleCreateTaskMessage(chatId, telegramId, text.replace(/^[^א-ת]+/, ""));
      if (created) return created;
    } else {
      return await handleMyTasks(chatId, telegramId);
    }
  }

  // ── Vehicle log (יומן רכב) ─────────────────────────────────────────────
  // Checked before attendance so car buttons never reach the shift handlers.
  // In the group, point people at the private chat instead.
  if (/^(?:יומן\s+רכב|לקחתי\s+את\s+הרכב|החזרתי\s+את\s+הרכב|איפה\s+הרכב|חזרה\s+לנוכחות)/.test(matchText)) {
    if (!isPrivate) {
      await send(chatId,
        `${firstName || "היי"}, את יומן הרכב מעדכנים בצ'אט הפרטי איתי: ` +
        `<a href="https://t.me/minuto_team_bot">@minuto_team_bot</a> → 🚙 יומן רכב`,
      );
      return new Response("ok");
    }
    const vehicleResponse = await handleVehicleMessage(chatId, telegramId, matchText);
    if (vehicleResponse) return vehicleResponse;
  }

  // ── Attendance check-in / check-out (private DM only) ──────────────────
  // Free-text "נכנסתי" or "יצאתי" → ask the employee to confirm via inline
  // buttons before recording. Confirmation embeds the original timestamp so
  // the recorded time is when they tapped the button, not when they confirmed.
  if (isPrivate) {
    const isCheckIn  = /^נכנסתי(?![֐-׿])/.test(matchText);
    const isCheckOut = /^יצאתי(?![֐-׿])/.test(matchText);
    if (isCheckIn || isCheckOut) {
      const eventType = isCheckIn ? "in" : "out";
      const { data: empRows } = await supabase
        .from("employees")
        .select("id, name")
        .eq("telegram_id", telegramId)
        .eq("active", true)
        .limit(1);
      const emp = empRows?.[0];
      if (!emp) {
        await send(chatId,
          `שלח קודם את שמך ומספר טלפון כדי להירשם 👆\nלדוגמה: <code>ישראל ישראלי 0501234567</code>`,
        );
        return new Response("ok");
      }

      const now    = new Date();
      const verb   = isCheckIn ? "כניסה" : "יציאה";
      const timeStr = israelTimeOf(now);
      const data   = `att:${eventType}:${now.getTime()}`;

      await send(chatId,
        `🕒 להחתים <b>${verb}</b> ב-${timeStr}?`,
        {
          inline: {
            inline_keyboard: [[
              { text: "✅ כן",     callback_data: data },
              { text: "❌ ביטול", callback_data: "att:cancel" },
            ]],
          },
        },
      );
      return new Response("ok");
    }
  }

  // ── Monthly hours report (private DM only) ─────────────────────────────
  // Triggers: "דוח", "השעות שלי", "כמה שעות".
  if (isPrivate) {
    const wantsReport =
      /^דוח(?![֐-׿])/.test(matchText) ||
      /השעות\s+שלי/.test(matchText) ||
      /כמה\s+שעות/.test(matchText);
    if (wantsReport) {
      const { data: empRows } = await supabase
        .from("employees")
        .select("id, name")
        .eq("telegram_id", telegramId)
        .eq("active", true)
        .limit(1);
      const emp = empRows?.[0];
      if (!emp) {
        await send(chatId,
          `שלח קודם את שמך ומספר טלפון כדי להירשם 👆\nלדוגמה: <code>ישראל ישראלי 0501234567</code>`,
        );
        return new Response("ok");
      }

      // Current Israel-local month boundaries.
      const israelDateFmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jerusalem",
        year: "numeric", month: "2-digit", day: "2-digit",
      });
      const todayStr = israelDateFmt.format(new Date());
      const [yearStr, monthStr] = todayStr.split("-");
      const year  = parseInt(yearStr);
      const month = parseInt(monthStr);

      const offsetFor = (ymd: string): number => {
        const probe = new Date(`${ymd}T12:00:00Z`);
        const tz = new Intl.DateTimeFormat("en-US", {
          timeZone: "Asia/Jerusalem",
          timeZoneName: "shortOffset",
        }).formatToParts(probe).find(p => p.type === "timeZoneName")?.value ?? "GMT+3";
        return parseInt(tz.replace("GMT", "").replace("+", "")) || 3;
      };
      const monthStartIL = `${yearStr}-${monthStr}-01`;
      const nextMonth    = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
      const startUTC = new Date(`${monthStartIL}T00:00:00Z`);
      startUTC.setUTCHours(startUTC.getUTCHours() - offsetFor(monthStartIL));
      const endUTC = new Date(`${nextMonth}T00:00:00Z`);
      endUTC.setUTCHours(endUTC.getUTCHours() - offsetFor(nextMonth));

      const { data: events } = await supabase
        .from("attendance_events")
        .select("event_type, event_at")
        .eq("employee_id", emp.id)
        .gte("event_at", startUTC.toISOString())
        .lt("event_at", endUTC.toISOString())
        .order("event_at", { ascending: true });

      // Group by Israel-local date, pair in/out per day.
      const byDate = new Map<string, { in: Date; out: Date | null }[]>();
      const pendingIn = new Map<string, Date>();
      let openShifts = 0;
      for (const ev of events ?? []) {
        const date = israelDateFmt.format(new Date(ev.event_at));
        if (!byDate.has(date)) byDate.set(date, []);
        if (ev.event_type === "in") {
          pendingIn.set(date, new Date(ev.event_at));
        } else {
          const inAt = pendingIn.get(date);
          if (inAt) {
            byDate.get(date)!.push({ in: inAt, out: new Date(ev.event_at) });
            pendingIn.delete(date);
          }
        }
      }
      // Anything still pending = open shift (in without out).
      for (const [date, inAt] of pendingIn.entries()) {
        byDate.get(date)!.push({ in: inAt, out: null });
        openShifts++;
      }

      let totalHours = 0;
      let workedDays = 0;
      for (const pairs of byDate.values()) {
        let dayHours = 0;
        for (const p of pairs) {
          if (p.out) dayHours += (p.out.getTime() - p.in.getTime()) / 3_600_000;
        }
        if (dayHours > 0) {
          totalHours += dayHours;
          workedDays++;
        }
      }

      const monthLabelHe = [
        "ינואר","פברואר","מרץ","אפריל","מאי","יוני",
        "יולי","אוגוסט","ספטמבר","אוקטובר","נובמבר","דצמבר",
      ][month - 1];

      let reply = `📊 <b>דוח החודש (${monthLabelHe} ${year})</b>\n\n` +
                  `ימי עבודה: <b>${workedDays}</b>\n` +
                  `סה"כ שעות: <b>${totalHours.toFixed(1)}</b>`;
      if (openShifts > 0) {
        reply += `\n\n⚠️ ${openShifts} משמרות ללא החתמת יציאה. שלחו <b>יצאתי</b> או פנו למנהל.`;
      }
      await send(chatId, reply, { keyboard: ATTENDANCE_KEYBOARD });
      console.log(`report: ${emp.name} (${emp.id}) hours=${totalHours.toFixed(1)} days=${workedDays} open=${openShifts}`);
      return new Response("ok");
    }
  }

  // ── Schedule view (private DM only) ────────────────────────────────────
  // Trigger words: "סידור", "המשמרות שלי", "מתי אני עובד".
  if (isPrivate) {
    const wantsSchedule =
      /^סידור(?![֐-׿])/.test(matchText) ||
      /המשמרות\s+שלי/.test(matchText) ||
      /מתי\s+אני\s+עובד/.test(matchText);
    if (wantsSchedule) {
      const { data: empRows } = await supabase
        .from("employees")
        .select("id, name")
        .eq("telegram_id", telegramId)
        .eq("active", true)
        .limit(1);
      const emp = empRows?.[0];
      if (!emp) {
        await send(chatId,
          `שלח קודם את שמך ומספר טלפון כדי להירשם 👆\nלדוגמה: <code>ישראל ישראלי 0501234567</code>`,
        );
        return new Response("ok");
      }

      // Most recent schedule covering today or upcoming.
      const today = new Date();
      const todayStr = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jerusalem",
        year: "numeric", month: "2-digit", day: "2-digit",
      }).format(today);
      // Look at this week's schedule (Sunday on or before today) plus future.
      const probeDate = new Date(`${todayStr}T12:00:00Z`);
      const wd = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Jerusalem", weekday: "short",
      }).format(probeDate).toLowerCase();
      const dowIdx = ["sun","mon","tue","wed","thu","fri","sat"]
        .findIndex(c => wd.startsWith(c));
      const sundayDate = new Date(probeDate);
      sundayDate.setUTCDate(sundayDate.getUTCDate() - (dowIdx === -1 ? 0 : dowIdx));
      const sundayStr = sundayDate.toISOString().slice(0, 10);

      const { data: schedules } = await supabase
        .from("schedules")
        .select("id, week_start")
        .gte("week_start", sundayStr)
        .order("week_start", { ascending: true })
        .limit(2);

      if (!schedules?.length) {
        await send(chatId, `📅 עוד לא פורסם סידור לשבוע הקרוב.`,
          { keyboard: ATTENDANCE_KEYBOARD });
        return new Response("ok");
      }

      // Find this employee in each week's assignments.
      const sectionLines: string[] = [];
      for (const sched of schedules) {
        const { data: assigns } = await supabase
          .from("schedule_assignments")
          .select("day, position, employee_name")
          .eq("schedule_id", sched.id)
          .ilike("employee_name", emp.name);

        if (!assigns?.length) continue;

        // Header for this week.
        const weekStartDate = new Date(`${sched.week_start}T12:00:00Z`);
        const weekEndDate   = new Date(weekStartDate);
        weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 5);
        const fmtShort = (d: Date) =>
          `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        sectionLines.push(`📅 <b>שבוע ${fmtShort(weekStartDate)} — ${fmtShort(weekEndDate)}</b>`);

        // Order assignments by day.
        const dayOrder = ["sun","mon","tue","wed","thu","fri"];
        const sorted = [...assigns].sort(
          (a, b) => dayOrder.indexOf(a.day) - dayOrder.indexOf(b.day),
        );
        for (const a of sorted) {
          const dayIdx = dayOrder.indexOf(a.day);
          const date = new Date(weekStartDate);
          date.setUTCDate(date.getUTCDate() + dayIdx);
          const label = POSITION_LABEL_HE[a.position] ?? a.position;
          sectionLines.push(
            `• ${DAY_HE[a.day]} ${fmtShort(date)} — ${label}`,
          );
        }
        sectionLines.push("");
      }

      if (sectionLines.length === 0) {
        await send(chatId,
          `📅 לא משובצ/ת לאף משמרת בשבועות הקרובים.`,
          { keyboard: ATTENDANCE_KEYBOARD });
        return new Response("ok");
      }

      await send(chatId, sectionLines.join("\n").trim(),
        { keyboard: ATTENDANCE_KEYBOARD });
      console.log(`schedule: ${emp.name} (${emp.id}) sent ${schedules.length} weeks`);
      return new Response("ok");
    }
  }

  // ── Availability prompt (private DM only) ──────────────────────────────
  // User taps "📅 זמינות" → bot replies with the same prompt the cron sends,
  // and the user's free-text reply gets handled by the existing classifier.
  if (isPrivate) {
    const wantsAvailability =
      /^זמינות(?![֐-׿])/.test(matchText) ||
      /הזמינות\s+שלי/.test(matchText);
    if (wantsAvailability) {
      const week = nextSunday();
      // DD/MM Israel-local of the upcoming week.
      const friday = new Date(`${week}T12:00:00Z`);
      friday.setUTCDate(friday.getUTCDate() + 5);
      const fmtShort = (d: Date) =>
        `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const sundayDt = new Date(`${week}T12:00:00Z`);

      await send(chatId,
        `📅 <b>זמינות לשבוע ${fmtShort(sundayDt)} — ${fmtShort(friday)}</b>\n\n` +
        `שלחו את הימים שאתם פנויים השבוע 👇\n\n` +
        `דוגמאות:\n` +
        `<code>ראשון, שני, שישי</code>\n` +
        `<code>שני, חמישי עד 14:00, שישי</code>\n` +
        `<code>כל הימים</code>  |  <code>לא יכול השבוע</code>`,
        { keyboard: ATTENDANCE_KEYBOARD },
      );
      return new Response("ok");
    }
  }

  // If message contains a phone number pattern, treat as name registration
  const phonePattern = /05\d[\d\-]{7,8}/;
  const hasPhone = phonePattern.test(text);
  const result = await classifyMessage(text);
  console.log(`webhook: claude classified as type=${result.type}`, JSON.stringify(result));

  // Fallback: if Claude returned "other" but message has phone → force name classification
  const finalResult = (result.type === "other" && hasPhone)
    ? await (async () => {
        const nameOnly = text.replace(phonePattern, "").trim();
        const phone    = text.match(phonePattern)?.[0] ?? undefined;
        return { type: "name" as const, name: nameOnly, phone };
      })()
    : result;

  // ── Name registration ──────────────────────────────────────────────────────
  if (finalResult.type === "name" && finalResult.name) {
    const result = finalResult;
    // Check if already registered by telegram_id
    const { data: existing } = await supabase
      .from("employees")
      .select("id, name")
      .eq("telegram_id", telegramId)
      .limit(1);

    if (existing?.[0]) {
      await send(chatId, `👋 <b>${existing[0].name}</b>, כבר רשום/ה במערכת!`,
        { keyboard: ATTENDANCE_KEYBOARD });
      return new Response("ok");
    }

    // Check if name already exists. Only bind this telegram_id to an
    // existing record if that record currently has NO telegram_id (i.e.
    // it was pre-created by an admin in the dashboard and is waiting for
    // the employee to register). If the existing record already has a
    // telegram_id, this would be a hijack — an attacker who knows a
    // coworker's name could bind their own Telegram account to it and
    // impersonate them. Refuse the rebind and alert the user.
    const { data: byName } = await supabase
      .from("employees")
      .select("id, name, telegram_id")
      .ilike("name", result.name)
      .limit(1);

    if (byName?.[0]) {
      const existingRecord = byName[0];
      if (existingRecord.telegram_id) {
        // Already bound to someone else — refuse and log.
        console.warn(
          `employee-bot refused hijack attempt: name="${result.name}" ` +
          `attacker_tg=${telegramId} existing_tg=${existingRecord.telegram_id}`
        );
        await send(chatId,
          `⚠️ השם "${result.name}" כבר רשום במערכת עם חשבון אחר.\n` +
          `אם זה אתה, פנה למנהל כדי לעדכן את החשבון.`
        );
        return new Response("ok");
      }
      // Safe to bind — record has no telegram_id yet, likely pre-created by admin
      await supabase.from("employees")
        .update({ telegram_id: telegramId, ...(result.phone ? { phone: result.phone } : {}) })
        .eq("id", existingRecord.id);
      await send(chatId, `✅ <b>${existingRecord.name}</b>, נרשמת בהצלחה! 🎉`,
        { keyboard: ATTENDANCE_KEYBOARD });
    } else {
      // Create new employee record
      await supabase.from("employees").insert({
        user_id:     "pending",
        name:        result.name,
        phone:       result.phone ?? null,
        telegram_id: telegramId,
        role:        "general",
        max_days:    5,
        active:      false,
      });
      await send(chatId,
        `✅ <b>${result.name}</b>, נוספת לרשימה! 🎉\n` +
        `המנהל יגדיר את התפקיד שלך בקרוב. ` +
        `אחרי שתאושרו, שלחו <code>/start</code> כדי לקבל את כפתורי הנוכחות.`,
      );
    }
    return new Response("ok");
  }

  // ── Availability ───────────────────────────────────────────────────────────
  if (finalResult.type === "availability") {
    const result = finalResult;
    // Find employee by telegram_id
    const { data: empRows, error: empErr } = await supabase
      .from("employees")
      .select("*")
      .eq("telegram_id", telegramId)
      .eq("active", true)
      .limit(1);

    console.log(`availability: lookup telegram_id=${telegramId} active=true → found=${empRows?.length ?? 0}`, empErr ?? "");

    const emp = empRows?.[0];
    if (!emp) {
      console.log(`availability: employee not found for telegram_id=${telegramId}`);
      await send(chatId,
        `שלח קודם את שמך ומספר טלפון כדי להירשם 👆\nלדוגמה: <code>ישראל ישראלי 0501234567</code>`
      );
      return new Response("ok");
    }

    const week = nextSunday();
    const days = result.days!;
    console.log(`availability: saving for ${emp.name} week=${week} days=`, JSON.stringify(days));

    const { data: existing } = await supabase
      .from("availability_submissions")
      .select("id")
      .eq("employee_id", emp.id)
      .eq("week_start", week)
      .limit(1);

    let saveError = null;
    if (existing?.[0]) {
      const { error } = await supabase.from("availability_submissions")
        .update({ days, submitted_at: new Date().toISOString() })
        .eq("id", existing[0].id);
      saveError = error;
    } else {
      const { error } = await supabase.from("availability_submissions")
        .insert({ employee_id: emp.id, week_start: week, days });
      saveError = error;
    }

    if (saveError) {
      console.error(`availability: DB save error for ${emp.name}:`, saveError);
      await send(chatId, `❌ שגיאה בשמירת הזמינות. נסה שוב מאוחר יותר.`);
      return new Response("ok");
    }

    console.log(`availability: saved successfully for ${emp.name}`);
    const entries = Object.entries(days);
    if (entries.length === 0) {
      await send(chatId, `✅ נרשם — לא יכול השבוע הבא`);
    } else {
      const list = entries.map(([d, v]) =>
        v === true ? DAY_HE[d] : `${DAY_HE[d]} (עד ${v})`
      ).join(", ");
      await send(chatId, `✅ נרשם! הימים שלך: <b>${list}</b>`);
    }
    return new Response("ok");
  }

  // ── Private-DM fallback ────────────────────────────────────────────────
  // Anything that lands here in private was a real DM that didn't match
  // any handler. Reply with a hint so employees never see total silence.
  if (isPrivate) {
    await send(chatId,
      `🤔 לא הבנתי.\n\n` +
      `🟢 שלחו <b>נכנסתי</b> בכניסה למשמרת\n` +
      `🔴 שלחו <b>יצאתי</b> בסיום\n` +
      `📊 שלחו <b>דוח</b> כדי לראות שעות החודש\n` +
      `🚙 רכב העבודה — דרך הכפתור <b>יומן רכב</b>`,
    );
  }
  return new Response("ok");
}

// ── Main ──────────────────────────────────────────────────────────────────────

serve(runLogged("employee-bot", async (req, _log) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const action = new URL(req.url).searchParams.get("action") ?? req.headers.get("x-action");

    // Action endpoints. verify_jwt is off and CORS is not auth, so the caller
    // is checked here. remind and publish come from the Schedule page (admins
    // and schedule managers) and remind also from cron; the rest only from
    // cron (service key).
    if (action) {
      // task-notify and task-done-notify come from the "משימות לצוות" page:
      // admins add tasks for anyone, staff add tasks for themselves, and the
      // assignee ticks tasks off. Any staff member may call them: each only
      // sends the one message its task is due (first DM to the assignee, or
      // the creator's "done" notice), once, claimed in the row.
      const allowed = action === "remind" || action === "publish"
        ? await hasRole(req, ["admin", "schedule_manager"])
        : action === "task-notify" || action === "task-done-notify"
          ? await isStaff(req)
          : await isServiceCaller(req);
      if (!allowed) return forbidden(corsHeaders);
      if (action === "onboard") return await handleOnboard();
      if (action === "remind")  return await handleRemind();
      if (action === "publish") return await handlePublish(req);
      if (action === "confirm-opening")          return await handleConfirmOpening();
      if (action === "confirm-opening-followup") return await handleConfirmOpeningFollowup();
      if (action === "task-notify")      return await handleTaskNotify(req);
      if (action === "task-done-notify") return await handleTaskDoneNotify(req);
      if (action === "task-reminders")   return await handleTaskReminders();
      if (action === "direct-message")   return await handleDirectMessage(req);
      if (action === "diagnose") {
        // One-shot diagnostic: ask Telegram what webhook is set, plus a
        // hash-only echo of our local secret so we can spot a mismatch
        // without exposing the secret.
        const wh = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo`);
        const me = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
        const whJson = await wh.json();
        const meJson = await me.json();
        const localSecretHash = WEBHOOK_SECRET
          ? await sha256(WEBHOOK_SECRET).then(s => s.slice(0, 12))
          : null;
        return new Response(JSON.stringify({
          bot:               meJson?.result ?? null,
          webhook:           whJson?.result ?? null,
          local_secret_set:  !!WEBHOOK_SECRET,
          local_secret_hash: localSecretHash,
          group_id_set:      !!GROUP_ID,
        }, null, 2), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: `unknown action: ${action}` }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Telegram webhook — verify X-Telegram-Bot-Api-Secret-Token header.
    // Fails closed: with no secret configured nothing is accepted.
    const tgSecret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (!WEBHOOK_SECRET || tgSecret !== WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    return await handleWebhook(req);
  } catch (err) {
    console.error("Employee bot error:", err);
    return new Response("ok");
  }
}, {
  scope: (req) => {
    // The cron actions and direct-message. The Telegram webhook (employee messages),
    // publish, onboard and diagnose write no rows.
    const action = new URL(req.url).searchParams.get("action") ?? req.headers.get("x-action")
    return action === "remind" || action === "confirm-opening" || action === "confirm-opening-followup" || action === "task-reminders" || action === "direct-message" ? { action } : null
  },
  judge: (out, _res, scope) => {
    const W = (e: string, m: string, d?: Record<string, unknown>) => [e, m, d] as [string, string, Record<string, unknown>?]
    // The handler's catch answers a plain "ok" (200) when an action throws.
    if (out === null) return { status: 'error', summary: { note: 'non-JSON reply: the action threw' }, warnings: [W('action.threw', `${scope.action} threw; see the console log`)] }
    const failed = Number(out?.failed) || 0
    const warnings: Array<[string, string, Record<string, unknown>?]> = []
    if (failed > 0) warnings.push(W('remind.failed', `${failed} reminder DM(s) failed`, { failed }))
    if (out?.reason === 'no telegram') warnings.push(W('opening.no_telegram', 'opening employee has no Telegram id; confirmation not sent'))
    if (scope.action === 'confirm-opening' && out?.ok === true && out?.sent === 0 && !out?.reason) warnings.push(W('opening.send_fail', 'opening confirmation DM was not delivered'))
    // A refused or rejected DM is a handled outcome: the code tells the watchdog it is not a crash.
    const code = scope.action === 'direct-message' && out?.ok === false ? out?.error_code ?? 'direct_message_not_sent' : undefined
    return {
      status: out?.ok === true && warnings.length > 0 ? 'partial' : undefined,
      // Counts only: no employee names, chat ids or message text.
      summary: { sent: out?.sent, failed: out?.failed, reminded: out?.reminded, alerted: out?.alerted, reason: typeof out?.reason === 'string' ? out.reason.slice(0, 60) : undefined, code },
      warnings,
    }
  },
}));

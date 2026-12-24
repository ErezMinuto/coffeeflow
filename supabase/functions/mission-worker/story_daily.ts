// One IG story every day (owner, 2026-12-15): "we need a story every day and
// it doesn't matter if I choose to publish it or not". The day's story is done
// once its instagram_post is queued for review; what the owner then does with
// it (publish, reject, leave it) does not matter to the cadence.
//
// Twice the story stopped for days because the cadence mission believed an old
// progress note over the database (2026-12-08..09 and 2026-12-14..15: "today's
// story is done, standing by"). Notes carry no date, so a note from yesterday
// read like one from today. Here: the cadence mission's notes are stamped with
// the UTC time they were written and it is shown only today's.

const STAMP = /^\[(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}Z\] /

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10)
}

export function stampNote(note: string, now: Date): string {
  return STAMP.test(note) ? note : `[${now.toISOString().slice(0, 16).replace('T', ' ')}Z] ${note}`
}

// Today's notes only (UTC). Unstamped notes predate the stamp, so they are old.
export function notesForToday(notes: string[], now: Date): string[] {
  const day = utcDay(now)
  return notes.filter(n => STAMP.exec(n)?.[1] === day)
}

// The alert hour (UTC): 14:00 UTC is 16:00 in Israel, leaving the afternoon to
// render, review and publish the day's story.
export const STORY_ALERT_HOUR_UTC = 14

// Whether to tell the owner that today's story is still missing: once a day,
// from STORY_ALERT_HOUR_UTC on.
export function storyAlertDue(storyRemainingToday: number, now: Date, lastAlertDay: unknown): boolean {
  return storyRemainingToday > 0 && now.getUTCHours() >= STORY_ALERT_HOUR_UTC && lastAlertDay !== utcDay(now)
}

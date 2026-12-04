// What `opted_in` the Resend contact sync writes for one contact.
//
// Resend is the source of truth for unsubscribes (the unsubscribe link marks the
// contact there), but not for opt-ins: resend-webhook opts an address out only in
// marketing_contacts on a spam complaint or a hard bounce, and leaves it
// subscribed in Resend. If the sync copied Resend's flag as-is, the next run would
// quietly put those addresses back on the list.
//
// So the sync only moves opted_in from true to false, never back:
//   Resend unsubscribed        → false
//   opted out here already     → false (stays out)
//   otherwise (opted in, new)  → true
//
// Opting back in is done by the newsletter form (forms-submit), which writes
// opted_in = true to marketing_contacts itself. The public `subscribe` action
// cannot do it: it is unauthenticated and writes only to Resend, so anyone could
// otherwise re-add an address that complained.
export function syncedOptedIn(resendUnsubscribed: boolean, optedOutHere: boolean): boolean {
  return !resendUnsubscribed && !optedOutHere;
}

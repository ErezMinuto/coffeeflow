-- Switch for resend-webhook's Resend opt-out mirror (resend_optout.ts).
--
-- On a spam complaint or a permanent bounce, resend-webhook sets
-- marketing_contacts.opted_in = false. With this switch on it also marks the
-- Resend contact unsubscribed (top-level PATCH /contacts/{email}), so Resend
-- and our table agree. It reads the contact first and logs the previous flag
-- to system_logs (events optout.*), which is the undo record.
--
-- Starts enabled in dry-run: reads the Resend contact and logs
-- optout.would_unsubscribe, writes nothing. Set dry_run:false to write;
-- enabled:false (or deleting the row) turns it off. Additive only.

INSERT INTO public.ops_profile (key, value, description)
VALUES ('resend_optout_mirror',
        '{"enabled": true, "dry_run": true}'::jsonb,
        'resend-webhook: on a spam complaint or permanent bounce, also mark the Resend contact unsubscribed. enabled:false = off. dry_run:true = read the contact and log optout.would_unsubscribe to system_logs, write nothing. dry_run:false = PATCH unsubscribed:true; the previous flag is logged (previous_unsubscribed) for undo.')
ON CONFLICT (key) DO NOTHING;

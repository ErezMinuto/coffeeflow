-- One-off data repair for the Resend event-linking bug (PR #608).
--
-- generate-campaign wrote a campaign's 'sent' rows only after its last Resend
-- batch, so resend-webhook stored most delivered/opened/clicked/bounced events
-- of a large send with campaign_id NULL and never bumped the campaign counters.
-- Checked 2026-12-02: campaigns 59, 60 and 81 are affected (81 showed 28
-- delivered of 3,628; matched by resend_email_id it is 3,567).
--
-- This migration
--   1. links each NULL non-'sent' event to the campaign of the 'sent' row with
--      the same resend_email_id (checked 2026-12-02: no id maps to two campaigns);
--   2. adds the opened/clicked/bounced rows it actually linked to that campaign's
--      open_count / click_count / bounce_count (the webhook counts one per
--      stored row, so this matches what it would have counted);
--   3. opts out addresses that bounced permanently but are still opted in
--      (the webhook compared "Permanent" case-sensitively, so it never did).
--
-- Additive and reversible: every row it changes is first copied, with its old
-- values, into a backup table. Undo (in one transaction):
--   update public.campaign_events e set campaign_id = null, user_id = b.old_user_id
--     from public.backup_20261202_campaign_events_link b where b.id = e.id;
--   update public.campaigns c set open_count = b.open_count, click_count = b.click_count,
--     bounce_count = b.bounce_count from public.backup_20261202_campaign_counters b where b.id = c.id;
--   update public.marketing_contacts m set opted_in = true, updated_at = b.updated_at
--     from public.backup_20261202_contacts_bounced b where b.id = m.id;
--
-- Running it a second time fails at the first CREATE TABLE (the backup already
-- exists) and, being one transaction, changes nothing.
-- Old events still with campaign_id NULL afterwards have no matching 'sent' row
-- (automations, test sends from before sent rows existed, other senders).

begin;

-- ── backups (old values of exactly the rows changed below) ───────────────────

create table public.backup_20261202_campaign_events_link as
select e.id, e.user_id as old_user_id, s.campaign_id as new_campaign_id, s.user_id as new_user_id,
       e.event_type, e.resend_email_id
from public.campaign_events e
join (
  select distinct on (resend_email_id) resend_email_id, campaign_id, user_id
  from public.campaign_events
  where event_type = 'sent' and campaign_id is not null and resend_email_id is not null
  order by resend_email_id, created_at
) s using (resend_email_id)
where e.campaign_id is null
  and e.event_type <> 'sent';

create table public.backup_20261202_campaign_counters as
select c.id, c.open_count, c.click_count, c.bounce_count
from public.campaigns c
where c.id in (select distinct new_campaign_id from public.backup_20261202_campaign_events_link);

create table public.backup_20261202_contacts_bounced as
select m.id, m.email, m.opted_in, m.updated_at
from public.marketing_contacts m
where m.opted_in
  and lower(trim(m.email)) in (
    select lower(trim(recipient_email))
    from public.campaign_events
    where event_type = 'bounced'
      and lower(coalesce(event_data->>'bounce_type', '')) in ('permanent', 'hard')
      and recipient_email is not null
  );

-- Backups hold customer email addresses: same access as the source tables
-- (service role only), never the anon key.
alter table public.backup_20261202_campaign_events_link enable row level security;
alter table public.backup_20261202_campaign_counters    enable row level security;
alter table public.backup_20261202_contacts_bounced     enable row level security;
revoke all on public.backup_20261202_campaign_events_link from anon, authenticated;
revoke all on public.backup_20261202_campaign_counters    from anon, authenticated;
revoke all on public.backup_20261202_contacts_bounced     from anon, authenticated;

-- ── 1+2. link the orphaned events, and count exactly the rows linked ─────────

with linked as (
  update public.campaign_events e
  set campaign_id = b.new_campaign_id,
      user_id     = b.new_user_id
  from public.backup_20261202_campaign_events_link b
  where e.id = b.id
    and e.campaign_id is null
  returning e.campaign_id, e.event_type
)
update public.campaigns c
set open_count   = coalesce(c.open_count, 0)   + a.opened,
    click_count  = coalesce(c.click_count, 0)  + a.clicked,
    bounce_count = coalesce(c.bounce_count, 0) + a.bounced
from (
  select campaign_id as id,
         count(*) filter (where event_type = 'opened')  as opened,
         count(*) filter (where event_type = 'clicked') as clicked,
         count(*) filter (where event_type = 'bounced') as bounced
  from linked
  group by campaign_id
) a
where c.id = a.id;

-- ── 3. opt out permanently bounced addresses ─────────────────────────────────

update public.marketing_contacts m
set opted_in = false,
    updated_at = now()
from public.backup_20261202_contacts_bounced b
where m.id = b.id
  and m.opted_in;

commit;

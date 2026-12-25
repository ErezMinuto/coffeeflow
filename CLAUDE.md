# CoffeeFlow — AI Development Guide

This file is read automatically by Claude Code at the start of every session.
All AI assistants working on this project MUST follow the rules below.

---

## ⚠️ Ground Rules for All AI Assistants

1. **Always `git pull` before starting any work.** Never assume your local state is current.
2. **Never push directly to `main`.** Open a PR — another developer reviews it first.
3. **Never create new bots, new edge functions, or new Supabase projects.** Work within what exists.
4. **Before touching any edge function** — read its current code first. Do not rewrite from scratch.
5. **If something "doesn't seem right"** — stop and ask the developer. Do not silently redesign.
6. **Never ask for a credential to be pasted into chat.** Everything is in Vault or the
   local store — run `./scripts/secrets-doctor.sh`. See *Credentials* below.
7. **After deploying any edge function** — re-patch `verify_jwt: false` via the Management API (deploys reset it).
8. **Every change must receive a PASS verdict from a real Gemini QA API call before it is
   reported done.** Never write, simulate or assume a Gemini verdict or reply yourself. The one
   exception: a FAIL is acceptable when its only remaining objections are findings the developer
   explicitly waived (last bullet). Any other finding still blocks.
   - You may not overrule a Gemini finding on your own authority, and you may not instruct
     Gemini to drop a finding. You may present evidence and ask it to reconsider.
   - If you disagree with a finding (you think it is wrong, out of scope, or not worth fixing),
     send Gemini your counter-argument with the actual code as evidence and iterate until you
     both agree on a resolution: a code fix you both think is good, or Gemini conceding that the
     existing code can be left as it is. Apply the agreed fix (if any), then run Gemini QA again.
   - Gemini is stateless. When it conceded a finding, include its concession verbatim (quoted
     from its actual reply) in every later Gemini QA request for that change, so it does not
     raise the same finding again. Never paraphrase or invent a concession.
   - If you are still split after 2 rounds of argument on a finding, or Gemini QA keeps
     flagging a finding it already conceded, put both positions to the developer and stop until they answer; never assume or simulate their decision.
   - If the developer decides the finding must be fixed, fix it and get a Gemini PASS as usual.
   - If the developer explicitly waives the finding, record it (finding, both positions,
     decision) in the PR description or report and include it in every later Gemini QA request
     for that change.

---

## Supabase Projects

| Environment | Project ID | URL |
|-------------|------------|-----|
| **Production** | `ytydgldyeygpzmlxvpvb` | `https://ytydgldyeygpzmlxvpvb.supabase.co` |

There is **no dev Supabase project**. The old dev project (`emnijrlfiuwbddjahkzn`) is gone:
production is the only Supabase project on the account (checked 2026-11-23, confirmed by the owner
2026-12-15). Do not plan, offer or wait for a dev step. Migrations reach production through
Actions → Apply database migration (`target: prod`, the only target).

> **Rule for AI assistants**: Deploy to prod only when explicitly asked. Every database and edge
> function change lands on production, so make it safe there instead of "testing on dev first":
> - **Migrations are additive only** — new tables, columns, functions, policies. Never drop,
>   rename or rewrite existing objects or data without the developer's explicit OK. Apply only
>   after the PR is reviewed, via Actions → Apply database migration (`target: prod`).
> - **A migration that changes existing rows** (an `UPDATE`, a backfill), once the developer
>   has OK'd it: (1) save the affected rows, (2) rehearse the exact SQL on prod inside
>   `BEGIN; … ; SELECT <check>; ROLLBACK;` through the Management API query endpoint,
>   (3) apply it with the workflow, (4) compare the rows with the saved copy: only the
>   intended change may differ. Make the SQL safe to run twice.
> - **New behaviour starts dry-run.** It reports what it would change without writing; then it
>   is tried on a single test item (a draft post, a hidden product); then switched on with a
>   setting (e.g. in `ops_profile`) that can turn it off at once.
> - **Every write to the live site keeps the old value** so it can be undone: read the current
>   value, `beginChange()`, write, `finishChange()` (`_shared/site_change_log.ts`, readers and
>   writers in `_shared/site_io.ts`, table `site_change_log`). No backup → no write.
> - **The admin chat never writes live content itself.** Its tools file a `proposed` change; the
>   owner approves, rejects or undoes it in the dashboard's approvals inbox
>   (`handle-seo-chat` actions `site_change.*`, admin Clerk token only, never the service key).

---

## Environments

### Architecture
```
main branch    →  Vercel PRODUCTION  →  Supabase PROD
other branches →  no deployment      (preview/** branches → Vercel PREVIEW, see below)
```

### Local Setup (for each developer)
1. Copy `.env.local.example` → `.env.local`
2. Fill in the Supabase URL + anon key (get from project owner). With no dev project these are
   **production** values — the local app reads and writes real data.
3. Run `npm start`

### Vercel Preview Deployments
- Two Vercel projects build from this repo: **coffeeflow-thaf** (the CoffeeFlow app, repo root)
  and **dashboard** (the marketing dashboard, `dashboard/`). A push that builds counts twice
  toward Vercel's daily deployment limit.
- So only `main` deploys. Pushes to any other branch build nothing (`git.deploymentEnabled`
  in `vercel.json` and `dashboard/vercel.json`). To get a preview URL, push to a branch named
  `preview/<something>`.
- Finish and test work before pushing, push once per PR where possible, and merge to `main`
  at most once a day.
- Preview builds are **not isolated**: their Supabase variables either point at production or at
  the deleted dev project (then the preview cannot load data). Check in Vercel → Project
  Settings → Environment Variables before relying on a preview.

### Seed Data
- File: `supabase/seed.sql`
- Contains: 6 origins, 3 roast profiles, 6 products, 3 employees
- Written for the old dev database. **Do not run it**: with no dev project, the only database is
  production, and it would insert test rows into real tables.

---

## Bot Architecture — DO NOT CHANGE

There are exactly **3 Telegram bots + 1 WhatsApp bot**. Each bot has **one** dedicated Supabase Edge Function.
**Never merge responsibilities. Never create new bots. Never move logic between functions.**

| Bot | Username | Edge Function | Responsibility |
|-----|----------|---------------|----------------|
| Minuto Coffee Alerts | @minuto_coffee_bot | `coffee-bot` | Packing reports (private messages from employees) |
| Minuto Team Bot | @minuto_team_bot | `employee-bot` | Work schedules & availability (private + group); manager tasks assigned to a staff member (private DM) |
| CoffeeFlow Tasks | (tasks bot) | `telegram-bot` | Waiting customers (group only) |
| Minuto WhatsApp Advisor | (WhatsApp Business number) | `whatsapp-bot` | Customer-facing coffee advisor for click-to-WhatsApp ad leads |

### Per-function rules
- **coffee-bot**: `/stock` and free-text packing reports only. Deducts `roasted_stock`, increments `packed_stock`, logs to `packing_logs`. Uses `COFFEE_BOT_TOKEN`. No task or schedule logic.
- **employee-bot**: Name registration, availability submissions, weekly schedule reminders, attendance, vehicle log, and **manager tasks** (`manager_tasks` table, CoffeeFlow page "משימות לצוות"): DM the assignee a new task, daily reminder for due/overdue tasks (cron `manager-tasks-reminder-daily`), ✅ button marks done and tells the creator. `?action=direct-message` (service key only) sends one plain-text DM to one named active employee; it previews unless `send: true`. Uses `TELEGRAM_BOT_TOKEN`. No packing or waiting-customer logic.
- **telegram-bot**: `/tasks`, `/done`, free-text customer requests in group chat only. Uses `TELEGRAM_BOT_TOKEN`. **No packing, no stock, no schedule logic.**
- **whatsapp-bot**: Customer-facing coffee advisor for click-to-WhatsApp ad leads: asks taste preferences, recommends Minuto roasted coffee from the live catalog (Gemini). Uses `WHATSAPP_*` secrets. Verifies Meta's `X-Hub-Signature-256` on every POST (deployed `--no-verify-jwt`, so the HMAC is its only auth). The number is shared with the WhatsApp Business app (coexistence): the bot answers only click-to-WhatsApp ad leads, and goes silent for good in a chat once a team member replies from the app. No packing, stock, schedule or task logic.

---

## Frontend Architecture

- **Framework**: React (Create React App) + React Router
- **Deployed to**: Vercel (auto-deploy on push to `main`)
- **State**: `src/lib/context.jsx` — AppContext holds all DB hooks + `refreshAll()`
- **Auto-refresh**: `src/App.jsx` calls `refreshAll()` on every route navigation
- **DB hooks**: `src/lib/hooks.js` — `useSupabaseData(table, { filterByUser })`

### filterByUser rules
- `filterByUser: true` (default) — for per-user tables like `cost_settings`
- `filterByUser: false` — for all shared org-wide tables (products, origins, roasts, operators, employees, schedules, marketing, packing_logs, etc.)
- **Never add `filterByUser: true` to a shared business table** — it breaks multi-user access

---

## Credentials — never paste a secret into chat

Every credential a session needs is reachable without anyone typing it into the
conversation. Two tiers:

| Tier | What | Where it lives |
|------|------|----------------|
| **Bootstrap** | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | configured once per environment |
| **Everything else** | access token, LLM keys, Woo, Meta, Google, MFlow, Resend | **Supabase Vault**, fetched on demand |

Canonical list of names: `scripts/secret-names.txt`.

Add or rotate one with a single command — it prompts twice, hidden, and writes
straight to Vault. The value never reaches a file, your shell history, or a
conversation:

```bash
./scripts/set-secret.sh SUPABASE_DB_URL     # knows this one: asks for the password only
./scripts/set-secret.sh GEMINI_API_KEY
./scripts/set-secret.sh --list              # names only, never values
./scripts/set-secret.sh --delete NAME
```

Never paste a credential to an assistant, and never put one in a repo file.

### Per environment

**This Mac.** `./scripts/install-secrets.sh --link` creates
`~/.config/coffeeflow/secrets.env` (chmod 600, outside the repo) and adds a block to
`~/.zshenv` that exports it into any shell started inside the repo — including the
shells Claude Code runs commands in.

Do not copy the Supabase keys out of the dashboard by hand — `SUPABASE_ACCESS_TOKEN`
already authorizes fetching them:

```bash
./scripts/fetch-supabase-keys.sh    # writes URL + anon + service_role into the store
```

That leaves only `SUPABASE_DB_URL` to enter manually, because a database password is
resettable but never readable.

**Cloud session (a task sent from your phone).** A cloud session sees nothing on the
Mac, so set those same two variables (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) in
the cloud environment's own settings (session title bar → environment → Edit). That
is the entire provisioning step. At session start `scripts/session-start.sh` (the
`SessionStart` hook) fetches everything else from Vault into the container's chmod-600
store and makes every later command load it, so no one runs anything by hand:

```bash
./scripts/secrets-doctor.sh --live       # confirm what landed
```

### Deploying edge functions — merge to main

**A merge to `main` deploys every edge function it changed**
(`.github/workflows/deploy-edge-functions.yml`). It follows imports, so a change
to `_shared/*` or `seo-agent/*` deploys exactly the functions that bundle it.
Before each deploy it checks that production equals git *before* the merge; if
production has code git doesn't, that function is refused and the run fails
with the differing files. Reconcile it, then Actions → Deploy edge functions →
Run workflow with the function names (and `force` once checked by hand).

Do not deploy by hand after a merge — the workflow already did. The script
below is for emergencies only:

```bash
./scripts/deploy-functions.sh coffee-bot mission-worker   # named functions
./scripts/deploy-functions.sh --shared   # everything bundling _shared/claude.ts or seo-agent/
./scripts/deploy-functions.sh --all      # every function
```

Always deploys from the repo it lives in, applies `--no-verify-jwt` to the functions
that need it, and uses the local `supabase` CLI or fetches the pinned one via npm (so it
works in a cloud container too). Editing `_shared/*` or `seo-agent/*` changes every
importing function — deploy with `--shared`.

### Non-secret context

`public.ops_profile` holds operating facts any session should know before acting
(prod project ref, 330g retail bag, MFlow as the single revenue source, which bot
owns which edge function). `scripts/bootstrap-from-db.sh` prints it. Put facts there
rather than re-explaining them each session — but **never** a credential.

Schema for both: `supabase/migrations/20260920_ops_profile_and_vault_reader.sql`.
`public.ops_get_secrets` is `service_role` only — unlike most RPCs here, it is
unreachable with the anon key.

### Rules for AI assistants

- **Discover, don't ask.** `./scripts/secrets-doctor.sh` lists what is available:
  names, lengths and a 3-character prefix, never values.
- **Use by expansion only**: `curl -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"`.
  Never `cat`, `echo`, `env` or `printenv` a credential.
- **Headers, not query strings.** A token in a URL leaks into logs, retries and
  error output.
- **Never call `ops_get_secrets` ad hoc** — its response body *is* the secrets, and
  it would land in the transcript. Source `scripts/bootstrap-from-db.sh` instead.
- **A missing credential goes into Vault**, not into chat and not into a repo file.
- `.claude/hooks/block-secret-dumps.sh` (a `PreToolUse` hook) refuses commands whose
  effect is to print a credential. If it fires, rewrite the command — do not work
  around it. Regression suite: `bash .claude/hooks/test-block-secret-dumps.sh`.
- Secrets that only **edge functions** read stay in `supabase secrets set`. The Vault
  entries are for what runs in a session's own shell.

---

## Environment Variables (Supabase Secrets)

| Variable | Used By |
|----------|---------|
| `COFFEE_BOT_TOKEN` | coffee-bot only |
| `TELEGRAM_BOT_TOKEN` | telegram-bot + employee-bot |
| `TELEGRAM_CHAT_ID` | telegram-bot (group chat ID) |
| `COFFEEFLOW_USER_ID` | all functions |
| `ANTHROPIC_API_KEY` | coffee-bot, telegram-bot |
| `CLERK_SECRET_KEY` | clerk-user-lookup |
| `GOOGLE_DEVELOPER_TOKEN` | google-sync, google-ads-draft |
| `GOOGLE_CUSTOMER_ID` | google-sync, google-ads-draft |
| `GOOGLE_MERCHANT_ID` | google-ads-draft (Performance Max product feed) |
| `GOOGLE_MAX_DAILY_BUDGET_ILS` | google-ads-draft (default 100) |
| `GOOGLE_MONTHLY_BUDGET_ILS` | google-ads-draft (default 3500) |
| `WHATSAPP_APP_SECRET` | whatsapp-bot (Meta app secret, verifies X-Hub-Signature-256) |
| `WHATSAPP_VERIFY_TOKEN` | whatsapp-bot (webhook GET handshake, any random string) |
| `WHATSAPP_ACCESS_TOKEN` | whatsapp-bot (system-user token with whatsapp_business_messaging) |
| `WHATSAPP_PHONE_NUMBER_ID` | whatsapp-bot (sending number's Cloud API id) |
| `SUPABASE_SERVICE_ROLE_KEY` | all functions (auto-injected) |

**Critical**: Use the JWT-format service role key (starts with `eyJ`). The `sb_secret_*` format breaks PostgREST UPDATE/INSERT.

---

## Supabase Edge Functions — Deployment

```bash
# Deploy a single function — always use --no-verify-jwt for functions that need it
/opt/homebrew/bin/supabase functions deploy <function-name> --project-ref ytydgldyeygpzmlxvpvb --no-verify-jwt
```

Functions that MUST always be deployed with `--no-verify-jwt`. The source of truth is `NO_VERIFY_JWT` in
`scripts/deploy-functions.sh`, which the auto-deploy uses:
- `coffee-bot`, `employee-bot`, `telegram-bot`, `whatsapp-bot`, `resend-webhook` (Svix), `woo-webhook` (HMAC),
  `clerk-user-lookup`, `marketing-advisor`, `google-ads-draft`, `meta-ads-draft`, `attendance-export`, `artisan-import`,
  `attendance-reminder`, `blog-publish`, `email-automation-scheduler`, `export-to-sheets`, `forms-submit`, `ga4-sync`,
  `generate-campaign`, `google-exchange-token`, `google-search-sync`, `meta-exchange-token`, `meta-publish`, `meta-sync`,
  `purge-old-media`, `rfm-sync`, `set-post-faq`, `visual-overlay`, `woo-orders-sync`, `woo-products-enrich`, `woo-stock-check`

`deploy-functions.sh` refuses to deploy a function that runs with `verify_jwt=false` in prod but is missing from
that list, so a forgotten entry fails the deploy instead of silently 401ing the function's callers.

`--no-verify-jwt` turns off the gateway's check, so each of these must check its own caller in code:
`_shared/service_caller.ts` (service role only) or `_shared/role_caller.ts` (service role, or a signed-in
user's Clerk token with the right role). The gateway's check is not a substitute: it accepts the public anon key.

> The `--no-verify-jwt` flag replaces the old curl PATCH workaround. No post-deploy patching needed.

---

## Debugging — read the logs first

Edge functions write structured, durable logs to the `system_logs` table via
`supabase/functions/_shared/logger.ts`. Read them with:

```bash
./scripts/logs.sh errors          # what is broken (last 24h)
./scripts/logs.sh runs            # every invocation + outcome
./scripts/logs.sh run <run-id>    # full trace of one invocation
```

Needs `SUPABASE_SERVICE_ROLE_KEY`, or `SUPABASE_ACCESS_TOKEN` to look it up (the anon
key cannot read `system_logs`). Read-only.
Retention is 30 days. Full guide: `docs/logging.md`.

Run status `incomplete` means the run was killed mid-flight (worker timeout /
OOM) — it never wrote a terminal line. That is a real signal, not missing data.

**When adding logging to a function**: always `await log.finish(...)`, return
`run_id` in the HTTP response, and use stable `event` keys. Note that editing
`_shared/logger.ts` makes every importing function stale — Supabase bundles
imports at deploy time, so they need redeploying for the change to land.

### QA & automated bug detection

```bash
./scripts/qa-scan.sh --quick      # git sync, CI guards, failing seo_tasks, crashes (24h)
./scripts/qa-scan.sh --db         # + rolled-back access/counter dry-runs on prod
```

- **PR guard**: `.github/workflows/qa-review.yml` runs `scripts/ci/qa_review.py` on
  every PR into `main` (NO_VERIFY_JWT kept, supabase-js `@2.116.0`, `filterByUser:
  false` on shared tables, no credential leaks, no hard-coded prompt overrides) and
  posts one sticky comment. A false positive is silenced per line with
  `qa-allow: <check> — reason`. Self-test: `bash scripts/ci/qa_review_test.sh`.
- **Runtime sentinel**: `health-watchdog` also reports visual-QA spikes, SEO-chat
  runaway loops and edge crashes (`runtime_sentinel.ts`). A bug that REPEATS is
  filed into `strategist_signals` as an `open` bug_report (`watchdog:<key>:<date>`,
  deduped) — approving it hands it to `fixer-agent.yml`. Handled refusals
  (`finish('error', { code })`) are never filed.

---

## Clerk User Lookup

- Function: `clerk-user-lookup` (edge function, `verify_jwt: false`)
- Use `email_address=` (not `email_address[]=`) in the Clerk API query — brackets format is broken
- `CLERK_SECRET_KEY` must be a valid secret key from the Clerk dashboard (`sk_live_` or `sk_test_`)

---

## Database — Key Decisions

- **user_roles**: Stores team member roles (`admin` / `employee`). Grants exist for `anon` role. RLS policy: allow all for anon + authenticated.
- **cost_settings**: Per-user. Always filter by `user_id`. One row per user.
- **All other tables**: Org-wide shared data. Do NOT filter by `user_id` on reads.
- **get_role_for_user(p_user_id)**: SECURITY DEFINER RPC — safe to call with anon key. Returns `admin` or `employee`.

---

## Known Issues & Decisions

- **`sb_secret_*` key format**: Breaks PostgREST role assignment → UPDATE/INSERT fail. Always use `eyJ...` JWT format.
- **verify_jwt resets on deploy**: Must re-PATCH after every function deploy. `config.toml` per-function doesn't persist on cloud deploys.
- **One webhook per bot**: Each bot token supports exactly one webhook URL.
- **Clerk email lookup**: Use `email_address=` not `email_address[]=` — bracket format returns wrong user.
- **Teammate sync**: `git fetch origin && git reset --hard origin/main` before starting work.

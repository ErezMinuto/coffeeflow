# Weizmann Institute orders

Automates the Weizmann ordering procedure: quote → purchase order (הזמנת רכש) → tax invoice → packing → tracking.
The quote and the tax invoice are **real MFlow documents**.

## Rules that must not change

- Every document is issued to the **existing MFlow customer "מכון וייצמן למדע"** (contact id `561367`, CO6682).
  No MFlow contact is ever created. The requester appears only in the sale notes.
- Sale notes keep the layout Minuto already uses: name / mobile / "מכון ויצמן, הרצל 234 רחובות" + building, floor, room / "הזמנת רכש N".
- Below ₪300 the order gets one line of the MFlow product **"משלוח"** (`972225`) at ₪30.
- Prices are MFlow's own product prices (cached in `weizmann_catalog`, refreshed from the staff page).
- Capsules: ₪18 a pack, **₪16 a pack once the order has 10+ capsule packs across all capsule types together** (`bulk_group` / `bulk_min_qty` / `bulk_price` on `weizmann_catalog`).
- The tax invoice is emailed by **MFlow's own "send to email" button** (to the email on the MFlow customer profile). MFlow's API cannot press it, so staff press it in MFlow and click "נשלחה" on the staff page. CoffeeFlow does not email invoices.
- A PO is attached to a quote automatically only when it has a PO number, exactly one open quote has the same total,
  and the requester's name is on the PO. Anything else waits for a person.
- The tax invoice is issued only by a staff click (two-step confirm). MFlow refuses a second tax invoice on the same sale.
- The tax invoice must equal the PO: `issue_invoice` refuses while the PO total differs from the order by ₪1 or more
  (rounding like 784.02 vs 784 passes; a PO whose total could not be read is not checked).

## Flow

| Step | Who | What happens |
|------|-----|--------------|
| 1 | Requester | Fills `/weizmann` (public). Only `@weizmann.ac.il` addresses. Gets a confirm link by email. |
| 2 | Automatic | The click creates the MFlow quotation (`POST /api/v3/sells/create`, `doc_type: quotation`) and emails its PDF link. |
| 3 | Requester / automatic / staff | The quote email carries a private link (`/weizmann?po=<token>`, one per order) where the requester uploads the PO; it attaches when the PO number is readable and the total equals the quote. POs can also arrive by the Gmail script or staff upload on `/weizmann-orders`, where the matcher also needs the requester's name. Anything unclear is queued for review. |
| 4 | Staff | "הפקת חשבונית מס" converts the quotation (`PUT /api/v3/sells/update/{id}` with `converting_doc: true, doc_type: tax_invoice`) and adds the PO number to the notes. Then staff open the invoice in MFlow, press "שליחה למייל", and click "נשלחה" on the staff page. |
| 5 | Staff | Packer enters their name + tracking number → order is `shipped`. |

## PO smaller than the quote

Weizmann sometimes approves fewer units than were quoted (2026-12-20: two Jura filters quoted, the PO paid for one).
On `/weizmann-orders` such a row shows the PO total in red and, instead of "הפקת חשבונית מס", a button
**"עדכון לפי הז״ר"**: staff set each quantity to what the PO shows (only lower, at least one line stays),
press "תצוגה מקדימה", then "לעדכן ב־MFlow".

- Prices stay as quoted: capsules keep ₪16 even below 10 packs (Erez, 2026-12-20).
- Shipping follows the normal rule: dropping below ₪300 adds the ₪30 line (Erez, 2026-12-20).
- The new total must equal the PO total (₪1 tolerance), or nothing is written.
- `adjust_to_po` reads the MFlow quotation and refuses unless its lines, quantities and prices are exactly the order's
  (so a quote edited by hand in MFlow is never overwritten). It then rewrites the quotation with
  `PUT /api/v3/sells/update/{id}` (no `converting_doc`: it stays a quotation), reads it back and checks total, lines and shipping.
  Only then is the order updated. A mismatch leaves the order as it was, emails the owner, and the invoice button keeps refusing.
- Every earlier version of the order is kept in `weizmann_orders.po_adjustments`; `adjusting_since` is a short lock against
  issuing the invoice at the same time.
- **Off switch:** `ops_profile` key `weizmann_po_adjust`. It starts `{"enabled": false}`: the button only previews.
  Switch on with `{"enabled": true}` for the first real order, with Erez watching.
- Migration `20261220140000_weizmann_po_adjust.sql`.

Statuses: `pending_confirm → creating_quote → quote_sent → po_received → invoicing → invoiced → shipped` (or `cancelled`, `failed`).

## Pieces

- Edge function: `supabase/functions/weizmann-orders/` (`index.ts` I/O, `logic.ts` pure rules + `logic_test.ts`).
  `verify_jwt=false`; gates in code, covered by `bash scripts/ci/gate-boot-tests.sh weizmann-orders`.
- Tables: `weizmann_catalog`, `weizmann_orders`, `weizmann_pos`; bucket `weizmann-po` (private).
  Migration `supabase/migrations/20261204120000_weizmann_orders.sql`.
- Pages: `/weizmann` (public form, `src/components/weizmann/WeizmannOrderForm.jsx`),
  `/weizmann-orders` (staff, `WeizmannOrders.jsx`).
- Logs: `./scripts/logs.sh runs` → function `weizmann-orders`.

## Edge-function secrets

| Name | Required | Notes |
|------|----------|-------|
| `MFLOW_PUBLIC_KEY`, `MFLOW_SECRET_KEY` | yes | already set for `stock-update` |
| `RESEND_API_KEY`, `ANTHROPIC_API_KEY` | yes | already set |
| `WEIZMANN_PO_INGEST_SECRET` | for the Gmail script | any long random string; the same value goes into the script's properties |
| `WEIZMANN_FORM_URL` | no | default `https://coffeeflow-thaf.vercel.app/weizmann`; the confirm link points here |
| `WEIZMANN_PO_EMAIL` | no | address requesters send POs to, and where the "PO arrived" email goes on every new PO (default `info@minuto.co.il`) |

## Gmail → PO intake (Google Apps Script)

Runs inside Minuto's Google Workspace, so no Google Cloud project or OAuth app is needed.

1. In Gmail, create a filter for Weizmann PO emails (e.g. from `@weizmann.ac.il` with a PDF attachment) that applies the label **`weizmann-po`**.
2. Open https://script.google.com → New project, paste the script below.
3. Project Settings → Script properties: `INGEST_URL` = `https://ytydgldyeygpzmlxvpvb.supabase.co/functions/v1/weizmann-orders`,
   `INGEST_SECRET` = the same value as `WEIZMANN_PO_INGEST_SECRET`.
4. Triggers → Add trigger → `ingestWeizmannPOs`, time-driven, every 10 minutes. Approve the Gmail permission prompt.

```javascript
function ingestWeizmannPOs() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('INGEST_URL');
  const secret = props.getProperty('INGEST_SECRET');
  const label = GmailApp.getUserLabelByName('weizmann-po');
  const done = GmailApp.getUserLabelByName('weizmann-po-done') || GmailApp.createLabel('weizmann-po-done');
  if (!label) return;
  for (const thread of label.getThreads(0, 20)) {
    let ok = true;
    for (const msg of thread.getMessages()) {
      for (const att of msg.getAttachments()) {
        if (att.getContentType() !== 'application/pdf') continue;
        const res = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          headers: { 'x-po-ingest-secret': secret },
          payload: JSON.stringify({
            action: 'po_ingest',
            filename: att.getName(),
            data: Utilities.base64Encode(att.getBytes()),
            email_from: msg.getFrom(),
            email_subject: msg.getSubject(),
          }),
          muteHttpExceptions: true,
        });
        if (res.getResponseCode() >= 300) { ok = false; console.error(res.getContentText()); }
      }
    }
    if (ok) { thread.removeLabel(label); thread.addLabel(done); }
  }
}
```

The same PDF sent twice is stored once (sha-256), so re-runs are harmless.

## Going live (in order)

1. Apply the migration to prod with Actions → Apply database migration (there is no dev project).
2. Merge → CI deploys `weizmann-orders`.
3. On `/weizmann-orders` click "רענון מחירים מ־MFlow" and check the prices against MFlow.
4. One real test order end to end, with Erez watching, before sharing `/weizmann` with the institute.
5. Set `WEIZMANN_PO_INGEST_SECRET` and install the Gmail script.

## Shop search (AI) on the order form

Below the fixed list, the form has a search box over every website product
(`woo_products` rows the daily sync saw in the last 3 days). Requesters write
what they need in their own words; Claude (`_shared/claude.ts` model, effort
low) picks matches from a compact catalog block that is prompt-cached, and a
plain keyword/barcode match runs next to it.

- **Add**: `resolve {woo_id}` maps the website product to its MFlow product
  (SKU via `/products/ids`, else MFlow search by SKU or exact name), reads its
  price/variations, and caches it in `weizmann_catalog` with `featured=false`.
  From there the order, quote and invoice work like any featured product.
  A cached row is reused for 3 days, then re-read on the next add.
- **Fixed list = coffee beans only** (Erez, 2026-12-15): Minuto 330g bags, Veneto 1kg and the tasting kit are `featured=true`. Capsules, Hario drippers, Jura filter/tablets and Eco Klear are `featured=false` (migration `20261215140000`), ordered through search; capsules keep their bulk price. With search switched off (`ops_profile.weizmann_ai_search`) those can't be ordered from the form.
- **Quick picks**: searched products already ordered show as one-tap buttons. A tap goes through `resolve` like a search result, so a price older than 3 days is re-read from MFlow first (`refresh_catalog` covers only the featured list). Hidden when search is off.
- **Rate limit**: 40 search/resolve calls per IP per 10 minutes, 800 per hour
  in total (`weizmann_search_hits`, hashed IP only).
- **Off switch**: `ops_profile` key `weizmann_ai_search` → `{"enabled": false}`
  hides the box and refuses both actions within a minute.
- `refresh_catalog` now refreshes the featured list only.
- A product with no MFlow match logs `resolve.no_mflow_match` in `system_logs`.

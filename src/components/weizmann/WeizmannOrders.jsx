import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useUser } from '@clerk/clerk-react';
import { toast } from 'sonner';
import { MessageCircle } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { PageHeader, Card, Tag, Kpi } from '../shared/ui';
import './weizmann.css';

// Staff page: Weizmann orders from MFlow quote to shipment.
// Reads the tables under RLS; every change goes through the weizmann-orders
// edge function, which talks to MFlow.

const STATUS = {
  pending_confirm: { label: 'ממתין לאישור במייל', tone: '' },
  creating_quote:  { label: 'מפיק הצעה', tone: '' },
  quote_sent:      { label: 'ממתין להז״ר', tone: 'brand' },
  po_received:     { label: 'הז״ר התקבלה', tone: 'warn' },
  invoicing:       { label: 'מפיק חשבונית', tone: 'warn' },
  invoiced:        { label: 'לאריזה', tone: 'warn' },
  shipped:         { label: 'נשלח', tone: 'ok' },
  cancelled:       { label: 'בוטל', tone: '' },
  failed:          { label: 'שגיאה', tone: 'danger' },
};
const shekel = (n) => `₪${Number(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })}`;
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('he-IL', { day: '2-digit', month: '2-digit' }) : '');

async function call(action, body = {}) {
  const { data, error } = await supabase.functions.invoke('weizmann-orders', { body: { action, ...body } });
  if (data?.ok) return data;
  let b = data;
  if (!b && error?.context?.json) { try { b = await error.context.json(); } catch { /* none */ } }
  throw new Error(b?.error || error?.message || 'שגיאה');
}

// Public order form link, sent to institute staff over WhatsApp.
// wa.me with no number opens the share sheet, so the sender picks the contact.
function shareFormOnWhatsApp() {
  const link = `${window.location.origin}/weizmann`;
  const text = `שלום, זה הקישור להזמנת קפה ממינוטו: ${link}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
}

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function ShipForm({ order, defaultName, onDone }) {
  const [packedBy, setPackedBy] = useState(defaultName || '');
  const [tracking, setTracking] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try { await call('mark_shipped', { order_id: order.id, packed_by: packedBy, tracking_number: tracking }); toast.success('סומן כנשלח'); onDone(); }
    catch (e) { toast.error(e.message); }
    setBusy(false);
  }
  return (
    <div className="wz-ship">
      <input aria-label="נארז ע״י" value={packedBy} onChange={(e) => setPackedBy(e.target.value)} placeholder="נארז ע״י" />
      <input aria-label="מספר מעקב" value={tracking} onChange={(e) => setTracking(e.target.value)} placeholder="מס׳ מעקב" dir="ltr" />
      <button className="btn btn-primary btn-small" disabled={busy || !tracking.trim() || !packedBy.trim()} onClick={save}>נארז ונשלח</button>
    </div>
  );
}

function InvoiceButton({ order, onDone }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    try {
      const r = await call('issue_invoice', { order_id: order.id });
      toast.success(`חשבונית מס${r.invoice_no ? ` ${r.invoice_no}` : ''} הופקה. עכשיו יש לשלוח אותה מ־MFlow`);
      onDone();
    } catch (e) { toast.error(e.message); onDone(); }
    setBusy(false); setArmed(false);
  }
  if (!armed) return <button className="btn btn-primary btn-small" onClick={() => setArmed(true)}>הפקת חשבונית מס</button>;
  return (
    <span className="wz-confirm-row">
      <span>להפיק ב־MFlow חשבונית על {shekel(order.total)} (הז״ר {order.po_number})?</span>
      <button className="btn btn-primary btn-small" disabled={busy} onClick={go}>{busy ? 'מפיק…' : 'כן, להפיק'}</button>
      <button className="btn btn-small" disabled={busy} onClick={() => setArmed(false)}>ביטול</button>
    </span>
  );
}

// MFlow's API cannot press its own "send to email" (it mails the customer-profile
// address), so a person presses it in MFlow and confirms here.
function InvoiceSent({ order, onDone }) {
  const [busy, setBusy] = useState(false);
  async function mark() {
    setBusy(true);
    try { await call('mark_invoice_sent', { order_id: order.id }); toast.success('סומן: החשבונית נשלחה מ־MFlow'); onDone(); }
    catch (e) { toast.error(e.message); }
    setBusy(false);
  }
  return (
    <span className="wz-send">
      <Tag tone="danger">לשלוח מ־MFlow</Tag>
      <span className="meta">חשבונית {order.invoice_doc_no || ''}: לפתוח ב־MFlow וללחוץ "שליחה למייל"</span>
      <button className="btn btn-small" disabled={busy} onClick={mark}>נשלחה</button>
    </span>
  );
}

function PoReview({ po, openOrders, onDone }) {
  const [orderId, setOrderId] = useState((po.extraction?.candidates || [])[0] || '');
  const [poNumber, setPoNumber] = useState(po.po_number || '');
  const [busy, setBusy] = useState(false);
  const open = async () => { try { const r = await call('po_file_url', { po_id: po.id }); window.open(r.url, '_blank', 'noopener'); } catch (e) { toast.error(e.message); } };
  async function assign() {
    setBusy(true);
    try { await call('assign_po', { po_id: po.id, order_id: orderId, po_number: poNumber }); toast.success('הז״ר שויכה להזמנה'); onDone(); }
    catch (e) { toast.error(e.message); }
    setBusy(false);
  }
  async function ignore() {
    setBusy(true);
    try { await call('ignore_po', { po_id: po.id }); onDone(); } catch (e) { toast.error(e.message); }
    setBusy(false);
  }
  return (
    <div className="wz-review">
      <div className="wz-review-head">
        <b>{po.email_subject || 'הז״ר שהועלתה'}</b>
        <span className="meta">{day(po.created_at)} · {po.source === 'email' ? `מהמייל${po.email_from ? ` (${po.email_from})` : ''}` : po.source === 'customer' ? 'הועלתה ע״י המזמין/ה דרך הקישור' : 'העלאה ידנית'}</span>
      </div>
      <dl className="wz-kv">
        <dt>מס׳ הז״ר</dt><dd dir="ltr">{po.po_number || '—'}</dd>
        <dt>סכום</dt><dd>{po.po_total != null ? shekel(po.po_total) : '—'}</dd>
        <dt>מזמין/ה</dt><dd>{po.requester_name || '—'}</dd>
      </dl>
      {po.match_notes && <p className="wz-warn">{po.match_notes}</p>}
      <div className="wz-review-actions">
        <select aria-label="שיוך להזמנה" value={orderId} onChange={(e) => setOrderId(e.target.value)}>
          <option value="">בחירת הצעה פתוחה…</option>
          {openOrders.map((o) => <option key={o.id} value={o.id}>{o.quote_doc_no || '—'} · {o.requester_name} · {shekel(o.total)}</option>)}
        </select>
        <input aria-label="מספר הז״ר" value={poNumber} onChange={(e) => setPoNumber(e.target.value)} placeholder="מס׳ הז״ר" dir="ltr" />
        <button className="btn btn-primary btn-small" disabled={busy || !orderId || !poNumber.trim()} onClick={assign}>שיוך</button>
        <button className="btn btn-small" onClick={open}>פתיחת הקובץ</button>
        <button className="btn btn-small" disabled={busy} onClick={ignore}>לא רלוונטי</button>
      </div>
    </div>
  );
}

export default function WeizmannOrders() {
  const { user } = useUser();
  const [orders, setOrders] = useState([]);
  const [pos, setPos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    const [o, p] = await Promise.all([
      supabase.from('weizmann_orders').select('*').order('created_at', { ascending: false }).limit(300),
      supabase.from('weizmann_pos').select('*').eq('status', 'needs_review').order('created_at', { ascending: false }),
    ]);
    if (o.error) toast.error(o.error.message); else setOrders(o.data);
    if (!p.error) setPos(p.data);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  async function upload(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    setUploading(true);
    for (const f of files) {
      try {
        if (f.type !== 'application/pdf') throw new Error(`${f.name}: רק קובצי PDF`);
        const r = await call('po_ingest', { filename: f.name, data: await toBase64(f) });
        if (r.duplicate) toast.info(`${f.name}: הקובץ כבר הועלה`);
        else if (r.po?.status === 'matched') toast.success(`${f.name}: שויכה אוטומטית להצעה`);
        else toast.warning(`${f.name}: צריך שיוך ידני`);
      } catch (err) { toast.error(err.message); }
    }
    setUploading(false);
    load();
  }

  async function refreshPrices() {
    const id = toast.loading('קורא מחירים מ־MFlow…');
    try { await call('refresh_catalog'); toast.success('המחירים עודכנו', { id }); }
    catch (e) { toast.error(e.message, { id }); }
  }

  async function cancel(o) {
    try { const r = await call('cancel', { order_id: o.id }); toast.success(r.mflow_quote_left_open ? 'בוטל. הצעת המחיר נשארה ב־MFlow' : 'בוטל'); load(); }
    catch (e) { toast.error(e.message); }
  }

  const count = (s) => orders.filter((o) => o.status === s).length;
  const openOrders = orders.filter((o) => o.status === 'quote_sent');
  const toSend = orders.filter((o) => ['invoiced', 'shipped'].includes(o.status) && o.invoice_doc_no && !o.invoice_sent_at).length;

  return (
    <div className="page wz-page">
      <PageHeader
        title="מעקב הזמנות · מכון ויצמן"
        subtitle="הצעת מחיר וחשבונית מס מופקות ב־MFlow ללקוח מכון וייצמן למדע"
        actions={<>
          <button className="btn" onClick={refreshPrices}>רענון מחירים מ־MFlow</button>
          <button className="btn" onClick={shareFormOnWhatsApp}><MessageCircle size={16} strokeWidth={1.7} aria-hidden="true" />שליחת קישור לטופס בוואטסאפ</button>
          <button className="btn btn-primary" disabled={uploading} onClick={() => fileRef.current?.click()}>{uploading ? 'קורא…' : 'העלאת הז״ר (PDF)'}</button>
          <input ref={fileRef} type="file" accept="application/pdf" multiple hidden onChange={upload} />
        </>}
      />

      <div className="kpis">
        <Kpi label="ממתינות להז״ר" value={count('quote_sent')} />
        <Kpi label="מוכנות לחשבונית" value={count('po_received')} />
        <Kpi label="חשבוניות לשליחה מ־MFlow" value={toSend} />
        <Kpi label="לאריזה" value={count('invoiced')} />
        <Kpi label="הז״ר לשיוך ידני" value={pos.length} />
      </div>

      {pos.length > 0 && (
        <Card title="הזמנות רכש לשיוך" meta={pos.length}>
          {pos.map((p) => <PoReview key={p.id} po={p} openOrders={openOrders} onDone={load} />)}
        </Card>
      )}

      <Card title="הזמנות" meta={orders.length} flush>
        <div className="table-container">
          <table className="wz-table">
            <thead><tr>
              <th>תאריך</th><th>מזמין/ה</th><th>בניין · קומה · חדר</th><th>הצעה</th><th>הז״ר</th><th>חשבונית</th>
              <th>סכום</th><th>נארז ע״י</th><th>מס׳ מעקב</th><th>סטטוס</th><th></th>
            </tr></thead>
            <tbody>
              {loading && <tr><td colSpan={11} className="wz-empty">טוען…</td></tr>}
              {!loading && orders.length === 0 && <tr><td colSpan={11} className="wz-empty">עדיין אין הזמנות. הן יופיעו כאן אחרי שמישהו/י במכון ימלא/תמלא את הטופס בכתובת ‎/weizmann.</td></tr>}
              {orders.map((o) => (
                <tr key={o.id}>
                  <td className="num">{day(o.created_at)}</td>
                  <td>{o.requester_name}<div className="meta" dir="ltr">{o.requester_phone}</div></td>
                  <td>{o.building} · {o.floor} · {o.room}</td>
                  <td className="num">{o.quote_doc_url ? <a href={o.quote_doc_url} target="_blank" rel="noreferrer">{o.quote_doc_no || 'PDF'}</a> : (o.quote_doc_no || '—')}</td>
                  <td className="num">{o.po_number || '—'}</td>
                  <td className="num">{o.invoice_doc_url ? <a href={o.invoice_doc_url} target="_blank" rel="noreferrer">{o.invoice_doc_no || 'PDF'}</a> : (o.invoice_doc_no || '—')}
                    {o.invoice_doc_no && (o.invoice_sent_at
                      ? <div className="meta">נשלחה {day(o.invoice_sent_at)}</div>
                      : ['invoiced', 'shipped'].includes(o.status) && <InvoiceSent order={o} onDone={load} />)}</td>
                  <td className="num">{shekel(o.total)}</td>
                  <td>{o.packed_by || '—'}</td>
                  <td className="num" dir="ltr">{o.tracking_number || '—'}</td>
                  <td><Tag tone={STATUS[o.status]?.tone}>{STATUS[o.status]?.label || o.status}</Tag>
                    {o.last_error && <div className="wz-error" title={o.last_error}>{o.last_error.slice(0, 120)}</div>}</td>
                  <td className="wz-act">
                    {o.status === 'po_received' && <InvoiceButton order={o} onDone={load} />}
                    {o.status === 'invoiced' && <ShipForm order={o} defaultName={user?.fullName || user?.firstName} onDone={load} />}
                    {['pending_confirm', 'quote_sent', 'po_received', 'failed'].includes(o.status) && (
                      <button className="btn btn-small" onClick={() => cancel(o)}>ביטול</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

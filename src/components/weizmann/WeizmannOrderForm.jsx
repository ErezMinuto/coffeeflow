import React, { useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase';
import './weizmann.css';

// Public order form for Weizmann Institute staff (no sign-in).
// Rendered by App.jsx for /weizmann before the Clerk gate. The edge function
// re-checks everything: prices come from the server, never from this page.

const SHIPPING_FEE = 30;
const FREE_SHIPPING_FROM = 300;
const shekel = (n) => `₪${Number(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })}`;
// "330 גר - לא לטחון, …" / "1320 - לאספרסו" → the grind alone
const grindLabel = (name) => String(name || '').replace(/^\s*\d+\s*(גר(ם)?)?\s*-\s*/, '');

const FIELD_ERRORS = {
  name: 'יש למלא שם מלא',
  phone: 'יש למלא מספר נייד תקין (05X)',
  email: 'יש להזין כתובת מייל של מכון ויצמן (‎@weizmann.ac.il)',
  building: 'יש למלא בניין',
  floor: 'יש למלא קומה',
  room: 'יש למלא חדר',
  items: 'יש לבחור לפחות מוצר אחד',
};

const ADD_ERRORS = {
  rate_limited: 'יותר מדי חיפושים ברצף. אפשר לנסות שוב בעוד כמה דקות.',
  not_sellable: 'המוצר הזה לא זמין כרגע.',
  not_found: 'המוצר הזה לא זמין כרגע באתר.',
  no_mflow_match: 'לא הצלחנו להוסיף את המוצר הזה כרגע. צוות מינוטו קיבל הודעה.',
};

async function invoke(action, body = {}) {
  const { data, error } = await supabase.functions.invoke('weizmann-orders', { body: { action, ...body } });
  if (data) return data;
  if (error?.context?.json) { try { return await error.context.json(); } catch { /* none */ } }
  return { ok: false, error: 'failed' };
}

function Confirm({ token }) {
  const [state, setState] = useState({ phase: 'working' });
  useEffect(() => {
    let alive = true;
    supabase.functions.invoke('weizmann-orders', { body: { action: 'confirm', token } })
      .then(({ data, error }) => {
        if (!alive) return;
        if (data?.ok) setState({ phase: 'done', quote: data.quote_no, already: data.already });
        else setState({ phase: 'error', code: data?.error || error?.context?.status || 'error' });
      });
    return () => { alive = false; };
  }, [token]);

  return (
    <div className="wz-public">
      <div className="wz-panel">
        <h1>הזמנת קפה · מינוטו</h1>
        {state.phase === 'working' && <p>מפיקים את הצעת המחיר…</p>}
        {state.phase === 'done' && (
          <>
            <p className="wz-ok">{state.already ? 'הבקשה כבר אושרה.' : 'הבקשה אושרה.'}</p>
            <p>הצעת המחיר{state.quote ? ` מספר ${state.quote}` : ''} נשלחה למייל. לאחר הפקת הזמנת רכש, יש להעביר אותה אלינו לפי ההנחיות במייל.</p>
          </>
        )}
        {state.phase === 'error' && (
          <p className="wz-err">
            {state.code === 'expired' ? 'תוקף הקישור פג. אפשר לשלוח בקשה חדשה מהטופס.'
              : state.code === 'bad_token' ? 'הקישור לא תקין. אפשר לשלוח בקשה חדשה מהטופס.'
              : 'לא הצלחנו להפיק את הצעת המחיר כרגע. קיבלנו התראה ונחזור אליך בהקדם.'}
          </p>
        )}
        <p><a href="/weizmann">לטופס ההזמנה</a></p>
      </div>
    </div>
  );
}

// The quote email's private link (?po=…): the requester uploads their PO here.
function PoUpload({ token }) {
  const [file, setFile] = useState(null);
  const [state, setState] = useState({ phase: 'idle' });
  async function send(e) {
    e.preventDefault();
    if (!file) return;
    if (file.type !== 'application/pdf') { setState({ phase: 'error', code: 'not_pdf' }); return; }
    if (file.size > 10 * 1024 * 1024) { setState({ phase: 'error', code: 'bad_file' }); return; }
    setState({ phase: 'sending' });
    const data = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    }).catch(() => null);
    if (!data) { setState({ phase: 'error', code: 'bad_file' }); return; }
    const { data: res, error } = await supabase.functions.invoke('weizmann-orders', { body: { action: 'po_upload', token, filename: file.name, data } });
    let body = res;
    if (!body && error?.context?.json) { try { body = await error.context.json(); } catch { /* none */ } }
    if (body?.ok) setState({ phase: 'done', matched: body.matched, already: body.already });
    else setState({ phase: 'error', code: body?.error || 'error' });
  }
  const msg = {
    not_pdf: 'יש להעלות קובץ PDF.',
    bad_file: 'הקובץ גדול מדי או פגום. אפשר לנסות קובץ PDF עד 10MB.',
    bad_token: 'הקישור לא תקין. אפשר לשלוח את הזמנת הרכש ל־info@minuto.co.il.',
    closed: 'ההזמנה הזו כבר לא ממתינה להזמנת רכש. לשאלות: info@minuto.co.il.',
    rate_limited: 'הועלו כבר כמה קבצים להזמנה הזו. נבדוק אותם ונחזור אליך.',
    duplicate_other: 'הקובץ הזה כבר הועלה עבור הזמנה אחרת.',
    error: 'ההעלאה לא הצליחה. אפשר לנסות שוב או לשלוח את הקובץ ל־info@minuto.co.il.',
  };
  return (
    <div className="wz-public">
      <form className="wz-panel" onSubmit={send}>
        <h1>העלאת הזמנת רכש · מינוטו</h1>
        {state.phase === 'done' ? (
          state.already ? <p className="wz-ok">הזמנת הרכש כבר התקבלה. תודה!</p>
          : state.matched ? <p className="wz-ok">הזמנת הרכש התקבלה ושויכה להצעת המחיר. נעדכן כשההזמנה תצא למשלוח.</p>
          : <p>קיבלנו את הקובץ. נבדוק אותו מול הצעת המחיר ונחזור אליך אם צריך משהו נוסף.</p>
        ) : (
          <>
            <p className="wz-sub">יש לבחור את קובץ הזמנת הרכש (PDF) שהופק עבור הצעת המחיר.</p>
            <label htmlFor="wz-po-file">קובץ הזמנת הרכש</label>
            <input id="wz-po-file" type="file" accept="application/pdf" onChange={(e) => { setFile(e.target.files?.[0] || null); setState({ phase: 'idle' }); }} />
            {state.phase === 'error' && <p className="wz-err">{msg[state.code] || msg.error}</p>}
            <button className="wz-submit" type="submit" disabled={!file || state.phase === 'sending'}>{state.phase === 'sending' ? 'מעלים…' : 'העלאה'}</button>
          </>
        )}
      </form>
    </div>
  );
}

export default function WeizmannOrderForm() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const token = params.get('confirm');
  const poToken = params.get('po');
  const [products, setProducts] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [form, setForm] = useState({ name: '', phone: '', email: '', building: '', floor: '', room: '', website: '' });
  const [lines, setLines] = useState({});   // product_id → { variation_id, qty }
  const [errors, setErrors] = useState([]);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [serverError, setServerError] = useState('');
  // What MFlow has in stock, learned when a send was turned away: "product:variation" → units.
  const [stockLimits, setStockLimits] = useState({});
  // Shop search: products added beyond the fixed list, quick picks, results.
  const [added, setAdded] = useState([]);
  const [extras, setExtras] = useState([]);
  const [searchOn, setSearchOn] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [adding, setAdding] = useState(null);
  const [addedWoo, setAddedWoo] = useState([]);
  const searchSeq = useRef(0);

  useEffect(() => {
    if (token || poToken) return;
    supabase.functions.invoke('weizmann-orders', { body: { action: 'catalog' } }).then(({ data }) => {
      if (data?.ok) {
        setProducts(data.products);
        setExtras(data.extras || []);
        setSearchOn(!!data.search_enabled);
        setLines(Object.fromEntries(data.products.map((p) => [p.product_id, { variation_id: p.variations[0]?.variation_id ?? null, qty: 0 }])));
      } else setLoadError(true);
    });
  }, [token, poToken]);

  // Search as they type, after a short pause. Only the latest answer is shown.
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setResults(null); setSearching(false); return undefined; }
    const seq = ++searchSeq.current;
    setSearching(true);
    const t = setTimeout(async () => {
      const r = await invoke('search', { q: term });
      if (seq !== searchSeq.current) return;
      setSearching(false);
      if (r.ok) { setResults(r.results); setSearchError(''); }
      else { setResults(null); setSearchError(r.error === 'rate_limited' ? ADD_ERRORS.rate_limited : 'החיפוש לא הצליח. אפשר לנסות שוב.'); }
    }, 900);
    return () => clearTimeout(t);
  }, [q]);

  const allProducts = useMemo(() => [...(products || []), ...added], [products, added]);
  // Units per bulk group (capsules: all types together), for the bulk price.
  const groupQty = useMemo(() => {
    const m = {};
    allProducts.forEach((p) => { if (p.bulk_group) m[p.bulk_group] = (m[p.bulk_group] || 0) + (lines[p.product_id]?.qty || 0); });
    return m;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products, added, lines]);
  const unitPrice = (p, v) => (p.bulk_group && p.bulk_price > 0 && p.bulk_min_qty && (groupQty[p.bulk_group] || 0) >= p.bulk_min_qty && p.bulk_price < v.price_inc_tax
    ? p.bulk_price : v.price_inc_tax);
  const chosen = useMemo(() => allProducts.flatMap((p) => {
    const l = lines[p.product_id];
    if (!l || !(l.qty > 0)) return [];
    const v = p.variations.find((x) => x.variation_id === l.variation_id) || p.variations[0];
    return [{ product_id: p.product_id, variation_id: v.variation_id, qty: l.qty, price: unitPrice(p, v) }];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [allProducts, lines, groupQty]);
  const subtotal = chosen.reduce((s, i) => s + i.qty * i.price, 0);
  const shipping = subtotal > 0 && subtotal < FREE_SHIPPING_FROM ? SHIPPING_FEE : 0;

  if (token) return <Confirm token={token} />;
  if (poToken) return <PoUpload token={poToken} />;

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setLine = (id, patch) => setLines((ls) => ({ ...ls, [id]: { ...ls[id], ...patch } }));
  // From the latest state, so fast repeated clicks are all counted.
  const stockKey = (id, vid) => `${id}:${vid ?? ''}`;
  const bump = (id, delta) => setLines((ls) => {
    const limit = stockLimits[stockKey(id, ls[id]?.variation_id)];
    const max = limit != null ? Math.min(100, limit) : 100;
    return { ...ls, [id]: { ...ls[id], qty: Math.min(max, Math.max(0, (ls[id]?.qty || 0) + delta)) } };
  });

  // Put a product in the order (quantity at least 1), from a quick pick or a search result.
  function addProduct(p) {
    // Checked inside the updater, so a double tap can't add the same product twice.
    const isFixed = (products || []).some((x) => x.product_id === p.product_id);
    if (!isFixed) setAdded((a) => (a.some((x) => x.product_id === p.product_id) ? a : [...a, p]));
    setLines((ls) => ({
      ...ls,
      [p.product_id]: { variation_id: ls[p.product_id]?.variation_id ?? p.variations[0]?.variation_id ?? null, qty: Math.max(1, ls[p.product_id]?.qty || 0) },
    }));
    setErrors((e) => e.filter((k) => k !== 'items'));
  }
  async function addFromSearch(r) {
    setAdding(r.woo_id);
    setSearchError('');
    const res = await invoke('resolve', { woo_id: r.woo_id });
    setAdding(null);
    if (res.ok) { addProduct(res.product); setAddedWoo((w) => [...w, r.woo_id]); }
    else setSearchError(ADD_ERRORS[res.error] || 'ההוספה לא הצליחה. אפשר לנסות שוב.');
  }

  async function submit(e) {
    e.preventDefault();
    setServerError('');
    const local = [];
    if (form.name.trim().length < 2) local.push('name');
    const digits = form.phone.replace(/[^\d+]/g, '');
    const mobile = digits.startsWith('+972') ? '0' + digits.slice(4) : digits.startsWith('972') ? '0' + digits.slice(3) : digits;
    if (!/^05\d{8}$/.test(mobile)) local.push('phone');
    if (!/@([a-z0-9-]+\.)*weizmann\.ac\.il$/i.test(form.email.trim())) local.push('email');
    ['building', 'floor', 'room'].forEach((k) => { if (!form[k].trim()) local.push(k); });
    if (!chosen.length) local.push('items');
    setErrors(local);
    if (local.length) return;

    setSending(true);
    const { data, error } = await supabase.functions.invoke('weizmann-orders', {
      body: { action: 'request', ...form, items: chosen.map(({ product_id, variation_id, qty }) => ({ product_id, variation_id, qty })) },
    });
    setSending(false);
    if (data?.ok) { setSent(true); return; }
    let body = data;
    if (!body && error?.context?.json) { try { body = await error.context.json(); } catch { /* keep null */ } }
    if (body?.fields) setErrors(body.fields);
    else if (body?.error === 'stock' && Array.isArray(body.stock)) {
      // Lower each short line to what is in stock, and say so next to it.
      const limits = Object.fromEntries(body.stock.map((s) => [stockKey(s.product_id, s.variation_id), s.available]));
      setStockLimits((m) => ({ ...m, ...limits }));
      setLines((ls) => {
        const next = { ...ls };
        body.stock.forEach((s) => {
          const l = next[s.product_id];
          if (l && (l.variation_id ?? null) === (s.variation_id ?? null)) next[s.product_id] = { ...l, qty: Math.min(l.qty, s.available) };
        });
        return next;
      });
      setServerError('חלק מהמוצרים לא במלאי בכמות שביקשת. עדכנו את הכמויות לפי המלאי. אפשר לשלוח שוב.');
    }
    else if (body?.error === 'rate_limited') setServerError('נשלחו יותר מדי בקשות מהכתובת הזו היום. אפשר לנסות שוב מחר או לפנות אלינו.');
    else setServerError('השליחה לא הצליחה. אפשר לנסות שוב בעוד רגע.');
  }

  if (sent) {
    return (
      <div className="wz-public"><div className="wz-panel">
        <h1>כמעט סיימנו</h1>
        <p>שלחנו מייל לכתובת <b dir="ltr">{form.email.trim()}</b> עם קישור לאישור הבקשה.</p>
        <p>אחרי האישור, הצעת המחיר תגיע למייל תוך דקה.</p>
      </div></div>
    );
  }

  const err = (k) => errors.includes(k) && <div className="wz-field-err">{FIELD_ERRORS[k]}</div>;
  const productRow = (p, selectLabel) => {
    const l = lines[p.product_id] || { qty: 0 };
    const v = p.variations.find((x) => x.variation_id === l.variation_id) || p.variations[0];
    const limit = stockLimits[stockKey(p.product_id, v.variation_id)];
    return (
      <div key={p.product_id} className={`wz-prod${l.qty > 0 ? ' on' : ''}`}>
        <div className="wz-prod-name">
          <b>{p.name}</b>
          {unitPrice(p, v) < v.price_inc_tax
            ? <span><s>{shekel(v.price_inc_tax)}</s> {shekel(unitPrice(p, v))}</span>
            : <span>{shekel(v.price_inc_tax)}</span>}
          {p.bulk_price > 0 && p.bulk_min_qty && <span className="wz-bulk">{shekel(p.bulk_price)} לחבילה מ־{p.bulk_min_qty} חבילות קפסולות (כל הסוגים יחד)</span>}
        </div>
        {p.variations.length > 1 && (
          <select aria-label={`${selectLabel}${p.name}`} value={l.variation_id ?? ''} onChange={(e) => setLine(p.product_id, { variation_id: Number(e.target.value) })}>
            {p.variations.map((x) => <option key={x.variation_id} value={x.variation_id}>{grindLabel(x.name)}</option>)}
          </select>
        )}
        <div className="wz-qty">
          <button type="button" aria-label="פחות" onClick={() => bump(p.product_id, -1)}>−</button>
          <span aria-live="polite">{l.qty || 0}</span>
          <button type="button" aria-label="עוד" disabled={limit != null && (l.qty || 0) >= limit} onClick={() => bump(p.product_id, 1)}>+</button>
        </div>
        {limit != null && <div className="wz-stock-note">{limit === 0 ? 'אזל מהמלאי' : `נשארו ${limit} במלאי`}</div>}
      </div>
    );
  };
  const picks = extras.filter((p) => !added.some((a) => a.product_id === p.product_id));


  return (
    <div className="wz-public">
      <form className="wz-panel" onSubmit={submit} noValidate>
        <h1>הזמנת קפה · מינוטו</h1>
        <p className="wz-sub">טופס הזמנה לעובדי מכון ויצמן. הצעת המחיר תישלח למייל, ולאחר קבלת הזמנת רכש נשלח את ההזמנה לחדר.</p>

        <fieldset>
          <legend>פרטי המזמין/ה</legend>
          <label htmlFor="wz-name">שם מלא</label>
          <input id="wz-name" value={form.name} onChange={set('name')} autoComplete="name" />
          {err('name')}
          <div className="wz-row2">
            <div>
              <label htmlFor="wz-phone">טלפון נייד</label>
              <input id="wz-phone" value={form.phone} onChange={set('phone')} inputMode="tel" dir="ltr" autoComplete="tel" />
              {err('phone')}
            </div>
            <div>
              <label htmlFor="wz-email">מייל במכון</label>
              <input id="wz-email" value={form.email} onChange={set('email')} type="email" dir="ltr" autoComplete="email" placeholder="name@weizmann.ac.il" />
              {err('email')}
            </div>
          </div>
          <div className="wz-row3">
            <div><label htmlFor="wz-building">בניין</label><input id="wz-building" value={form.building} onChange={set('building')} />{err('building')}</div>
            <div><label htmlFor="wz-floor">קומה</label><input id="wz-floor" value={form.floor} onChange={set('floor')} />{err('floor')}</div>
            <div><label htmlFor="wz-room">חדר</label><input id="wz-room" value={form.room} onChange={set('room')} />{err('room')}</div>
          </div>
          <input className="wz-hp" tabIndex={-1} autoComplete="off" aria-hidden="true" value={form.website} onChange={set('website')} />
        </fieldset>

        <fieldset>
          <legend>מוצרים</legend>
          {!products && !loadError && <p className="wz-sub">טוען מוצרים…</p>}
          {loadError && <p className="wz-err">לא הצלחנו לטעון את רשימת המוצרים. אפשר לרענן את הדף.</p>}
          {products && products.map((p) => productRow(p, 'סוג טחינה ל'))}
          {err('items')}
        </fieldset>

        {products && (searchOn || added.length > 0) && (
          <fieldset>
            <legend>מוצרים נוספים מהחנות</legend>
            {added.map((p) => productRow(p, 'אפשרות ל'))}
            {searchOn && (
              <>
                {picks.length > 0 && (
                  <div className="wz-picks">
                    <span className="wz-picks-label">הוזמנו בעבר:</span>
                    {/* Through resolve, like a search result, so the price is re-read from MFlow when it is old. */}
                    {picks.map((p) => (
                      <button key={p.product_id} type="button" className="wz-pick" disabled={adding === p.woo_id}
                        onClick={() => addFromSearch(p)}>{adding === p.woo_id ? 'מוסיף…' : `+ ${p.name}`}</button>
                    ))}
                  </div>
                )}
                <label htmlFor="wz-search">מה עוד צריך? אפשר לכתוב במילים שלך</label>
                <input id="wz-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" enterKeyHint="search"
                  onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                  placeholder="למשל: נוזל לניקוי אבנית לג׳ורה, פילטרים לניבונה, כוסות נייר" />
                {searching && <p className="wz-sub" aria-live="polite">מחפשים…</p>}
                {searchError && <p className="wz-err">{searchError}</p>}
                {!searching && results && results.length === 0 && <p className="wz-sub">לא מצאנו התאמה. אפשר לנסות לנסח אחרת או לכתוב את שם המותג.</p>}
                {!searching && results && results.length > 0 && (
                  <ul className="wz-results" aria-label="תוצאות חיפוש">
                    {results.map((r) => (
                      <li key={r.woo_id} className="wz-result">
                        {r.image_url ? <img src={r.image_url} alt="" loading="lazy" /> : <span className="wz-result-img" aria-hidden="true" />}
                        <div className="wz-result-name"><b>{r.name}</b>{r.price != null && <span>{shekel(r.price)}</span>}</div>
                        {addedWoo.includes(r.woo_id)
                          ? <span className="wz-added">בהזמנה</span>
                          : <button type="button" className="wz-add" disabled={adding === r.woo_id}
                              onClick={() => addFromSearch(r)}>{adding === r.woo_id ? 'מוסיף…' : 'הוספה'}</button>}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </fieldset>
        )}

        <div className="wz-total">
          <div><span>סכום ביניים</span><span>{shekel(subtotal)}</span></div>
          <div><span>משלוח{shipping ? ' (הזמנה מתחת ל־₪300)' : ''}</span><span>{shipping ? shekel(shipping) : 'חינם'}</span></div>
          <div className="grand"><span>סה״כ כולל מע״מ</span><span>{shekel(subtotal + shipping)}</span></div>
          {shipping > 0 && <div className="wz-hint">עוד {shekel(FREE_SHIPPING_FROM - subtotal)} והמשלוח חינם</div>}
        </div>

        {serverError && <p className="wz-err">{serverError}</p>}
        <button className="wz-submit" type="submit" disabled={sending}>{sending ? 'שולחים…' : 'שליחת בקשה להצעת מחיר'}</button>
      </form>
    </div>
  );
}

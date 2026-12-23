import React, { useState, useMemo, useRef } from 'react';
import { useApp } from '../../lib/context';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { blendedWeightLoss } from '../../lib/utils';
import { notifyTeamIfWaiting } from '../../lib/telegram';
import {
  Flame, Sprout, List, ClipboardCheck, Search, Pencil, Trash2, ArrowLeft, ArrowRight,
  FileChartLine, X, Plus, Minus, CircleCheck, LoaderCircle, Lightbulb,
} from 'lucide-react';
import RoastingList from './RoastingList';
import { PageHeader, Kpi } from '../shared/ui';
import { reservedBagsByProduct, storeStock } from '../../lib/reservedStock';
import { buildReview, totalTimeOf, mmss } from './roastReview';

const ROAST_LEVEL_LABELS = { none: '', light: 'לייט', medium: 'מדיום' };

// Line icons from lucide-react; stroke weight comes from the shared svg.lucide rule.
const Icon = ({ d: Glyph, size = 16, className }) => <Glyph size={size} className={className} aria-hidden="true" />;
const RI = {
  fire: Flame, leaf: Sprout, list: List, check: ClipboardCheck, search: Search, edit: Pencil,
  trash: Trash2, arrow: ArrowLeft, back: ArrowRight, chart: FileChartLine, x: X,
  plus: Plus, minus: Minus, ok: CircleCheck, loading: LoaderCircle, review: Lightbulb,
};

export default function Roasting() {
  const {
    data, originsDb, roastsDb, roastProfilesDb, roastProfileIngredientsDb, roastComponentsDb,
    artisanProfilesDb, getOriginById, calculateRoastedWeight, showToast, dataLoading
  } = useApp();

  // Form mode: 'origin' (simple) | 'profile' (blend / multi-level)
  const [formMode,         setFormMode]         = useState('origin');
  const [selectedOrigin,   setSelectedOrigin]   = useState('');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [greenWeight,      setGreenWeight]       = useState('15');
  const [selectedOperator, setSelectedOperator]  = useState('');
  const [colorReading,     setColorReading]      = useState('');
  const [editingRoast,     setEditingRoast]      = useState(null);
  const [view,             setView]              = useState('log'); // 'log' | 'list'

  // Filters
  const [searchTerm,    setSearchTerm]    = useState('');
  const [dateFilter,    setDateFilter]    = useState('all');
  const [startDate,     setStartDate]     = useState('');
  const [endDate,       setEndDate]       = useState('');
  const [displayLimit,  setDisplayLimit]  = useState(20);
  const [selectedRoasts, setSelectedRoasts] = useState([]);
  const [isSaving,      setIsSaving]      = useState(false);
  const savingRef = useRef(false); // synchronous in-flight lock — blocks double-submit before React re-renders

  // Artisan — profiles imported from the roastery, waiting to be attached
  const [uploadingFor, setUploadingFor] = useState(null); // roast id with an upload in flight
  const [reviewingId, setReviewingId] = useState(null); // roast whose review is open
  const [targetDraft, setTargetDraft] = useState(null); // target color being typed (null = untouched)
  const [savingTarget, setSavingTarget] = useState(false);
  const fileInputRef  = useRef(null);
  const uploadTarget  = useRef(null);                     // roast the picked file belongs to

  const navigate = useNavigate();

  const startChecklist = () => {
    const profileName = formMode === 'profile'
      ? data.roastProfiles.find(p => p.id === parseInt(selectedProfileId))?.name || ''
      : '';
    const originName = formMode === 'origin'
      ? data.origins.find(o => o.id === parseInt(selectedOrigin))?.name || ''
      : '';
    navigate('/checklist', {
      state: {
        prefillVars: {
          weight:   greenWeight,
          profile:  profileName || originName,
          origin:   originName,
          operator: selectedOperator,
        }
      }
    });
  };

  // ── ARTISAN ───────────────────────────────────────────────────────────────────
  // The roaster records the roast as usual, then uploads Artisan's own roast
  // file onto that record. The link is explicit, so nothing is ever inferred.
  //
  // .alog is what Artisan saves by default and is a Python literal, not JSON —
  // the file is sent as raw text and read server-side.

  const temp = (v) => (v != null ? `${Number(v).toFixed(1)}°` : '—');

  // Keyed lookup — this is read once per row of the log, so a linear find
  // would be O(roasts x profiles).
  const artisanByRoast = useMemo(() => {
    const m = new Map();
    for (const p of data.artisanProfiles || []) m.set(p.roast_id, p);
    return m;
  }, [data.artisanProfiles]);

  const artisanFor = (roastId) => artisanByRoast.get(roastId) || null;

  /**
   * Development time — first crack to drop — and it as a share of the roast.
   *
   * Derived, not stored: Artisan gives FCs_time and DROP_time in `computed`,
   * and deriving means every roast already uploaded gets this with no backfill.
   * Artisan itself only computes `dtr` for its filename template, not into the
   * profile, so the ratio is calculated here the same way it does.
   */
  const devOf = (roastId) => {
    const c = artisanByRoast.get(roastId)?.computed;
    const fcs = Number(c?.FCs_time), drop = Number(c?.DROP_time);
    if (!Number.isFinite(fcs) || !Number.isFinite(drop) || fcs <= 0 || drop <= fcs) return null;
    const sec = drop - fcs;
    return { sec, dtr: (100 * sec) / drop };
  };

  const devLabel = (roastId) => {
    const d = devOf(roastId);
    if (!d) return '—';
    const m = Math.floor(d.sec / 60), ss = Math.round(d.sec % 60);
    return `${m}:${String(ss).padStart(2, '0')} · ${d.dtr.toFixed(0)}%`;
  };

  /** Total roast time, CHARGE to DROP, as m:ss (from the Artisan file). */
  const totalLabel = (roastId) => {
    const sec = totalTimeOf(artisanByRoast.get(roastId));
    return sec == null ? '—' : mmss(sec);
  };

  const pickArtisanFile = (roast) => {
    uploadTarget.current = roast.id;
    fileInputRef.current?.click();
  };

  const uploadArtisanFile = async (e) => {
    const file    = e.target.files?.[0];
    const roastId = uploadTarget.current;
    e.target.value = '';                    // let the same file be picked again
    uploadTarget.current = null;
    if (!file || !roastId) return;

    setUploadingFor(roastId);
    try {
      const { data: res, error } = await supabase.functions.invoke('artisan-import', {
        body: { roast_id: roastId, filename: file.name, content: await file.text() },
      });

      if (error) {
        // functions.invoke surfaces a non-2xx as an error with the Response on
        // .context — the readable reason is in the body, not error.message.
        let msg = error.message;
        try { const b = await error.context?.json?.(); if (b?.error) msg = b.error; } catch { /* keep msg */ }
        showToast(`${msg}`, 'error');
        return;
      }

      await roastsDb.refresh();
      await artisanProfilesDb.refresh();
      showToast(`נטען מ-Artisan: הטענה ${temp(res?.charge_et)} · סיום ${temp(res?.drop_bt)}`);
    } catch (err) {
      console.error('Artisan upload failed:', err);
      showToast('טעינת קובץ Artisan נכשלה', 'error');
    } finally {
      setUploadingFor(null);
    }
  };

  // ── HELPERS ───────────────────────────────────────────────────────────────────

  const getProfileById = (id) => data.roastProfiles.find(p => p.id === parseInt(id));

  const getProfileIngredients = (profileId) =>
    data.roastProfileIngredients.filter(i => i.profile_id === parseInt(profileId));

  const previewIngredients = (profileId, totalGreenKg) => {
    const ings = getProfileIngredients(profileId);
    return ings.map(ing => {
      const origin    = getOriginById(ing.origin_id);
      const greenUsed = totalGreenKg * ing.percentage / 100;
      return { origin, percentage: ing.percentage, greenUsed };
    });
  };

  const calcProfileRoastedWeight = (profileId, totalGreenKg) => {
    const ings       = getProfileIngredients(profileId);
    const weightLoss = blendedWeightLoss(ings, data.origins);
    return parseFloat((totalGreenKg * (1 - weightLoss / 100)).toFixed(2));
  };

  const makeBatchNum = () => {
    const today = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const todayRoasts = data.roasts.filter(r => r.date && r.date.startsWith(new Date().toISOString().split('T')[0]));
    return `BATCH-${today}-${String(todayRoasts.length + 1).padStart(3, '0')}`;
  };

  // ── RECORD — SIMPLE ORIGIN ────────────────────────────────────────────────────

  const recordOriginRoast = async () => {
    if (savingRef.current) return; // ignore repeat taps while an insert is in flight
    if (!selectedOrigin || !greenWeight || !selectedOperator) {
      showToast('נא למלא את כל השדות', 'warning'); return;
    }
    const origin = getOriginById(parseInt(selectedOrigin));
    if (!origin) { showToast('זן לא נמצא', 'warning'); return; }

    const weight = parseFloat(greenWeight);
    if (weight <= 0 || weight > 20) { showToast('משקל לא תקין (1-20 ק"ג)', 'warning'); return; }
    if (origin.stock < weight) {
      showToast(`אין מספיק מלאי! נדרש: ${weight} ק"ג, קיים: ${origin.stock} ק"ג`, 'warning'); return;
    }

    const roastedWeight = parseFloat(calculateRoastedWeight(weight, origin.weight_loss));
    const batchNum = makeBatchNum();

    savingRef.current = true; setIsSaving(true);
    try {
      await roastsDb.insert({
        origin_id: origin.id, roast_profile_id: null,
        green_weight: weight, roasted_weight: roastedWeight,
        operator: selectedOperator, date: new Date().toISOString(), batch_number: batchNum,
        color_reading: colorReading ? parseFloat(colorReading) : null,
      });
      await originsDb.update(origin.id, {
        stock: origin.stock - weight,
        roasted_stock: (origin.roasted_stock || 0) + roastedWeight
      });
      await roastsDb.refresh();
      await originsDb.refresh();
      setGreenWeight('15'); setSelectedOrigin(''); setSelectedOperator('');
      showToast(`קלייה נרשמה! ${batchNum} | ${weight} ק"ג → ${roastedWeight} ק"ג קלוי`);
      await notifyTeamIfWaiting({ waitingCustomers: data.waitingCustomers, roastLabel: `${origin.name} (${roastedWeight} ק"ג)`, showToast });
    } catch (err) {
      console.error('Error recording roast:', err);
      showToast(`שגיאה ברישום קלייה: ${err?.message || err}`, 'error');
    } finally {
      savingRef.current = false; setIsSaving(false);
    }
  };

  // ── RECORD — PROFILE ──────────────────────────────────────────────────────────

  const recordProfileRoast = async () => {
    if (savingRef.current) return; // ignore repeat taps while an insert is in flight
    if (!selectedProfileId || !greenWeight || !selectedOperator) {
      showToast('נא למלא את כל השדות', 'warning'); return;
    }
    const profile = getProfileById(selectedProfileId);
    if (!profile) { showToast('פרופיל לא נמצא', 'warning'); return; }

    const weight = parseFloat(greenWeight);
    if (weight <= 0 || weight > 20) { showToast('משקל לא תקין (1-20 ק"ג)', 'warning'); return; }

    const ings = getProfileIngredients(selectedProfileId);
    if (ings.length === 0) { showToast('לפרופיל זה אין רכיבים מוגדרים', 'warning'); return; }

    for (const ing of ings) {
      const origin    = getOriginById(ing.origin_id);
      const greenUsed = weight * ing.percentage / 100;
      if (!origin) { showToast(`זן לא נמצא (ID ${ing.origin_id})`, 'warning'); return; }
      if (origin.stock < greenUsed) {
        showToast(`אין מספיק מלאי ירוק ל${origin.name}! נדרש: ${greenUsed.toFixed(2)} ק"ג, קיים: ${origin.stock} ק"ג`, 'warning'); return;
      }
    }

    const roastedWeight = calcProfileRoastedWeight(selectedProfileId, weight);
    const batchNum = makeBatchNum();

    savingRef.current = true; setIsSaving(true);
    try {
      const { data: roastRow, error: roastErr } = await supabase
        .from('roasts')
        .insert({
          roast_profile_id: profile.id, origin_id: null,
          green_weight: weight, roasted_weight: roastedWeight,
          operator: selectedOperator, date: new Date().toISOString(),
          batch_number: batchNum, user_id: data.origins[0]?.user_id,
          color_reading: colorReading ? parseFloat(colorReading) : null,
        })
        .select().single();
      if (roastErr) throw roastErr;

      for (const ing of ings) {
        const origin    = getOriginById(ing.origin_id);
        const greenUsed = parseFloat((weight * ing.percentage / 100).toFixed(4));
        await supabase.from('roast_components').insert({ roast_id: roastRow.id, origin_id: ing.origin_id, green_weight_used: greenUsed });
        await originsDb.update(origin.id, { stock: parseFloat((origin.stock - greenUsed).toFixed(4)) });
      }

      await roastProfilesDb.update(profile.id, {
        roasted_stock: parseFloat(((profile.roasted_stock || 0) + roastedWeight).toFixed(4)),
        updated_at: new Date().toISOString()
      });

      await roastsDb.refresh();
      await originsDb.refresh();
      await roastProfilesDb.refresh();
      await roastComponentsDb.refresh();

      setGreenWeight('15'); setSelectedProfileId(''); setSelectedOperator('');
      showToast(`קלייה נרשמה! ${batchNum} | ${weight} ק"ג ירוק → ${roastedWeight} ק"ג קלוי`);
      await notifyTeamIfWaiting({ waitingCustomers: data.waitingCustomers, roastLabel: `${profile.name} (${roastedWeight} ק"ג)`, showToast });
    } catch (err) {
      console.error('Error recording profile roast:', err);
      showToast(`שגיאה ברישום קלייה: ${err?.message || err}`, 'error');
    } finally {
      savingRef.current = false; setIsSaving(false);
    }
  };

  const recordRoast = () => formMode === 'origin' ? recordOriginRoast() : recordProfileRoast();

  // ── EDIT ──────────────────────────────────────────────────────────────────────

  const startEditRoast = (roast) => {
    setEditingRoast({
      id:               roast.id,
      profileId:        roast.roast_profile_id,
      originId:         roast.origin_id,
      greenWeight:      roast.green_weight,
      operator:         roast.operator,
      oldGreenWeight:   roast.green_weight,
      oldRoastedWeight: roast.roasted_weight,
      isProfile:        !!roast.roast_profile_id,
      artisan:          roast.artisan_uuid
        ? { charge_et: roast.charge_et, charge_bt: roast.charge_bt, drop_et: roast.drop_et, drop_bt: roast.drop_bt }
        : null,
    });
  };

  const saveEditRoast = async () => {
    if (savingRef.current) return; // ignore repeat taps while an update is in flight
    if (!editingRoast.greenWeight || !editingRoast.operator) {
      showToast('נא למלא את כל השדות', 'warning'); return;
    }
    const newWeight = parseFloat(editingRoast.greenWeight);
    if (newWeight <= 0 || newWeight > 20) { showToast('משקל לא תקין', 'warning'); return; }

    savingRef.current = true; setIsSaving(true);
    try {
      if (editingRoast.isProfile) {
        const profile  = getProfileById(editingRoast.profileId);
        const ings     = getProfileIngredients(editingRoast.profileId);
        const oldComps = data.roastComponents.filter(c => c.roast_id === editingRoast.id);

        // Phase A: reverse
        for (const comp of oldComps) {
          const origin = getOriginById(comp.origin_id);
          if (origin) await originsDb.update(origin.id, { stock: parseFloat((origin.stock + comp.green_weight_used).toFixed(4)) });
        }
        await roastProfilesDb.update(profile.id, {
          roasted_stock: parseFloat(((profile.roasted_stock || 0) - editingRoast.oldRoastedWeight).toFixed(4)),
          updated_at: new Date().toISOString()
        });
        await supabase.from('roast_components').delete().eq('roast_id', editingRoast.id);

        // Validate
        for (const ing of ings) {
          const origin    = getOriginById(ing.origin_id);
          const greenUsed = newWeight * ing.percentage / 100;
          if (!origin || origin.stock < greenUsed) {
            showToast(`אין מספיק מלאי ירוק ל${origin?.name || '?'}`, 'warning');
            // Rollback
            for (const comp of oldComps) {
              const o = getOriginById(comp.origin_id);
              if (o) await originsDb.update(o.id, { stock: parseFloat((o.stock - comp.green_weight_used).toFixed(4)) });
            }
            await roastProfilesDb.update(profile.id, {
              roasted_stock: parseFloat(((profile.roasted_stock || 0) + editingRoast.oldRoastedWeight).toFixed(4)),
              updated_at: new Date().toISOString()
            });
            await supabase.from('roast_components').insert(oldComps.map(c => ({ roast_id: c.roast_id, origin_id: c.origin_id, green_weight_used: c.green_weight_used })));
            return;
          }
        }

        // Phase B: apply
        const newRoastedWeight = calcProfileRoastedWeight(editingRoast.profileId, newWeight);
        await roastsDb.update(editingRoast.id, { green_weight: newWeight, roasted_weight: newRoastedWeight, operator: editingRoast.operator, updated_at: new Date().toISOString() });
        for (const ing of ings) {
          const origin    = getOriginById(ing.origin_id);
          const greenUsed = parseFloat((newWeight * ing.percentage / 100).toFixed(4));
          await supabase.from('roast_components').insert({ roast_id: editingRoast.id, origin_id: ing.origin_id, green_weight_used: greenUsed });
          await originsDb.update(origin.id, { stock: parseFloat((origin.stock - greenUsed).toFixed(4)) });
        }
        await roastProfilesDb.update(profile.id, {
          roasted_stock: parseFloat(((profile.roasted_stock || 0) + newRoastedWeight).toFixed(4)),
          updated_at: new Date().toISOString()
        });

      } else {
        // Legacy simple origin edit
        const origin = getOriginById(editingRoast.originId);
        if (!origin) { showToast('זן לא נמצא', 'warning'); return; }
        const newRoastedWeight = parseFloat(calculateRoastedWeight(newWeight, origin.weight_loss));
        const oldWeight        = parseFloat(editingRoast.oldGreenWeight);
        const oldRoastedWeight = parseFloat(editingRoast.oldRoastedWeight);

        await roastsDb.update(editingRoast.id, { green_weight: newWeight, roasted_weight: newRoastedWeight, operator: editingRoast.operator, updated_at: new Date().toISOString() });
        await originsDb.update(origin.id, {
          stock: origin.stock - (newWeight - oldWeight),
          roasted_stock: (origin.roasted_stock || 0) + (newRoastedWeight - oldRoastedWeight)
        });
      }

      await roastsDb.refresh();
      await originsDb.refresh();
      await roastProfilesDb.refresh();
      await roastComponentsDb.refresh();
      setEditingRoast(null);
      showToast('קלייה עודכנה!');
    } catch (err) {
      console.error('Error updating roast:', err);
      showToast('שגיאה בעדכון קלייה', 'error');
    } finally {
      savingRef.current = false; setIsSaving(false);
    }
  };

  // ── DELETE ────────────────────────────────────────────────────────────────────

  const deleteRoast = async (roast) => {
    const isProfile = !!roast.roast_profile_id;
    const label = isProfile
      ? getProfileById(roast.roast_profile_id)?.name || 'פרופיל לא ידוע'
      : getOriginById(roast.origin_id)?.name || 'זן לא ידוע';
    if (!window.confirm(`האם למחוק קלייה זו?\n${roast.green_weight} ק"ג ${label}\nהמלאי יוחזר`)) return;

    try {
      if (isProfile) {
        const profile = getProfileById(roast.roast_profile_id);
        const comps   = data.roastComponents.filter(c => c.roast_id === roast.id);
        for (const comp of comps) {
          const origin = getOriginById(comp.origin_id);
          if (origin) await originsDb.update(origin.id, { stock: parseFloat((origin.stock + comp.green_weight_used).toFixed(4)) });
        }
        if (profile) await roastProfilesDb.update(profile.id, { roasted_stock: parseFloat((Math.max(0, (profile.roasted_stock || 0) - roast.roasted_weight)).toFixed(4)), updated_at: new Date().toISOString() });
      } else {
        const origin = getOriginById(roast.origin_id);
        if (origin) await originsDb.update(origin.id, { stock: origin.stock + roast.green_weight, roasted_stock: Math.max(0, (origin.roasted_stock || 0) - roast.roasted_weight) });
      }

      await roastsDb.remove(roast.id);
      await roastsDb.refresh();
      await originsDb.refresh();
      await roastProfilesDb.refresh();
      await roastComponentsDb.refresh();
      showToast('קלייה נמחקה והמלאי הוחזר!');
    } catch (err) {
      console.error('Error deleting roast:', err);
      showToast('שגיאה במחיקת קלייה', 'error');
    }
  };

  // ── BULK DELETE ───────────────────────────────────────────────────────────────

  const toggleRoastSelection  = (id) => setSelectedRoasts(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const toggleSelectAll       = () => setSelectedRoasts(selectedRoasts.length === displayedRoasts.length ? [] : displayedRoasts.map(r => r.id));

  const deleteSelectedRoasts = async () => {
    if (selectedRoasts.length === 0) { showToast('לא נבחרו קליות למחיקה', 'warning'); return; }
    if (!window.confirm(`האם למחוק ${selectedRoasts.length} קליות?\n\nהמלאי יוחזר אוטומטית.`)) return;
    try {
      for (const roastId of selectedRoasts) {
        const roast = data.roasts.find(r => r.id === roastId);
        if (!roast) continue;
        if (roast.roast_profile_id) {
          const profile = getProfileById(roast.roast_profile_id);
          const comps   = data.roastComponents.filter(c => c.roast_id === roast.id);
          for (const comp of comps) {
            const origin = getOriginById(comp.origin_id);
            if (origin) await originsDb.update(origin.id, { stock: parseFloat((origin.stock + comp.green_weight_used).toFixed(4)) });
          }
          if (profile) await roastProfilesDb.update(profile.id, { roasted_stock: parseFloat((Math.max(0, (profile.roasted_stock || 0) - roast.roasted_weight)).toFixed(4)), updated_at: new Date().toISOString() });
        } else {
          const origin = getOriginById(roast.origin_id);
          if (origin) await originsDb.update(origin.id, { stock: origin.stock + roast.green_weight, roasted_stock: Math.max(0, (origin.roasted_stock || 0) - roast.roasted_weight) });
        }
        await roastsDb.remove(roast.id);
      }
      await roastsDb.refresh();
      await originsDb.refresh();
      await roastProfilesDb.refresh();
      await roastComponentsDb.refresh();
      const count = selectedRoasts.length;
      setSelectedRoasts([]);
      showToast(`${count} קליות נמחקו והמלאי הוחזר!`);
    } catch (err) {
      console.error('Error bulk deleting roasts:', err);
      showToast('שגיאה במחיקת קליות', 'error');
    }
  };

  // ── FILTERING ─────────────────────────────────────────────────────────────────

  const getFilteredRoasts = () => {
    let filtered = [...data.roasts];
    const now      = new Date();
    const today    = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekAgo  = new Date(today.getTime() - 7  * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

    if (dateFilter === 'today')  filtered = filtered.filter(r => new Date(r.date) >= today);
    if (dateFilter === 'week')   filtered = filtered.filter(r => new Date(r.date) >= weekAgo);
    if (dateFilter === 'month')  filtered = filtered.filter(r => new Date(r.date) >= monthAgo);
    if (dateFilter === 'custom') {
      if (startDate) { const s = new Date(startDate); s.setHours(0,0,0,0); filtered = filtered.filter(r => new Date(r.date) >= s); }
      if (endDate)   { const e = new Date(endDate);   e.setHours(23,59,59,999); filtered = filtered.filter(r => new Date(r.date) <= e); }
    }
    if (searchTerm) {
      filtered = filtered.filter(r => {
        if (r.roast_profile_id) {
          const profile = getProfileById(r.roast_profile_id);
          return profile?.name?.toLowerCase().includes(searchTerm.toLowerCase())
            || r.operator?.toLowerCase().includes(searchTerm.toLowerCase());
        }
        const origin = getOriginById(r.origin_id);
        return origin?.name?.toLowerCase().includes(searchTerm.toLowerCase())
          || r.operator?.toLowerCase().includes(searchTerm.toLowerCase());
      });
    }
    return filtered.slice().reverse();
  };

  const filteredRoasts  = getFilteredRoasts();
  const displayedRoasts = filteredRoasts.slice(0, displayLimit);
  const hasMore         = filteredRoasts.length > displayLimit;

  // Preview for profile mode
  const selectedProfile  = getProfileById(selectedProfileId);
  const preview          = selectedProfile && greenWeight ? previewIngredients(selectedProfileId, parseFloat(greenWeight)) : [];
  const previewRoastedKg = selectedProfile && greenWeight ? calcProfileRoastedWeight(selectedProfileId, parseFloat(greenWeight)) : null;

  // Preview for origin mode
  const selectedOriginObj = getOriginById(parseInt(selectedOrigin));

  // ── KPI SUMMARY ─────────────────────────────────────────────────────────────
  const roastStats = useMemo(() => {
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekAgo = new Date(startToday.getTime() - 6 * 24 * 60 * 60 * 1000);
    let todayCount = 0, greenToday = 0, roastedToday = 0, roastedWeek = 0;
    for (const r of data.roasts) {
      const d = new Date(r.date);
      if (d >= startToday) { todayCount++; greenToday += r.green_weight || 0; roastedToday += r.roasted_weight || 0; }
      if (d >= weekAgo) { roastedWeek += r.roasted_weight || 0; }
    }
    return { todayCount, greenToday, roastedToday, roastedWeek };
  }, [data.roasts]);

  // ── WHAT NEEDS ROASTING (mirrors RoastingList: roasted_stock + store bags vs daily×10) ──
  // B2B-allocated bags are excluded: they already belong to a customer.
  const needsRoasting = useMemo(() => {
    const reserved = reservedBagsByProduct(data.bagAllocations);
    const packedByOrigin = {}, packedByProfile = {};
    for (const product of (data.products || [])) {
      const bags = storeStock(product, reserved);
      const sizeKg = (product.size || 0) / 1000;
      const recipe = Array.isArray(product.recipe) ? product.recipe : [];
      if (bags <= 0 || sizeKg <= 0 || recipe.length === 0) continue;
      for (const ing of recipe) {
        const kg = bags * sizeKg * ((ing.percentage || 0) / 100);
        const id = ing.sourceId ?? ing.originId;
        if (!id) continue;
        if (ing.sourceType === 'profile') packedByProfile[id] = (packedByProfile[id] || 0) + kg;
        else packedByOrigin[id] = (packedByOrigin[id] || 0) + kg;
      }
    }
    const originsNeeded = data.origins.map(o => {
      const critical = (o.daily_average || 0) * 10;
      const available = (o.roasted_stock || 0) + (packedByOrigin[o.id] || 0);
      return { kind: 'origin', id: o.id, name: o.name, level: null, needed: critical - available, roasted: o.roasted_stock || 0, critical };
    }).filter(x => x.needed > 0);
    const profilesNeeded = (data.roastProfiles || []).map(p => {
      const critical = Math.max((p.daily_average || 0) * 10, p.min_stock || 0);
      const available = (p.roasted_stock || 0) + (packedByProfile[p.id] || 0);
      return { kind: 'profile', id: p.id, name: p.name, level: p.roast_level, needed: critical - available, roasted: p.roasted_stock || 0, critical };
    }).filter(x => x.needed > 0);
    return [...originsNeeded, ...profilesNeeded].sort((a, b) => b.needed - a.needed);
  }, [data.origins, data.roastProfiles, data.products, data.bagAllocations]);

  const roastNow = (item) => {
    if (item.kind === 'profile') { setFormMode('profile'); setSelectedProfileId(String(item.id)); }
    else { setFormMode('origin'); setSelectedOrigin(String(item.id)); }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const num = (n, digits = 1) => (parseFloat(n) || 0).toFixed(digits);

  // ── LIST VIEW ─────────────────────────────────────────────────────────────────

  if (view === 'list') {
    return (
      <div className="page roasting-page">
        <PageHeader
          title="רשימת קלייה"
          subtitle="מה ירד מתחת למלאי הקריטי, ומה נקלה היום."
          actions={<button onClick={() => setView('log')} className="btn"><Icon d={RI.back} /> חזרה לרישום</button>}
        />
        <RoastingList
          data={data} originsDb={originsDb} roastsDb={roastsDb} showToast={showToast}
          roastProfilesDb={roastProfilesDb}
          roastProfileIngredientsDb={roastProfileIngredientsDb}
          roastComponentsDb={roastComponentsDb}
        />
      </div>
    );
  }

  // ── MAIN VIEW ─────────────────────────────────────────────────────────────────

  const levelPill = (lvl) => (lvl && lvl !== 'none')
    ? <span className={`rlvl ${lvl}`}>{ROAST_LEVEL_LABELS[lvl]}</span> : null;
  const DATE_CHIPS = [['all', 'הכל'], ['today', 'היום'], ['week', 'שבוע'], ['month', 'חודש']];

  return (
    <div className="page roasting-page">
      {/* Header */}
      <div className="roasting-head">
        <div>
          <h1>רישום קלייה</h1>
          <p>רישום קליות, מעקב מלאי קלוי ותכנון מה צריך לקלות, במקום אחד.</p>
        </div>
        <div className="roasting-head-actions">
          {data.roastChecklistTemplates?.length > 0 && (
            <button onClick={startChecklist} className="btn"><Icon d={RI.check} /> צ'קליסט קלייה</button>
          )}
          {/* One picker for the whole table; the row button sets its target. */}
          <input ref={fileInputRef} type="file" accept=".alog,.json"
            hidden onChange={uploadArtisanFile} />
          <button onClick={() => setView('list')} className="btn"><Icon d={RI.list} /> רשימת קלייה</button>
        </div>
      </div>

      {/* KPI strip */}
      <div className="kpis roasting-kpis">
        <Kpi label="קליות היום" value={roastStats.todayCount} />
        <Kpi label="ירוק שנקלה היום" value={num(roastStats.greenToday, 0)} unit='ק"ג' />
        <Kpi label="קלוי היום" value={num(roastStats.roastedToday, 0)} unit='ק"ג' />
        <Kpi label="קלוי ב-7 הימים האחרונים" value={num(roastStats.roastedWeek, 0)} unit='ק"ג' />
      </div>

      {/* Two columns: record form | needs roasting */}
      <div className="roasting-cols">
        {/* Record roast */}
        <div className="rcard">
          <div className="rcard-h"><h2>קלייה חדשה</h2></div>
          <div className="rcard-b">
            <div className="rseg">
              <button className={formMode === 'origin' ? 'active' : ''} onClick={() => setFormMode('origin')}><Icon d={RI.leaf} /> זן בודד</button>
              <button className={formMode === 'profile' ? 'active' : ''} onClick={() => setFormMode('profile')}><Icon d={RI.fire} /> פרופיל בלנד</button>
            </div>

            {formMode === 'origin' && (
              <>
                <div className="rfield">
                  <label>זן לקלייה</label>
                  <select value={selectedOrigin} onChange={e => setSelectedOrigin(e.target.value)}>
                    <option value="">בחירת זן…</option>
                    {data.origins.filter(o => o.stock > 0).map(o => <option key={o.id} value={o.id}>{o.name} (מלאי: {num(o.stock)} ק"ג)</option>)}
                  </select>
                </div>
                <div className="rrow2">
                  <div className="rfield">
                    <label>משקל ירוק (ק"ג)</label>
                    <div className="rstepper">
                      <button type="button" aria-label="פחות" onClick={() => setGreenWeight(String(Math.max(0, (parseFloat(greenWeight) || 0) - 1)))}><Icon d={RI.minus} /></button>
                      <input type="number" step="0.5" placeholder="15" value={greenWeight} onChange={e => setGreenWeight(e.target.value)} />
                      <button type="button" aria-label="יותר" onClick={() => setGreenWeight(String((parseFloat(greenWeight) || 0) + 1))}><Icon d={RI.plus} /></button>
                    </div>
                  </div>
                  <div className="rfield">
                    <label>מפעיל</label>
                    <select value={selectedOperator} onChange={e => setSelectedOperator(e.target.value)}>
                      <option value="">בחירת מפעיל…</option>
                      {data.operators.map(op => <option key={op.id} value={op.name}>{op.name}</option>)}
                    </select>
                  </div>
                </div>
                {selectedOriginObj && greenWeight && (
                  <div className="rpreview">
                    <div className="pv-top">
                      <div className="pv-name"><Icon d={RI.leaf} size={15} /> {selectedOriginObj.name}</div>
                      <div className="pv-arrow"><span className="g">{num(greenWeight)} ק"ג</span><Icon d={RI.arrow} size={16} /><span className="r">{calculateRoastedWeight(greenWeight, selectedOriginObj.weight_loss || 20)} ק"ג</span></div>
                    </div>
                    <div className="pv-loss">איבוד משקל {selectedOriginObj.weight_loss}% · מלאי ירוק זמין {num(selectedOriginObj.stock)} ק"ג</div>
                  </div>
                )}
              </>
            )}

            {formMode === 'profile' && (
              <>
                {data.roastProfiles.length === 0 ? (
                  <div className="rempty">
                    עדיין אין פרופילי קלייה.{' '}
                    <a href="/settings">להגדרת פרופילים בהגדרות</a>
                  </div>
                ) : (
                  <>
                    <div className="rfield">
                      <label>פרופיל קלייה</label>
                      <select value={selectedProfileId} onChange={e => setSelectedProfileId(e.target.value)}>
                        <option value="">בחירת פרופיל…</option>
                        {data.roastProfiles.map(p => (
                          <option key={p.id} value={p.id}>
                            {p.name}{p.roast_level !== 'none' ? ` (${ROAST_LEVEL_LABELS[p.roast_level]})` : ''} · מלאי: {(p.roasted_stock || 0).toFixed(1)} ק"ג
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="rrow2">
                      <div className="rfield">
                        <label>משקל ירוק (ק"ג)</label>
                        <div className="rstepper">
                          <button type="button" aria-label="פחות" onClick={() => setGreenWeight(String(Math.max(0, (parseFloat(greenWeight) || 0) - 1)))}><Icon d={RI.minus} /></button>
                          <input type="number" step="0.5" placeholder="15" value={greenWeight} onChange={e => setGreenWeight(e.target.value)} />
                          <button type="button" aria-label="יותר" onClick={() => setGreenWeight(String((parseFloat(greenWeight) || 0) + 1))}><Icon d={RI.plus} /></button>
                        </div>
                      </div>
                      <div className="rfield">
                        <label>מפעיל</label>
                        <select value={selectedOperator} onChange={e => setSelectedOperator(e.target.value)}>
                          <option value="">בחירת מפעיל…</option>
                          {data.operators.map(op => <option key={op.id} value={op.name}>{op.name}</option>)}
                        </select>
                      </div>
                    </div>
                    {selectedProfile && greenWeight && preview.length > 0 && (
                      <div className="rpreview">
                        <div className="pv-top">
                          <div className="pv-name"><Icon d={RI.fire} size={15} /> {selectedProfile.name} {levelPill(selectedProfile.roast_level)}</div>
                          <div className="pv-arrow"><span className="g">{num(greenWeight)} ק"ג</span><Icon d={RI.arrow} size={16} /><span className="r">{previewRoastedKg} ק"ג</span></div>
                        </div>
                        <div className="pv-comps">
                          {preview.map((p, i) => (
                            <div key={i} className="pv-comp">
                              <span><Icon d={RI.leaf} size={13} /> {p.origin?.name || '?'} · {p.percentage}%</span>
                              <span>{p.greenUsed.toFixed(2)} ק"ג
                                {p.origin && p.origin.stock < p.greenUsed && <span className="pv-warn"><span className="dot danger" />חסר במלאי ({num(p.origin.stock)} ק"ג)</span>}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            <div className="rfield rfield-color">
              <label>קריאת צבע (Color Meter, לא חובה)</label>
              <input type="number" step="0.1" placeholder="למשל: 65.4" value={colorReading} onChange={e => setColorReading(e.target.value)} />
            </div>

            <button onClick={recordRoast} disabled={isSaving} className="btn primary btn-large"><Icon d={RI.fire} /> {isSaving ? 'רושם…' : 'רישום קלייה'}</button>
          </div>
        </div>

        {/* Needs roasting */}
        <div className="rcard">
          <div className="rcard-h"><h2>מה צריך לקלות</h2><span className="rcount">{needsRoasting.length}</span></div>
          <div className="rcard-b">
            {needsRoasting.length === 0 && dataLoading ? (
              <div className="needs-loading" aria-busy="true"><span className="skel" /><span className="skel" /><span className="sr-only">טוען…</span></div>
            ) : needsRoasting.length === 0 ? (
              <div className="needs-empty"><Icon d={RI.ok} /> הכול מעל המלאי הקריטי</div>
            ) : (
              <div className="needs">
                {needsRoasting.map(n => (
                  <div key={`${n.kind}-${n.id}`} className={`need ${n.needed >= n.critical * 0.5 ? 'urgent' : ''}`}>
                    <div className="n-top">
                      <div className="n-name"><Icon d={n.kind === 'profile' ? RI.fire : RI.leaf} size={15} /> {n.name} {levelPill(n.level)}</div>
                      <span className="missing">חסר {num(n.needed)} ק"ג</span>
                    </div>
                    <div className="n-sub"><span>מלאי קלוי <b>{num(n.roasted)}</b></span><span>קריטי <b>{num(n.critical)}</b></span></div>
                    <button className="btn sm roast-now" onClick={() => roastNow(n)}><Icon d={RI.fire} /> לרישום קלייה</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* History */}
      <div className="rcard">
        <div className="rcard-h rcard-h-wrap">
          <h2>היסטוריית קליות <span className="rcount">{filteredRoasts.length}</span></h2>
          <div className="rtoolbar">
            <div className="rsearch"><Icon d={RI.search} size={16} /><input type="text" aria-label="חיפוש קלייה" placeholder="חיפוש…" value={searchTerm} onChange={e => setSearchTerm(e.target.value)} /></div>
            <div className="rchips">
              {DATE_CHIPS.map(([val, lbl]) => (
                <button key={val} className={`rchip ${dateFilter === val ? 'active' : ''}`} onClick={() => setDateFilter(val)}>{lbl}</button>
              ))}
              <button className={`rchip ${dateFilter === 'custom' ? 'active' : ''}`} onClick={() => setDateFilter('custom')}>מותאם</button>
            </div>
          </div>
        </div>

        {dateFilter === 'custom' && (
          <div className="rcustom">
            <input type="date" aria-label="מתאריך" value={startDate} onChange={e => setStartDate(e.target.value)} />
            <span>עד</span>
            <input type="date" aria-label="עד תאריך" value={endDate} onChange={e => setEndDate(e.target.value)} />
          </div>
        )}

        {selectedRoasts.length > 0 && (
          <div className="rbulk">
            <span>{selectedRoasts.length} נבחרו</span>
            <button className="btn sm" onClick={() => setSelectedRoasts([])}>ביטול בחירה</button>
            <button className="btn danger sm" onClick={deleteSelectedRoasts}><Icon d={RI.trash} /> מחיקת הנבחרים</button>
          </div>
        )}

        {filteredRoasts.length === 0 ? (
          <div className="empty-state">אין קליות בטווח הזה. קליות שיירשמו יופיעו כאן.</div>
        ) : (
          <>
            <div className="rscroll">
              <table className="rtable">
                <thead>
                  <tr>
                    <th className="c chk">
                      <input type="checkbox" className="rchk" aria-label="בחירת הכל"
                        checked={selectedRoasts.length === displayedRoasts.length && displayedRoasts.length > 0}
                        onChange={toggleSelectAll} />
                    </th>
                    <th>פריט</th><th className="c">ירוק ← קלוי</th><th className="c">מפעיל</th>
                    <th className="c">צבע</th>
                    <th className="c" title="טמפרטורת הטענה (ET) מ-Artisan">הטענה</th>
                    <th className="c" title="טמפרטורת סיום (BT) מ-Artisan">סיום</th>
                    <th className="c" title="זמן פיתוח מהפיצוח הראשון עד הסיום, ואחוזו מזמן הקלייה">פיתוח</th>
                    <th className="c" title="זמן הקלייה מההטענה (CHARGE) עד הסיום (DROP), מ-Artisan">זמן קלייה</th>
                    <th className="c">תאריך</th><th className="c">פעולות</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedRoasts.map(roast => {
                    const isProfile  = !!roast.roast_profile_id;
                    const profile    = isProfile ? getProfileById(roast.roast_profile_id) : null;
                    const origin     = !isProfile ? getOriginById(roast.origin_id) : null;
                    const comps      = isProfile ? data.roastComponents.filter(c => c.roast_id === roast.id) : [];
                    const isSelected = selectedRoasts.includes(roast.id);
                    const name       = isProfile ? (profile?.name || 'פרופיל לא ידוע') : (origin?.name || 'זן לא ידוע');
                    return (
                      <tr key={roast.id} className={isSelected ? 'sel' : ''}>
                        <td className="c"><input type="checkbox" className="rchk" aria-label={`בחירת ${name}`} checked={isSelected} onChange={() => toggleRoastSelection(roast.id)} /></td>
                        <td>
                          <div className="ritem">
                            <div className="ri-ico"><Icon d={isProfile ? RI.fire : RI.leaf} size={15} /></div>
                            <div>
                              <div className="ri-nm">{name} {isProfile && levelPill(profile?.roast_level)}</div>
                              <div className="ri-sub">
                                {roast.batch_number || '—'}
                                {isProfile && comps.length > 0 && <span className="ri-comps"> · {comps.map(c => getOriginById(c.origin_id)?.name || '?').join(' + ')}</span>}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="c rwt"><span className="g">{roast.green_weight}</span><Icon d={RI.arrow} size={14} /><span className="r">{roast.roasted_weight} ק"ג</span></td>
                        <td className="c">{roast.operator}</td>
                        <td className="c rnum">{roast.color_reading != null ? roast.color_reading : '—'}</td>
                        <td className="c rnum">{temp(roast.charge_et)}</td>
                        <td className="c rnum">{temp(roast.drop_bt)}</td>
                        <td className="c rnum">{devLabel(roast.id)}</td>
                        <td className="c rnum">{totalLabel(roast.id)}</td>
                        <td className="c rnum rdate">{new Date(roast.date).toLocaleDateString('he-IL')}</td>
                        <td className="c">
                          <div className="racts">
                            {artisanFor(roast.id) && (
                              <button className="rico" title="סקירה והמלצות" aria-label={`סקירת הקלייה של ${name}`}
                                onClick={() => { setTargetDraft(null); setReviewingId(roast.id); }}>
                                <Icon d={RI.review} />
                              </button>
                            )}
                            <button
                              className={`rico${roast.artisan_uuid ? ' has-artisan' : ''}`}
                              title={roast.artisan_uuid ? 'החלפת קובץ Artisan' : 'טעינת קובץ Artisan'}
                              aria-label={`${roast.artisan_uuid ? 'החלפת' : 'טעינת'} קובץ Artisan עבור ${name}`}
                              disabled={uploadingFor != null}
                              onClick={() => pickArtisanFile(roast)}>
                              {uploadingFor === roast.id ? <Icon d={RI.loading} className="spin" /> : <Icon d={RI.chart} />}
                            </button>
                            <button className="rico" title="עריכה" aria-label={`עריכת ${name}`} onClick={() => startEditRoast(roast)}><Icon d={RI.edit} /></button>
                            <button className="rico danger" title="מחיקה" aria-label={`מחיקת ${name}`} onClick={() => deleteRoast(roast)}><Icon d={RI.trash} /></button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {hasMore && (
              <div className="rmore">
                <button onClick={() => setDisplayLimit(displayLimit + 20)} className="btn">טעינת 20 קליות נוספות</button>
                <div className="rmore-sub">מוצגות {displayedRoasts.length} מתוך {filteredRoasts.length}</div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Review drawer: curve findings from the upload + comparison with earlier roasts */}
      {reviewingId != null && (() => {
        const roast = data.roasts.find(r => r.id === reviewingId);
        const profile = artisanFor(reviewingId);
        if (!roast || !profile) return null;
        // The item the target color belongs to: the roast profile, or the origin.
        const item = roast.roast_profile_id ? getProfileById(roast.roast_profile_id) : getOriginById(roast.origin_id);
        const itemDb = roast.roast_profile_id ? roastProfilesDb : originsDb;
        const rv = buildReview(roast, profile, data.roasts, artisanFor, item?.target_color ?? null);
        const m = rv.metrics;
        const itemName = item?.name || (roast.roast_profile_id ? 'פרופיל לא ידוע' : 'זן לא ידוע');
        const draft = targetDraft ?? (item?.target_color != null ? String(item.target_color) : '');
        const draftNum = draft.trim() === '' ? null : Number(draft);
        const draftOk = draftNum === null || (Number.isFinite(draftNum) && draftNum > 0 && draftNum < 200);
        const saveTarget = async () => {
          if (!item || !draftOk || savingTarget) return;
          setSavingTarget(true);
          try {
            // An update that row-level security filters out returns no row, not an error.
            const row = await itemDb.update(item.id, { target_color: draftNum });
            if (!row) throw new Error('no row updated');
            setTargetDraft(null);
            showToast(draftNum === null ? `יעד הצבע של ${itemName} נמחק` : `יעד הצבע של ${itemName}: ${draftNum}`);
          } catch (err) {
            console.error('Saving target color failed:', err);
            showToast('שמירת יעד הצבע נכשלה', 'error');
          } finally {
            setSavingTarget(false);
          }
        };
        return (
          <>
            <div className="rdrawer-overlay" onClick={() => setReviewingId(null)} />
            <aside className="rdrawer" role="dialog" aria-modal="true" aria-label="סקירת קלייה">
              <div className="rdh">
                <div className="rdh-ico"><Icon d={RI.review} size={18} /></div>
                <div>
                  <h2>סקירה והמלצות</h2>
                  <p>{[itemName, roast.batch_number, new Date(roast.date).toLocaleDateString('he-IL')].filter(Boolean).join(' · ')}</p>
                </div>
                <button className="rico rdx" onClick={() => setReviewingId(null)} aria-label="סגירה"><Icon d={RI.x} /></button>
              </div>
              <div className="rdb">
                <div className="rartisan-readings">
                  <div className="rar-grid">
                    <div><span>זמן קלייה</span><b>{mmss(m.total_time)}</b></div>
                    <div><span>צבע</span><b>{rv.color != null ? rv.color : '—'}{rv.targetColor != null ? ` · יעד ${rv.targetColor}` : ''}</b></div>
                    <div><span>הטענה ET</span><b>{temp(m.charge_et)}</b></div>
                    <div><span>ייבוש</span><b>{mmss(m.dry_time)}{m.dry_pct != null ? ` · ${m.dry_pct.toFixed(0)}%` : ''}</b></div>
                    <div><span>פיצוח ראשון</span><b>{mmss(m.fc_time)} · {temp(m.fc_bt)}</b></div>
                    <div><span>פיתוח</span><b>{mmss(m.dev_time)}{m.dev_pct != null ? ` · ${m.dev_pct.toFixed(0)}%` : ''}</b></div>
                    <div><span>סיום BT</span><b>{temp(m.drop_bt)}</b></div>
                    {rv.rorFc != null && <div><span>RoR בפיצוח</span><b>{rv.rorFc.toFixed(1)}°/דק'</b></div>}
                  </div>
                </div>

                <div className="rrv-note">
                  {rv.baselineCount > 0
                    ? `בהשוואה ל-${rv.baselineCount} הקליות הקודמות של ${itemName}.`
                    : `אין עדיין קליות קודמות של ${itemName} עם קובץ Artisan להשוואה.`}
                  {!rv.hasCurveReview && ' בדיקת העקומה (RoR, אזעקות) נעשית בטעינת הקובץ: הקובץ הזה נטען לפניה, אפשר לטעון אותו שוב.'}
                </div>

                {rv.items.length === 0 ? (
                  <div className="rrv-ok"><Icon d={RI.ok} /> לא נמצאו בעיות.</div>
                ) : (
                  <ul className="rrv-list">
                    {rv.items.map((it, i) => (
                      <li key={i} className={`rrv-item ${it.severity}`}>
                        <div className="rrv-text">{it.text}</div>
                        {it.suggest && <div className="rrv-sug">המלצה: {it.suggest}</div>}
                      </li>
                    ))}
                  </ul>
                )}
                {item && (
                  <div className="rrv-target">
                    <label htmlFor="rrv-target-input">יעד צבע ל{itemName}</label>
                    <div className="rrv-target-row">
                      <input id="rrv-target-input" type="number" step="0.1" inputMode="decimal" placeholder="למשל 61"
                        value={draft} onChange={e => setTargetDraft(e.target.value)} aria-invalid={!draftOk} />
                      <button className="btn sm" onClick={saveTarget}
                        disabled={!draftOk || savingTarget || targetDraft === null}>
                        {savingTarget ? 'בשמירה…' : 'שמירה'}
                      </button>
                    </div>
                    <div className="rrv-target-sub">נשמר על {roast.roast_profile_id ? 'הפרופיל' : 'הזן'}, לכל הקליות שלו. מספר נמוך יותר = כהה יותר.</div>
                  </div>
                )}
                <div className="rrv-foot">ההמלצות לא משנות שום דבר בקלייה עצמה.</div>
              </div>
              <div className="rdf">
                <button className="btn" onClick={() => setReviewingId(null)}>סגירה</button>
              </div>
            </aside>
          </>
        );
      })()}

      {/* Edit drawer */}
      {editingRoast && (
        <>
          <div className="rdrawer-overlay" onClick={() => setEditingRoast(null)} />
          <aside className="rdrawer" role="dialog" aria-modal="true">
            <div className="rdh">
              <div className="rdh-ico"><Icon d={RI.edit} size={18} /></div>
              <div><h2>עריכת קלייה</h2><p>{editingRoast.isProfile ? (getProfileById(editingRoast.profileId)?.name || '') : (getOriginById(editingRoast.originId)?.name || '')}</p></div>
              <button className="rico rdx" onClick={() => setEditingRoast(null)} aria-label="סגירה"><Icon d={RI.x} /></button>
            </div>
            <div className="rdb">
              <div className="rfield">
                <label>{editingRoast.isProfile ? 'פרופיל' : 'זן'}</label>
                <input type="text" disabled value={editingRoast.isProfile ? (getProfileById(editingRoast.profileId)?.name || '') : (getOriginById(editingRoast.originId)?.name || '')} />
              </div>
              <div className="rfield">
                <label>משקל ירוק (ק"ג)</label>
                <input type="number" step="0.1" value={editingRoast.greenWeight} onChange={e => setEditingRoast({ ...editingRoast, greenWeight: e.target.value })} />
              </div>
              <div className="rfield">
                <label>מפעיל</label>
                <select value={editingRoast.operator} onChange={e => setEditingRoast({ ...editingRoast, operator: e.target.value })}>
                  <option value="">בחירת מפעיל…</option>
                  {data.operators.map(op => <option key={op.id} value={op.name}>{op.name}</option>)}
                </select>
              </div>
              <div className="rartisan-readings">
                <div className="rar-title">
                  <Icon d={RI.chart} /> נתוני Artisan
                  <button className="btn sm" disabled={uploadingFor != null}
                    onClick={() => pickArtisanFile({ id: editingRoast.id })}>
                    {uploadingFor === editingRoast.id
                      ? 'טוען…'
                      : (editingRoast.artisan ? 'החלפת קובץ' : 'טעינת קובץ')}
                  </button>
                </div>

                {editingRoast.artisan ? (
                  <>
                    <div className="rar-grid">
                      <div><span>הטענה ET</span><b>{temp(editingRoast.artisan.charge_et)}</b></div>
                      <div><span>הטענה BT</span><b>{temp(editingRoast.artisan.charge_bt)}</b></div>
                      <div><span>סיום ET</span><b>{temp(editingRoast.artisan.drop_et)}</b></div>
                      <div><span>סיום BT</span><b>{temp(editingRoast.artisan.drop_bt)}</b></div>
                    </div>
                    {devOf(editingRoast.id) && (
                      <div className="rar-grid more">
                        <div><span>פיצוח ראשון</span><b>{temp(artisanFor(editingRoast.id)?.computed?.FCs_BT)}</b></div>
                        <div><span>זמן פיתוח</span><b>{devLabel(editingRoast.id)}</b></div>
                      </div>
                    )}
                    {artisanFor(editingRoast.id)?.filename && (
                      <div className="rar-file">{artisanFor(editingRoast.id).filename}</div>
                    )}
                  </>
                ) : (
                  <div className="rar-empty">עדיין לא נטען קובץ קלייה. אפשר לבחור את קובץ ה-.alog שנשמר ב-Artisan.</div>
                )}
              </div>
              {editingRoast.isProfile && editingRoast.greenWeight && (
                <div className="rpreview compact">משקל קלוי משוער: <b>{calcProfileRoastedWeight(editingRoast.profileId, parseFloat(editingRoast.greenWeight))} ק"ג</b></div>
              )}
              {!editingRoast.isProfile && editingRoast.greenWeight && editingRoast.originId && (
                <div className="rpreview compact">משקל קלוי משוער: <b>{calculateRoastedWeight(parseFloat(editingRoast.greenWeight), getOriginById(editingRoast.originId)?.weight_loss || 20)} ק"ג</b></div>
              )}
            </div>
            <div className="rdf">
              <button className="btn" onClick={() => setEditingRoast(null)}>ביטול</button>
              <button className="btn primary" onClick={saveEditRoast} disabled={isSaving}>{isSaving ? 'שומר…' : 'שמירת שינויים'}</button>
            </div>
          </aside>
        </>
      )}
    </div>
  );
}

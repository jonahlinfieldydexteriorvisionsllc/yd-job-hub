// Snow bills: every other week, one QuickBooks invoice per customer for all
// their visits since their last bill, emailed to them, due the day it goes.
//
// Jonah (30 Nov 2026), with the email to his snow customers ("Bills will be
// sent out via email bi-weekly ... Bills will include dates, time stamps from
// when our crew arrived and how much snowfall there was"): yes to billing
// every two weeks, due when sent, with arrival times on the bill. Before,
// every storm made its own invoice, due 30 days after the storm. One
// commercial customer is billed on its facilities company's own website,
// never in QuickBooks: an
// account marked "billed on their own website" is listed apart, its visits
// to enter there by hand, then ticked off.
//
// A visit is one line on a closed storm's bill (storms/{id}/private/billing,
// worked out when the storm closed), named by its storm and stop. Nothing is
// copied out of the storms: a bill records which visits it took, and every
// visit no bill holds is still to bill. snowBills/{id}:
//   sb_<account>_<through>[_n]  a QuickBooks bill {accountId, how 'qb',
//       through, visits [{storm, stop, day, at, cents}], totalCents, status
//       sending|made|failed, send (the exact request: Try again sends it as
//       it is, so QuickBooks answers a repeat with the invoice it made rather
//       than making a second), qb {id, number, emailedTo, emailedAt,
//       emailError}, error, by, byName, at}
//   ss_<account>_<time>  entered on their own website {how 'site', visits}
//   so_<storm>_<stop>    a visit left off the bills (a test, a favour)
//   sa_<account>         {held: {'<storm>|<stop>': bill id, or null once let
//       go}}: read and written in the same step as a new bill, so two
//       devices sending different bills at once can't both take a visit
//       (review, 30 Nov 2026: "Send it now" on one and the bill-day send on
//       the other have different ids, and each would have made its invoice).
// A storm sent the old way -- its own QuickBooks invoice, or a CSV that gave
// it an invoice number -- has that customer's visits counted as billed.
//
// The bill day comes every other week from settings/snowBilling.first (any
// bill day of the cycle; DEFAULT_FIRST until he moves it) and takes every
// visit up to the day before -- one missed is still due, everything up to
// the latest bill day goes. Visits since wait for the next, or go now (Send
// it now). Days are Madison days, whatever the device's clock says.
(function () {
  'use strict';

  const TZ = 'America/Chicago';
  const EVERY = 14;
  const DEFAULT_FIRST = '2026-12-14';      // a Monday: bills for the two weeks to the Sunday before
  const STALE_MS = 10 * 60 * 1000;         // "being sent" this long with no answer = failed
  const SHOWN = 30;                        // sent bills listed
  // The trip charge for a property already cleared when the crew got there
  // (storm.js "Already cleared"), unless set otherwise on this screen: his
  // email to the snow customers says $50.00.
  const TRIP_CENTS = 5000;

  const el = id => document.getElementById(id);
  const can = (area, level) => typeof window.ydCan === 'function' && ydCan(area, level);
  const changes = () => can('billing', 'change');
  const sid = v => String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '');
  const count = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
  const money = c => (typeof c === 'number' && isFinite(c))
    ? '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const toast = (m, ms) => { if (typeof window.showToast === 'function') showToast(m, ms); };

  // ------------------------------------------------------------ days

  const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  // The Madison day of a moment, as YYYY-MM-DD ('' when it isn't one).
  function ymdOf(v) {
    const d = v instanceof Date ? v : new Date(v || '');
    if (isNaN(d)) return '';
    const p = {};
    dayFmt.formatToParts(d).forEach(x => { p[x.type] = x.value; });
    return p.year + '-' + p.month + '-' + p.day;
  }
  const today = () => ymdOf(new Date());
  const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  const utcOf = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  const addDays = (s, n) => new Date(utcOf(s) + n * 864e5).toISOString().slice(0, 10);
  const daysFrom = (a, b) => Math.round((utcOf(b) - utcOf(a)) / 864e5);
  // A day as words, read at noon UTC so no clock can move it to the next.
  function dayWords(s, opts) {
    if (!isDay(s)) return '';
    return new Date(s + 'T12:00:00Z').toLocaleDateString('en-US',
      Object.assign({ timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }, opts || {}));
  }
  const shortDay = s => dayWords(s, { weekday: undefined });
  // "6:42 AM", Madison time.
  function timeWords(v) {
    const d = new Date(v || '');
    return isNaN(d) ? '' : d.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  }

  // ------------------------------------------------------------ the bill day

  let cfg = null;                          // settings/snowBilling
  const firstDay = () => (cfg && isDay(cfg.first) ? cfg.first : DEFAULT_FIRST);
  // The latest bill day on or before t ('' before the first one), and the
  // next on or after it. Before the first bill day nothing is due: the cycle
  // doesn't reach back, so the day bills start isn't a surprise.
  function lastBillDay(t) {
    const n = daysFrom(firstDay(), t);
    return n < 0 ? '' : addDays(firstDay(), Math.floor(n / EVERY) * EVERY);
  }
  function nextBillDay(t) { const l = lastBillDay(t); return !l ? firstDay() : l === t ? t : addDays(l, EVERY); }
  // Visits up to this day are due now ('' = none yet).
  const dueThrough = t => { const l = lastBillDay(t); return l ? addDays(l, -1) : ''; };
  const weekday = () => new Date(firstDay() + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' });
  const tripOf = c => (c && typeof c.tripCents === 'number' && isFinite(c.tripCents) && c.tripCents >= 0) ? Math.round(c.tripCents) : TRIP_CENTS;
  // Read again when a storm closes (storm.js): another device may have
  // changed it since this one opened.
  async function tripCents() {
    try {
      const d = await window.YDDb.get('settings', 'snowBilling');
      if (d) cfg = Object.assign({}, cfg || {}, d);
      return tripOf(d || cfg);
    } catch (e) { return tripOf(cfg); }
  }
  const isTrip = l => !!l && l.kind === 'trip';
  // "4 visits, 1 trip charge": a trip charge is not a visit in the counts.
  function visitWords(vs) {
    const trips = vs.filter(v => isTrip(v.line)).length, real = vs.length - trips;
    return [real || !trips ? plural(real, 'visit') : '', trips ? plural(trips, 'trip charge') : ''].filter(Boolean).join(', ');
  }

  // ------------------------------------------------------------ what there is

  let authKey = null;
  let unsub = null;
  let bills = {};                          // snowBills, id -> record
  let heard = false;                       // the bills have come from the server
  let stormBills = {};                     // closed storm id -> its billing record
  let stopsOf = {}, stopsAsked = {};       // storm id -> its stops, for lines closed before they carried times
  let pricingAsked = {};
  let sending = false;
  let rowsTimer = 0;

  const accounts = () => (window.YDSnow && YDSnow.accounts()) || {};
  const pricingOf = id => ((window.YDSnow && YDSnow.pricing()) || {})[id] || {};
  const nameOf = id => (accounts()[id] || {}).name || id;
  // Billed on their own website (the account's private half; snow.js form).
  const onSite = id => pricingOf(id).billOn === 'site';
  const siteName = id => String(pricingOf(id).billSite || '').trim();

  // Which bill holds each visit: storm|stop -> bill id.
  function billedIndex() {
    const out = {};
    Object.keys(bills).forEach(id => {
      const vs = bills[id].visits;
      if (Array.isArray(vs)) vs.forEach(v => { if (v && v.storm && v.stop) out[v.storm + '|' + v.stop] = id; });
    });
    return out;
  }

  // Every visit on every closed storm, oldest first, with its Madison day and
  // the time the crew got there.
  function allVisits() {
    const storms = (window.YDBilling && YDBilling.storms()) || {};
    const out = [];
    Object.keys(storms).forEach(stormId => {
      const b = stormBills[stormId], s = storms[stormId];
      if (!b || !Array.isArray(b.lines)) return;
      b.lines.forEach(l => {
        if (!l || !l.accountId || !(count(l.totalCents) > 0)) return;
        const pass = count(l.pass) || 1;
        const stop = YDBilling.stopIdOf(l.accountId, pass);
        const st = (stopsOf[stormId] || {})[stop] || {};
        const arrived = l.arrivedAt || st.arrivedAt || '';
        const at = arrived || l.departedAt || st.departedAt || s.startedAt || s.closedAt || '';
        // Sent the old way, storm by storm (quickbooks.js before 30 Nov
        // 2026, or the CSV): already billed.
        const old = (b.quickbooks || {})[l.accountId] || (b.invoiceNos || {})[l.accountId];
        out.push({ key: stormId + '|' + stop, storm: stormId, stop: stop, accountId: l.accountId, pass: pass, line: l,
                   at: at, arrived: !!arrived, left: l.departedAt || st.departedAt || '', day: ymdOf(at),
                   cents: count(l.totalCents), crew: s.crewSize || 1, old: !!old });
      });
    });
    return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  // What is to bill now: per customer, the visits due (up to the day before
  // the latest bill day) and the ones since, for QuickBooks and for their own
  // website apart.
  function plan() {
    const t = today(), due = dueThrough(t);
    const billed = billedIndex();
    const groups = {};
    allVisits().forEach(v => {
      if (billed[v.key] || v.old) return;
      const g = groups[v.accountId] = groups[v.accountId] || { id: v.accountId, name: nameOf(v.accountId), ready: [], later: [] };
      (due && (!v.day || v.day <= due) ? g.ready : g.later).push(v);
    });
    const list = Object.keys(groups).map(k => groups[k]).sort((a, b) => a.name.localeCompare(b.name));
    return { today: t, due: due, next: nextBillDay(t),
             qb: list.filter(g => !onSite(g.id)), site: list.filter(g => onSite(g.id)) };
  }
  const centsOf = list => list.reduce((t, v) => t + v.cents, 0);

  // ------------------------------------------------------------ loading

  let loadTimer = 0, loading = false, loadAgain = false;
  function soon() {
    if (!authKey) { draw(); return; }
    clearTimeout(loadTimer);
    loadTimer = setTimeout(load, 150);
  }
  async function load() {
    if (loading) { loadAgain = true; return; }
    if (!authKey || !window.YDBilling || !window.YDDb) { draw(); return; }
    loading = true;
    const key = authKey;
    try {
      const ids = Object.keys(YDBilling.storms());
      const fresh = {};
      await Promise.all(ids.map(id => Promise.resolve(YDBilling.billingOf(id)).then(b => { if (b) fresh[id] = b; }, () => {})));
      if (key !== authKey) return;
      stormBills = fresh;
      // Lines from before 30 Nov 2026 carry no times: their stops do.
      const need = ids.filter(id => fresh[id] && (fresh[id].lines || []).some(l => l && !l.arrivedAt) && !stopsAsked[id]);
      await Promise.all(need.map(id => {
        stopsAsked[id] = true;
        return Promise.resolve(window.YDDb.list('storms/' + id + '/stops'))
          .then(s => { if (key === authKey) stopsOf[id] = s || {}; }, () => { delete stopsAsked[id]; });
      }));
      // Whose bills go on their own website: their prices' half says.
      const who = {};
      Object.keys(fresh).forEach(id => (fresh[id].lines || []).forEach(l => { if (l && l.accountId) who[l.accountId] = true; }));
      const ask = Object.keys(who).filter(id => !(window.YDSnow && YDSnow.pricing()[id]) && !pricingAsked[id]);
      if (ask.length && window.YDSnow && YDSnow.refreshPricing) {
        ask.forEach(id => { pricingAsked[id] = true; });
        await YDSnow.refreshPricing(ask);
      }
      if (changes() && window.YDQuickBooks && YDQuickBooks.readMap) await YDQuickBooks.readMap().catch(() => {});
    } finally {
      loading = false;
      if (key === authKey) draw();
      if (loadAgain) { loadAgain = false; soon(); }
    }
  }

  function start() {
    if (unsub || !window.YDDb) return;
    const key = authKey;
    Promise.resolve(window.YDDb.get('settings', 'snowBilling')).then(d => { if (key === authKey) { cfg = d || null; draw(); } }, () => {});
    unsub = window.YDDb.watch('snowBills', (changesList, meta) => {
      changesList.forEach(c => {
        if (c.type === 'removed') delete bills[c.id];
        else bills[c.id] = Object.assign({ id: c.id }, c.data);
      });
      if (!meta || !meta.fromCache) heard = true;
      draw();
      // The storm rows say where their visits stand (stormLine).
      clearTimeout(rowsTimer);
      rowsTimer = setTimeout(() => { if (window.YDBilling && YDBilling.render) YDBilling.render(); }, 200);
    });
    soon();
  }

  // ------------------------------------------------------------ drawing

  function visitRow(v, kind) {
    const l = v.line;
    const site = kind === 'site';
    const bits = [dayWords(v.day) || 'No date'];
    if (v.arrived) bits.push('arrived ' + timeWords(v.at));
    // A facilities company's website asks for the check-in and check-out times.
    if (site && v.left) bits.push('left ' + timeWords(v.left));
    if (v.pass > 1) bits.push('pass ' + v.pass);
    if (isTrip(l)) bits.push('already cleared — trip charge');
    else {
      if (l.saltOnly) bits.push('salt only');
      bits.push(count(l.inches) + '" of snow');
    }
    const parts = [];
    if (count(l.saltCents) > 0 && !l.saltOnly) parts.push('salt ' + money(l.saltCents));
    if (count(l.laborCents) > 0) parts.push('labor ' + money(l.laborCents));
    const ids = '\'' + sid(v.storm) + '\', \'' + sid(v.stop) + '\'';
    return '<div class="sb-visit">' +
      '<span class="sb-when">' + esc(bits.join(' · ')) + '</span>' +
      '<span class="sb-amt">' + money(v.cents) + (parts.length ? ' <small class="muted">incl. ' + esc(parts.join(', ')) + '</small>' : '') + '</span>' +
      (changes() ? '<span class="sb-visit-acts">' +
        (site ? '<button type="button" class="link-btn sb-off" onclick="sbSiteOne(' + ids + ')">✓ Entered</button>' : '') +
        '<button type="button" class="link-btn sb-off" onclick="sbLeaveOff(' + ids + ')">Don’t bill</button></span>' : '') +
    '</div>';
  }

  // The invoice as QuickBooks will get it, to read before it goes.
  function invoiceHtml(g, list) {
    let pl;
    try { pl = payloadFor(g.id, list, '', 'preview'); }
    catch (e) { return '<div class="sb-warn">' + esc(e.message) + '</div>'; }
    return '<details class="sb-inv"><summary>What the invoice will say</summary>' +
      pl.lines.map(x => '<div class="sb-inv-line"><span>' + esc(x.description) + '</span><span>' + money(Math.round(x.amount * 100)) + '</span></div>').join('') +
      '<div class="sb-inv-line sb-inv-memo"><span>' + esc(pl.memo) + '</span><b>' + money(centsOf(list)) + '</b></div>' +
    '</details>';
  }

  function matched(id) {
    const m = (window.YDQuickBooks && YDQuickBooks.map()) || {};
    return !!((m.customers || {})[id] || (accounts()[id] || {}).customerId);
  }

  function acctHtml(g, list, kind) {
    const site = kind === 'site';
    return '<div class="sb-acct">' +
      '<div class="sb-acct-head"><b>' + esc(g.name) + '</b><span>' + visitWords(list) + ' · <b>' + money(centsOf(list)) + '</b></span></div>' +
      (site ? '<div class="hint">Billed on ' + esc(siteName(g.id) || 'their own website') + ' — not in QuickBooks. Enter these there, then tick them off.</div>'
        : !matched(g.id) && changes() ? '<div class="sb-warn">⚠️ Not matched to a QuickBooks customer yet, so it isn’t sent — ' +
          '<button type="button" class="link-btn" onclick="openQuickBooks()">match it on the QuickBooks screen</button></div>'
        : noEmail(g.id) ? '<div class="sb-warn">⚠️ No email for them in QuickBooks: the invoice is made but not emailed. Add their email in QuickBooks first.</div>' : '') +
      list.map(v => visitRow(v, kind)).join('') +
      (!site ? invoiceHtml(g, list) : '') +
      (changes() && kind === 'later' ? '<div class="sb-acts"><button type="button" class="btn btn-sm" onclick="sbSendNow(\'' + sid(g.id) + '\')"' +
          (sending ? ' disabled' : '') + '>Send it now</button></div>' : '') +
      (changes() && site ? '<div class="sb-acts"><button type="button" class="btn btn-sm btn-filled" onclick="sbSiteDone(\'' + sid(g.id) + '\')">✓ Entered on their website</button></div>' : '') +
    '</div>';
  }

  function billLine(b) {
    const who = esc(nameOf(b.accountId));
    const when = b.at ? shortDay(ymdOf(b.at)) : '';
    if (b.how === 'off') {
      const v = (b.visits || [])[0] || {};
      return '<div class="sb-hist"><span>' + who + ' · ' + esc(dayWords(v.day) || '') + ' · ' + money(b.totalCents) +
        (b.note ? ' <small class="muted">— ' + esc(b.note) + '</small>' : '') + '</span>' +
        (changes() ? '<button type="button" class="link-btn" onclick="sbPutBack(\'' + sid(b.id) + '\')">Bill it after all</button>' : '') + '</div>';
    }
    if (b.how === 'site') {
      return '<div class="sb-hist"><span>' + who + ' · ' + plural((b.visits || []).length, 'visit') + ' · ' + money(b.totalCents) +
        ' <small class="muted">— entered on ' + esc(b.site || 'their website') + ' ' + esc(when) + '</small></span>' +
        (changes() ? '<button type="button" class="link-btn" onclick="sbPutBack(\'' + sid(b.id) + '\')">Take back</button>' : '') + '</div>';
    }
    const q = b.qb || {};
    const stale = b.status === 'sending' && Date.now() - Date.parse(b.at || 0) > STALE_MS;
    const failed = b.status === 'failed' || stale;
    let state;
    if (b.status === 'made') {
      state = 'Invoice ' + (q.number ? '#' + esc(q.number) : '') + (q.emailedTo
        ? ' · emailed to ' + esc(q.emailedTo) + (q.emailedAt ? ' ' + esc(shortDay(ymdOf(q.emailedAt))) : '')
        : ' · <span class="sb-bad">not emailed: ' + esc(q.emailError || 'no email address') + '</span>' +
          (qbLink(q.id) ? ' — <a href="' + qbLink(q.id) + '" target="_blank" rel="noopener">open it in QuickBooks</a>, add their email, press Send' : ''));
    } else if (failed) {
      state = '<span class="sb-bad">Didn’t reach QuickBooks' + (b.error ? ': ' + esc(b.error) : '') + '</span>';
    } else {
      state = 'Sending…';
    }
    return '<div class="sb-hist"><span>' + who + ' · ' + plural((b.visits || []).length, 'visit') + ' · ' + money(b.totalCents) +
        ' <small class="muted">— ' + esc(when) + '</small><br><small>' + state + '</small></span>' +
      (failed && changes() ? '<span class="sb-hist-acts">' + (fixedSince(b)
          ? '<small>A visit on it was fixed since: take it back and send again.</small>'
          : '<button type="button" class="btn btn-sm" onclick="sbRetry(\'' + sid(b.id) + '\')"' + (sending ? ' disabled' : '') + '>Try again</button>') +
        '<button type="button" class="link-btn" onclick="sbTakeBack(\'' + sid(b.id) + '\')">Take it back</button></span>' : '') +
    '</div>';
  }

  // The invoice in QuickBooks (the server's QB_APP addresses).
  function qbLink(id) {
    if (!/^\d+$/.test(String(id || ''))) return '';
    const st = (window.YDQuickBooks && YDQuickBooks.state()) || {};
    return (st.env === 'sandbox' ? 'https://app.sandbox.qbo.intuit.com' : 'https://qbo.intuit.com') + '/app/invoice?txnId=' + id;
  }
  // QuickBooks' customer list (loaded once the QuickBooks screen or a send
  // has asked for it) says they have no email: their invoice can't go.
  function noEmail(id) {
    const list = window.YDQuickBooks && YDQuickBooks.customers ? YDQuickBooks.customers() : [];
    if (!list || !list.length) return false;
    const qid = String((((YDQuickBooks.map() || {}).customers) || {})[id] || '');
    const c = qid && list.find(x => String(x.id) === qid);
    return !!(c && !String(c.email || '').trim());
  }
  // Who can go now: matched to a QuickBooks customer.
  const sendable = g => matched(g.id);

  function badgeWords(p) {
    if (!heard) return 'Checking…';
    const due = p.qb.filter(g => g.ready.length && sendable(g));
    if (due.length) return money(due.reduce((t, g) => t + centsOf(g.ready), 0)) + ' to send';
    if (p.qb.some(g => g.ready.length)) return 'Not matched yet';
    const sites = p.site.filter(g => g.ready.length);
    if (sites.length) return plural(sites.length, 'to enter', 'to enter');
    return 'Next ' + shortDay(p.next);
  }

  function draw() {
    const sec = el('snowBillsSection'), wrap = el('snowBillsWrap'), badge = el('snowBillsBadge');
    if (!sec || !wrap) return;
    const storms = (window.YDBilling && YDBilling.storms()) || {};
    const show = !!authKey && can('billing', 'see') && (Object.keys(storms).length > 0 || Object.keys(bills).length > 0);
    sec.hidden = !show;
    if (!show) { wrap.innerHTML = ''; if (badge) badge.textContent = ''; return; }
    const p = plan();
    if (badge) badge.textContent = badgeWords(p);

    const due = p.qb.filter(g => g.ready.length);
    const later = p.qb.filter(g => g.later.length);
    const site = p.site.filter(g => g.ready.length || g.later.length);
    const connected = !!(window.YDQuickBooks && YDQuickBooks.connected());
    // The button counts only who can go: one not matched yet waits.
    const goes = due.filter(sendable), waits = due.filter(g => !sendable(g));
    const dueCents = goes.reduce((t, g) => t + centsOf(g.ready), 0);

    const cycle = '<div class="sb-cycle">Every other ' + esc(weekday()) + ', each customer gets one bill for their visits in the two weeks before it, ' +
      'emailed from QuickBooks and due that day. Next bill day: <b>' + esc(dayWords(p.next, { year: 'numeric' })) + '</b>' +
      (p.next === p.today ? ' (today)' : '') + '.' +
      (changes() ? '<div class="sb-move"><span class="muted">Move the bill day:</span> ' +
        '<button type="button" class="btn btn-sm" onclick="sbMoveDay(-7)">A week earlier</button>' +
        '<button type="button" class="btn btn-sm" onclick="sbMoveDay(7)">A week later</button></div>' : '') +
      '<div class="sb-trip">A property already cleared when the crew got there (they didn’t call it off a day ahead) gets a <b>' +
        esc(money(tripOf(cfg))) + '</b> trip charge on its bill, unless its account is set to no trip charge. Storms already closed keep the charge they had.' +
        (changes() ? ' <button type="button" class="btn btn-sm" onclick="sbTripCharge()">Change it</button>' : '') + '</div>' +
      '</div>';

    const ready = due.length
      ? '<div class="sb-block"><div class="sb-block-head">Ready to send — visits through ' + esc(dayWords(p.due)) + '</div>' +
          due.map(g => acctHtml(g, g.ready, 'ready')).join('') +
          (changes() ? (connected
            ? (goes.length ? '<button type="button" class="btn btn-filled clock-big sb-send" onclick="sbSendDue()"' + (sending || !heard ? ' disabled' : '') + '>' +
                (sending ? 'Sending…' : !heard ? 'Checking what has been billed…' : 'Send ' + plural(goes.length, 'bill') + ' — ' + money(dueCents)) + '</button>' : '') +
              '<div class="hint">' + (goes.length ? 'Each customer gets one QuickBooks invoice for the visits above, emailed to the address QuickBooks has for them, due today.' : '') +
                (waits.length ? ' ' + esc(waits.map(g => g.name).join(', ')) + (waits.length === 1 ? ' waits' : ' wait') + ' until matched to a QuickBooks customer.' : '') + '</div>'
            : '<div class="sb-warn">QuickBooks isn’t connected, so these can’t be sent yet. ' +
                '<button type="button" class="btn btn-sm" onclick="openQuickBooks()">Open QuickBooks</button></div>') : '') +
        '</div>'
      : '<p class="empty-msg">' + (!heard ? 'Checking what has been billed…'
          : 'Nothing due to bill' + (p.next === p.today ? ' today' : ' until ' + esc(dayWords(p.next)))) + '.</p>';

    const coming = later.length
      ? '<div class="sb-block"><div class="sb-block-head">On the next bill — ' + esc(dayWords(p.next === p.today ? addDays(p.today, EVERY) : p.next)) + '</div>' +
          later.map(g => acctHtml(g, g.later, 'later')).join('') + '</div>' : '';

    const own = site.length
      ? '<div class="sb-block"><div class="sb-block-head">Billed on their own website</div>' +
          site.map(g => acctHtml(g, g.ready.concat(g.later), 'site')).join('') + '</div>' : '';

    const all = Object.keys(bills).map(k => bills[k]);
    const sent = all.filter(b => b.how === 'qb').sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const problems = sent.filter(b => b.status === 'failed' || (b.status === 'sending' && Date.now() - Date.parse(b.at || 0) > STALE_MS) ||
      (b.status === 'made' && b.qb && !b.qb.emailedTo));
    const offs = all.filter(b => b.how === 'off');
    const sites = all.filter(b => b.how === 'site').sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const fold = (title, rows, open) => rows.length
      ? '<details class="sb-fold"' + (open ? ' open' : '') + '><summary>' + title + '</summary>' + rows.join('') + '</details>' : '';
    const history =
      (problems.length ? '<div class="sb-block"><div class="sb-block-head sb-bad">Didn’t go through</div>' + problems.map(billLine).join('') + '</div>' : '') +
      fold('Sent bills (' + sent.length + ')', sent.slice(0, SHOWN).map(billLine)) +
      fold('Entered on their website (' + sites.length + ')', sites.slice(0, SHOWN).map(billLine)) +
      fold('Not billed (' + offs.length + ' · ' + money(offs.reduce((t, b) => t + count(b.totalCents), 0)) + ')', offs.map(billLine));

    wrap.innerHTML = cycle + ready + coming + own + history;
  }

  // ------------------------------------------------------------ the bill itself

  // The invoice's lines: per visit its plowing (the day, the time the crew
  // got there, the depth) and its labor, then the salt put together with
  // each salting's day (billing.js saltGroups). Amounts in dollars; the
  // whole must come to the visits' own total, or nothing is sent.
  function payloadFor(accountId, visits, through, billId) {
    const items = ((window.YDQuickBooks && YDQuickBooks.map()) || {}).items || {};
    const lines = [];
    const vOf = new Map();
    visits.forEach(v => {
      const l = v.line;
      vOf.set(l, v);
      const when = dayWords(v.day, { year: 'numeric' }) + (v.arrived ? ' — arrived ' + timeWords(v.at) : '');
      const pass = v.pass > 1 ? ' (pass ' + v.pass + ')' : '';
      const whole = count(l.totalCents) / 100;
      // Already cleared when the crew got there: the trip charge, with when.
      if (isTrip(l)) {
        lines.push({ description: 'Trip charge ' + dayWords(v.day, { year: 'numeric' }) +
                       (v.arrived ? ' — our crew arrived ' + timeWords(v.at) + ' and it was already cleared' : ' — already cleared when our crew arrived'),
                     qty: 1, rate: whole, amount: whole, itemId: items.trip || items.plow || '' });
        return;
      }
      // A salt-only visit: one line, the salt being the whole of it.
      if (l.saltOnly) {
        const lb = count(l.saltLbs) > 0 ? ' — ' + count(l.saltLbs).toLocaleString('en-US') + ' lb' : '';
        lines.push({ description: 'Salt-only visit ' + when + pass + (count(l.inches) > 0 ? ' — ' + count(l.inches) + '" of snow' : '') + lb,
                     qty: 1, rate: whole, amount: whole, itemId: items.salt || '' });
        return;
      }
      const plow = count(l.plowCents) > 0;
      if (plow) {
        lines.push({ description: 'Snow removal ' + when + pass + ' — ' + count(l.inches) + '" of snow',
                     qty: 1, rate: l.plowCents / 100, amount: l.plowCents / 100, itemId: items.plow || '' });
      }
      if (count(l.laborCents) > 0) {
        // Man-hours at the rate stored when the storm closed (billing.js).
        const hours = l.manHours != null ? count(l.manHours) : Math.round((count(l.minutes) / 60) * v.crew * 100) / 100;
        const rateCents = l.laborRateCents != null ? l.laborRateCents : (hours ? Math.round(l.laborCents / hours) : 0);
        lines.push({ description: 'Labor ' + (plow ? shortDay(v.day) : when + pass) + ' — ' + count(l.minutes) + ' min on site, ' + v.crew + ' crew',
                     qty: hours, rate: rateCents / 100, amount: l.laborCents / 100, itemId: items.labor || '' });
      }
    });
    const label = l => {
      const v = vOf.get(l) || {};
      const alone = !(count(l.plowCents) > 0) && !(count(l.laborCents) > 0);
      return shortDay(v.day) + (v.pass > 1 ? ' pass ' + v.pass : '') + (alone && v.arrived ? ' ' + timeWords(v.at) : '');
    };
    YDBilling.saltGroups(visits.map(v => v.line).filter(l => !isTrip(l) && !l.saltOnly), label).forEach(g => {
      lines.push({ description: g.words, qty: g.n, rate: g.cents / 100, amount: Math.round(g.cents * g.n) / 100, itemId: items.salt || '' });
    });
    const want = centsOf(visits);
    const got = lines.reduce((t, x) => t + Math.round(x.amount * 100), 0);
    if (Math.abs(got - want) > 1) {
      throw new Error(nameOf(accountId) + '’s lines come to ' + money(got) + ', not the visits’ ' + money(want) + ' — check their storms');
    }
    const first = visits[0].day, last = visits[visits.length - 1].day;
    const span = first === last ? dayWords(last, { year: 'numeric', weekday: undefined })
      : shortDay(first) + ' – ' + dayWords(last, { year: 'numeric', weekday: undefined });
    const t = today();
    const what = visitWords(visits);
    return {
      customerId: String(((YDQuickBooks.map().customers) || {})[accountId] || ''),
      txnDate: t, dueDate: t,
      memo: 'Snow removal: ' + what + (span ? ', ' + span : '') + '. Thank you!',
      privateNote: 'Raised from YD Job Hub, snow bill ' + billId,
      lines: lines,
      // The same bill always sends the same key: a lost answer pressed
      // again gets back the invoice QuickBooks already made.
      requestKey: billId,
    };
  }

  // The visits as they stand on the server now: another device may have
  // fixed one since this screen was drawn (billing.js fixVisit). Ones fixed
  // away (a $0 line is taken off the bill) drop out.
  async function freshVisits(visits) {
    const ids = Array.from(new Set(visits.map(v => v.storm)));
    const got = {};
    await Promise.all(ids.map(id => window.YDDb.getFresh('storms/' + id + '/private', 'billing').then(b => { got[id] = b; })));
    const out = [];
    visits.forEach(v => {
      const b = got[v.storm];
      const l = b && Array.isArray(b.lines)
        ? b.lines.find(x => x && x.accountId === v.accountId && (count(x.pass) || 1) === v.pass) : null;
      if (l && count(l.totalCents) > 0) out.push(Object.assign({}, v, { line: l, cents: count(l.totalCents) }));
    });
    return out;
  }

  function me() {
    const u = (window.YDAuth && YDAuth.user) || {};
    const rec = window.YDRemind && YDRemind.me ? (YDRemind.me() || {}) : {};
    return { uid: u.uid || '', name: rec.name || u.displayName || u.email || '' };
  }
  const visitRecs = visits => visits.map(v => ({ storm: v.storm, stop: v.stop, day: v.day || '', at: v.at || '', cents: v.cents }));
  const ledgerId = accountId => 'sa_' + sid(accountId);
  // The customer's record says these visits are held by `billId` (or let go:
  // null). Merged: only these keys change.
  function hold(accountId, visits, billId) {
    const held = {};
    (visits || []).forEach(v => { if (v && v.storm && v.stop) held[v.storm + '|' + v.stop] = billId; });
    if (!Object.keys(held).length) return Promise.resolve();
    return Promise.resolve(window.YDDb.put('snowBills', ledgerId(accountId), { accountId: accountId, held: held, updatedAt: new Date().toISOString() }));
  }

  // A new bill's id: the customer and the day it runs to, and a number on
  // the end when that one is taken (a visit approved late, after its bill).
  function newBillId(accountId, through) {
    const base = 'sb_' + sid(accountId) + '_' + through;
    let id = base, n = 1;
    while (bills[id]) { n++; id = base + '_' + n; }
    return id;
  }

  // Sends one customer's bill: claims its id on the server first (so two
  // devices can't both send it), asks QuickBooks to make and email it, and
  // writes down what came back. {ok, number, emailedTo, emailError} or
  // {skipped} or {error, stop}.
  async function sendOne(accountId, visits, through) {
    let list;
    try { list = await freshVisits(visits); } catch (e) { return { error: 'needs a signal', stop: true }; }
    if (!list.length) return { skipped: true };
    const id = newBillId(accountId, through);
    const who = me(), at = new Date().toISOString();
    let payload;
    try { payload = payloadFor(accountId, list, through, id); } catch (e) { return { error: e.message }; }
    let taken = false;
    try {
      await window.YDDb.transact([['snowBills', id], ['snowBills', ledgerId(accountId)]], ([cur, led]) => {
        const held = (led && led.held) || {};
        taken = !!cur || list.some(v => held[v.key]);
        if (taken) return [null, null];
        const mine = {};
        list.forEach(v => { mine[v.key] = id; });
        return [{ accountId: accountId, how: 'qb', through: through, visits: visitRecs(list), totalCents: centsOf(list),
                  send: payload, status: 'sending', at: at, by: who.uid, byName: who.name, qb: null, error: null },
                { accountId: accountId, held: mine, updatedAt: at }];
      });
    } catch (e) {
      return { error: e && e.code === 'permission-denied' ? 'not allowed' : 'needs a signal', stop: true };
    }
    if (taken) return { skipped: true };
    bills[id] = { id: id, accountId: accountId, how: 'qb', through: through, visits: visitRecs(list), totalCents: centsOf(list),
                  send: payload, status: 'sending', at: at };
    return ask(id, payload);
  }

  async function ask(id, payload) {
    try {
      const res = await YDQuickBooks.ask('/qb/invoice', Object.assign({}, payload, { email: true }));
      const qb = { id: String(res.id || ''), number: String(res.docNumber || ''), emailedTo: res.emailedTo || '',
                   emailedAt: res.emailedAt || '', emailError: res.emailError || '' };
      write(id, { status: 'made', qb: qb, error: null, madeAt: new Date().toISOString() });
      return { ok: true, number: qb.number, emailedTo: qb.emailedTo, emailError: qb.emailError };
    } catch (e) {
      write(id, { status: 'failed', error: String((e && e.message) || e) });
      if (e && e.reconnect) { YDQuickBooks.lostConnection(e); return { error: e.message, stop: true }; }
      return { error: String((e && e.message) || e) };
    }
  }

  // Not awaited: the write lands on this device at once and reaches the
  // server when it can. The record in memory follows straight away.
  function write(id, patch) {
    bills[id] = Object.assign({}, bills[id] || { id: id }, patch);
    Promise.resolve(window.YDDb.put('snowBills', id, Object.assign({}, patch, { updatedAt: new Date().toISOString() })))
      .catch(e => { console.warn('[snowbills] not saved:', (e && e.code) || e); toast('A snow bill’s record was not saved — ' + ((e && e.code) || e)); });
    draw();
  }

  async function sendMany(list, opts) {
    if (!changes() || sending || !list.length) return;
    if (!heard) { toast('Still checking what has been billed — try again in a moment, with a signal'); return; }
    if (!window.YDQuickBooks || !(await YDQuickBooks.readyToSend())) { if (typeof openQuickBooks === 'function') openQuickBooks(); return; }
    const m = YDQuickBooks.map() || {};
    const missing = list.filter(x => !(m.customers || {})[x.g.id]);
    list = list.filter(x => (m.customers || {})[x.g.id]);
    if (!list.length) {
      toast(missing.map(x => x.g.name).join(', ') + (missing.length === 1 ? ' is' : ' are') + ' not matched to a QuickBooks customer yet', 6000);
      if (typeof openQuickBooks === 'function') openQuickBooks();
      return;
    }
    const total = list.reduce((t, x) => t + centsOf(x.visits), 0);
    const st = YDQuickBooks.state() || {};
    const mute = list.filter(x => noEmail(x.g.id));
    if (!(await ydConfirm('Each customer gets one invoice from QuickBooks for the visits listed, emailed to the address QuickBooks has for them, ' +
        'due today.' + (opts && opts.now ? ' This bills them now, apart from the usual bill day.' : '') +
        (mute.length ? '\n\nNo email in QuickBooks for ' + mute.map(x => x.g.name).join(', ') + ': made, but not emailed until you add one there.' : '') +
        (missing.length ? '\n\nNot matched to a QuickBooks customer, so left for now: ' + missing.map(x => x.g.name).join(', ') + '.' : '') +
        (st.env === 'sandbox' ? '\n\nThis is the practice company.' : ''),
        { title: 'Send ' + plural(list.length, 'snow bill') + ' — ' + money(total) + '?', ok: 'Send ' + (list.length === 1 ? 'it' : 'them') }))) return;
    sending = true; draw();
    let made = 0, mailed = 0, skipped = 0;
    const trouble = [];
    try {
      for (const x of list) {
        const r = await sendOne(x.g.id, x.visits, x.through);
        if (r.ok) { made++; if (r.emailedTo) mailed++; else trouble.push(x.g.name + ': made, not emailed — ' + (r.emailError || 'no email')); }
        else if (r.skipped) skipped++;
        else trouble.push(x.g.name + ': ' + r.error);
        if (r.stop) break;
      }
    } finally { sending = false; draw(); }
    const said = (made ? plural(made, 'bill') + ' made' + (mailed === made ? ' and emailed' : ', ' + mailed + ' emailed') : 'No bills made') +
      (skipped ? ' · ' + skipped + ' already being sent' : '') +
      (trouble.length ? '. ' + trouble.slice(0, 3).join(' · ') + (trouble.length > 3 ? ' …' : '') : '');
    toast(said, trouble.length ? 10000 : 4000);
  }

  // ------------------------------------------------------------ buttons

  window.sbSendDue = function () {
    const p = plan();
    return sendMany(p.qb.filter(g => g.ready.length).map(g => ({ g: g, visits: g.ready, through: p.due })));
  };
  window.sbSendNow = function (accountId) {
    const p = plan();
    const g = p.qb.find(x => x.id === accountId);
    if (!g) return;
    return sendMany([{ g: g, visits: g.ready.concat(g.later), through: p.today }], { now: true });
  };

  // A bill that didn't reach QuickBooks: sent again exactly as it was, so a
  // first try that did make it is answered with that invoice, not a second.
  // A visit on the bill fixed after the bill was made (billing.js fixVisit):
  // sent as it is, the old figure would go -- so it must be taken back.
  function fixedSince(b) {
    const t = Date.parse(b.at || '') || 0;
    return (b.visits || []).some(v => {
      const bill = stormBills[v.storm];
      const l = bill && Array.isArray(bill.lines) ? bill.lines.find(x => x && YDBilling.stopIdOf(x.accountId, count(x.pass) || 1) === v.stop) : null;
      return !l || (l.fixedAt && Date.parse(l.fixedAt) > t);
    });
  }

  window.sbRetry = async function (id) {
    const b = bills[id];
    if (!changes() || sending || !b || b.how !== 'qb' || !b.send) return;
    if (fixedSince(b)) { toast('A visit on it was fixed since — take it back, then send it again, so the fixed figure goes', 7000); return; }
    if (!window.YDQuickBooks || !(await YDQuickBooks.readyToSend())) { if (typeof openQuickBooks === 'function') openQuickBooks(); return; }
    let go = false;
    const at = new Date().toISOString();
    try {
      await window.YDDb.transact([['snowBills', id]], ([cur]) => {
        go = false;
        if (!cur || cur.status === 'made') return [null];
        if (cur.status === 'sending' && Date.now() - Date.parse(cur.at || 0) < STALE_MS) return [null];
        go = true;
        return [{ status: 'sending', at: at, error: null }];
      });
    } catch (e) { toast('Needs a signal — try again with one'); return; }
    if (!go) { toast('That bill is already sent, or being sent'); return; }
    bills[id] = Object.assign({}, b, { status: 'sending', at: at, error: null });
    sending = true; draw();
    let r;
    try { r = await ask(id, b.send); } finally { sending = false; draw(); }
    toast(r.ok ? 'Bill made' + (r.number ? ' — invoice #' + r.number : '') + (r.emailedTo ? ', emailed to ' + r.emailedTo : ', not emailed: ' + (r.emailError || 'no email'))
      : 'Still didn’t go: ' + r.error, 8000);
  };

  // Its visits go back to be billed again, worked out afresh (a visit fixed
  // since goes at the fixed figure).
  window.sbTakeBack = async function (id) {
    const b = bills[id];
    if (!changes() || !b || b.how !== 'qb' || b.status === 'made') return;
    if (!(await ydConfirm('Its visits go back to be billed again. If it did reach QuickBooks after all, delete it there first, or the customer is billed twice.',
        { title: 'Take back ' + nameOf(b.accountId) + '’s bill?', ok: 'Take it back', danger: true }))) return;
    remove(id, 'Taken back — its visits are waiting to be billed');
  };

  window.sbLeaveOff = async function (stormId, stopId) {
    if (!changes()) return;
    const v = allVisits().find(x => x.storm === stormId && x.stop === stopId);
    if (!v || billedIndex()[v.key]) return;
    const note = await ydPrompt('A test, a favour, already paid some other way…', '',
      { title: 'Don’t bill ' + nameOf(v.accountId) + '’s visit of ' + dayWords(v.day) + '?', ok: 'Don’t bill it', placeholder: 'Why (optional)' });
    if (note === null || note === undefined) return;
    const id = 'so_' + sid(stormId) + '_' + sid(stopId);
    const who = me();
    write(id, { accountId: v.accountId, how: 'off', visits: visitRecs([v]), totalCents: v.cents, note: String(note).trim().slice(0, 300),
                at: new Date().toISOString(), by: who.uid, byName: who.name });
    hold(v.accountId, [v], id).catch(() => {});
    if (typeof showUndo === 'function') showUndo('Not billed — under “Not billed” below', () => remove(id));
  };
  window.sbPutBack = function (id) {
    const b = bills[id];
    if (!changes() || !b || (b.how !== 'off' && b.how !== 'site')) return;
    remove(id, b.how === 'off' ? 'It goes on their next bill' : 'Taken back — those visits are listed to enter again');
  };

  window.sbSiteDone = async function (accountId) {
    if (!changes()) return;
    const p = plan();
    const g = p.site.find(x => x.id === accountId);
    if (!g) return;
    const visits = g.ready.concat(g.later);
    if (!(await ydConfirm(plural(visits.length, 'visit') + ', ' + money(centsOf(visits)) + '. They come off this list; nothing goes to QuickBooks.',
        { title: 'Entered on ' + (siteName(accountId) || 'their website') + '?', ok: 'Yes, entered' }))) return;
    const id = 'ss_' + sid(accountId) + '_' + Date.now().toString(36);
    const who = me();
    write(id, { accountId: accountId, how: 'site', site: siteName(accountId), visits: visitRecs(visits), totalCents: centsOf(visits),
                at: new Date().toISOString(), by: who.uid, byName: who.name });
    hold(accountId, visits, id).catch(() => {});
    if (typeof showUndo === 'function') showUndo('Marked as entered on their website', () => remove(id));
  };

  window.sbSiteOne = async function (stormId, stopId) {
    if (!changes()) return;
    const v = allVisits().find(x => x.storm === stormId && x.stop === stopId);
    if (!v || billedIndex()[v.key] || !onSite(v.accountId)) return;
    const id = 'ss_' + sid(v.accountId) + '_' + Date.now().toString(36);
    const who = me();
    write(id, { accountId: v.accountId, how: 'site', site: siteName(v.accountId), visits: visitRecs([v]), totalCents: v.cents,
                at: new Date().toISOString(), by: who.uid, byName: who.name });
    hold(v.accountId, [v], id).catch(() => {});
    if (typeof showUndo === 'function') showUndo('Marked as entered on their website', () => remove(id));
  };

  function remove(id, said) {
    const was = bills[id];
    delete bills[id];
    draw();
    // The customer's record lets its visits go first: a bill left behind
    // (the remove refused) still holds them on screen, so nothing doubles.
    if (was && was.accountId && Array.isArray(was.visits)) hold(was.accountId, was.visits, null).catch(() => {});
    Promise.resolve(window.YDDb.remove('snowBills', id))
      .then(() => { if (said) toast(said); })
      .catch(e => { if (was) bills[id] = was; draw(); toast('Not changed — ' + ((e && e.code) || e)); });
  }

  // The whole cycle a week either way.
  window.sbMoveDay = function (n) {
    if (!changes()) return;
    const first = addDays(firstDay(), n);
    cfg = Object.assign({}, cfg || {}, { first: first, every: EVERY });
    Promise.resolve(window.YDDb.put('settings', 'snowBilling', { first: first, every: EVERY, updatedAt: new Date().toISOString(), updatedBy: me().uid }))
      .catch(e => toast('The bill day was not saved — ' + ((e && e.code) || e)));
    draw();
    const through = dueThrough(today());
    toast('Next bill day: ' + dayWords(nextBillDay(today()), { year: 'numeric' }) +
      (through ? ' — visits through ' + dayWords(through) + ' are due now' : ' — nothing is due until then'), 6000);
  };

  // The trip charge, for storms closed from now on (a storm already closed
  // keeps the charge it was closed with).
  window.sbTripCharge = async function () {
    if (!changes()) return;
    const typed = await ydPrompt('For storms closed from now on. 0 for no trip charge.', (tripOf(cfg) / 100).toFixed(2),
      { title: 'Trip charge when a property is already cleared', placeholder: '50.00', ok: 'Save' });
    if (typed === null) return;
    const n = parseFloat(String(typed).replace(/[$,\s]/g, ''));
    if (!isFinite(n) || n < 0 || n > 1000) { toast('Put in a dollar amount, like 50'); return; }
    const c = Math.round(n * 100);
    cfg = Object.assign({}, cfg || {}, { tripCents: c });
    Promise.resolve(window.YDDb.put('settings', 'snowBilling', { tripCents: c, updatedAt: new Date().toISOString(), updatedBy: me().uid }))
      .catch(e => toast('The trip charge was not saved — ' + ((e && e.code) || e)));
    draw();
    toast(c ? 'Trip charge: ' + money(c) + ' — on storms closed from now on' : 'No trip charge on storms closed from now on', 5000);
  };

  window.openSnowBills = function () {
    if (typeof switchTab === 'function') switchTab('snow');
    if (window.YDParts) YDParts.show('snow', 'bills');
    const s = el('snowBillsSection');
    if (s && s.scrollIntoView) setTimeout(() => s.scrollIntoView({ block: 'start' }), 60);
  };

  // ------------------------------------------------------------ for others

  // A storm's row (billing.js): where its visits stand.
  function stormLine(stormId, b) {
    if (!heard || !b || !Array.isArray(b.lines) || !window.YDBilling) return '';
    const billed = billedIndex();
    // From the storm's own bill (the one billing.js is drawing), not this
    // file's copy, which may not be read yet.
    const mine = b.lines.filter(l => l && l.accountId && count(l.totalCents) > 0);
    if (!mine.length) return '';
    const holder = l => billed[stormId + '|' + YDBilling.stopIdOf(l.accountId, count(l.pass) || 1)];
    const done = mine.filter(l => holder(l) || (b.quickbooks || {})[l.accountId] || (b.invoiceNos || {})[l.accountId]).length;
    // A visit left off isn't billed: said apart.
    const off = mine.filter(l => { const h = bills[holder(l)]; return h && h.how === 'off'; }).length;
    const words = done === mine.length ? (off ? '✓ Nothing left to bill — ' + plural(off, 'visit') + ' not billed' : '✓ All billed')
      : done ? done + ' of ' + mine.length + ' visits billed — the rest go on ' + dayWords(nextBillDay(today()))
      : 'Not billed yet — goes on the bill of ' + dayWords(nextBillDay(today()));
    return '<div class="storm-row-sub">🧾 ' + esc(words) + '</div>';
  }

  const billOf = (stormId, stopId) => billedIndex()[stormId + '|' + stopId] || null;
  // What a fixed visit means for its bill (billing.js fixedWords).
  function billWords(stormId, stopId) {
    const b = bills[billOf(stormId, stopId)];
    if (!b) return '';
    if (b.how === 'site') return 'it was entered on ' + (b.site || 'their website') + ': change it there too';
    if (b.how !== 'qb') return '';
    if (b.status === 'made') return 'it is on QuickBooks invoice ' + (b.qb && b.qb.number ? '#' + b.qb.number : '') + ': change that invoice in QuickBooks too';
    return 'it is on a snow bill that hasn’t reached QuickBooks — take that bill back on Snow → Bills and send it again, so the fixed figure goes';
  }

  // For Home: what is due to send, and customers to enter on their website.
  function due() {
    if (!authKey || !changes() || !heard) return null;
    const p = plan();
    const all = p.qb.filter(g => g.ready.length), site = p.site.filter(g => g.ready.length);
    if (!all.length && !site.length) return null;
    const qb = all.filter(sendable);
    return { n: qb.length, cents: qb.reduce((t, g) => t + centsOf(g.ready), 0), waiting: all.length - qb.length, through: p.due,
             throughWords: dayWords(p.due), site: site.map(g => ({ name: g.name, n: g.ready.length, where: siteName(g.id) })) };
  }

  window.YDSnowBills = { soon: soon, draw: draw, due: due, stormLine: stormLine, billOf: billOf, billWords: billWords,
                         timeWords: timeWords, plan: plan, tripCents: tripCents };

  // Redrawn as the storms, their bills, the accounts and QuickBooks change.
  document.addEventListener('yd-billing-changed', soon);
  document.addEventListener('yd-snow-accounts', soon);
  document.addEventListener('yd-qb-status', draw);
  // The day turns over with the app open: a bill day starts.
  setInterval(() => { if (authKey) draw(); }, 10 * 60 * 1000);

  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    const key = a.mode === 'cloud' && a.user && can('billing', 'see') ? (a.key || a.user.uid) : null;
    if (key !== authKey) {
      if (unsub) { try { unsub(); } catch (err) { /* already gone */ } unsub = null; }
      bills = {}; heard = false; stormBills = {}; stopsOf = {}; stopsAsked = {}; pricingAsked = {}; cfg = null; sending = false;
      authKey = key;
    }
    if (key) start(); else draw();
  });
})();

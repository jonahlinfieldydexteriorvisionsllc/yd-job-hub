// A storm, start to finish.
//
// This is the part used one-handed, in a truck, in the dark, with gloves on.
// Every decision below bends toward that: big targets, the next stop obvious,
// nothing that needs typing while driving, and nothing lost if the signal
// drops — Firestore queues the writes and sends them when it comes back.
//
//   storms/{id}              date, accumulation, crew, status   -> crew CAN read
//   storms/{id}/stops/{id}   arrive, depart, inches, salt        -> crew CAN write
//   storms/{id}/private/*    billing totals                      -> owner only
//
// Crew may only write to a storm whose status is still 'open'. Closing it
// locks the billing, so the numbers an invoice was raised from cannot shift
// underneath it afterwards. A crew member who spots a mistake later files a
// changeRequest instead (see firestore.rules).

(function () {
  'use strict';

  let storm = null;          // the open storm, or null
  let stops = {};            // stopId -> stop record
  let unsubStorms = null;
  let unsubStops = null;
  let fixing = null;         // the departed stop whose figures are being put right
  // The last closed storm, for the crew's "ask for a change" (see below).
  let lastId = null, lastStops = {}, unsubLast = null, askingStop = null;
  const askedHere = {};      // 'stormId/stopId' -> asked from this phone (before the request comes back)
  let lastLoaded = false;    // the last storm's stops have answered (an empty list is not "loading")

  // Finding your place at 3am (15 Oct 2026). A finished stop folds to one
  // line, so the list is mostly the stops still to do; `opened` holds the
  // finished ones tapped open on this phone. `skipping` is the stop whose
  // reasons are on screen. `scrollWanted` brings this person's stop on
  // screen at the next drawing -- set when a storm is first drawn and after
  // THIS phone's own Arrive or Depart, never for another phone's change, so
  // the page never jumps under somebody's thumb. (A stop id in place of
  // `true` names the card to bring up: the one just arrived at.)
  const opened = {};
  let skipping = null;
  let scrollWanted = false;
  // The storm whose stops are being put in a new order on this phone
  // (stopReorder), or null. The arrows show only then, so the rest of the
  // time a customer's name has the card's whole width (Jonah, 15 Oct 2026:
  // on a phone the arrows squeezed the names onto three lines).
  let reordering = null;
  // How long the "Undo" after Arrive / Depart / Skip stays up.
  const UNDO_MS = 8000;
  // Salt chips for gloves: the usual amounts, one tap each.
  const SALT_CHIPS = [0, 100, 200, 300, 500];
  const INCH_CHIPS = [1, 2, 3, 4, 6, 8];
  // Picked as big buttons rather than typed. "Other…" asks for the words.
  const SKIP_REASONS = ['Under trigger', 'Car in the way', 'Cancelled by customer', 'Can’t get in'];
  // Got there and it was already cleared: they didn't call off the visit a
  // day ahead, so the drive is billed -- a trip charge on their next snow
  // bill (Jonah, 1 Dec 2026: an "already cleared" button "so the guys can
  // mark for a convenience fee"). A skip of its own: it never comes back on
  // another round, and a Go back is a new visit, never this one put back
  // (that would wipe the charge).
  const ALREADY_CLEARED = 'Already cleared';
  // A salt run's stop that needed no salt (dry, bare or already salted): a
  // skip, billed nothing. It comes back if the route is run again.
  const NO_SALT = 'Didn’t need salt';
  // The depths offered on a salt-only visit: snow under 1".
  const SALT_ONLY_CHIPS = [0, 0.5, 1, 1.5];
  // accountId -> { lbs, at }: the salt put down there on the last few storms,
  // for "Same as last time". Read once per storm (see loadPastSalt).
  let pastSalt = {}, pastSaltFor = null;
  // The storm-shift clock-out, held while an Undo is up (see checkDone).
  let fromServer = false, holdDoneUntil = 0, doneTimer = null;
  // How long after the last stop the storm's shifts are left running before
  // they end (at the last stop's time): room to run the route again, or go
  // back to a lot, with nobody clocked out. The same as the server's
  // (functions/autoclock.py STORM_GRACE_MS) -- keep the two the same.
  const STORM_GRACE_MS = 3 * 60 * 1000;
  // The "cleared ... ago" times on the Go back box are put right every
  // minute in place (never a redraw: buttons must not move under a thumb).
  let sinceTimer = null;

  // Where the truck sets out from -- the first leg of every route is measured
  // from here, so it changes the whole order. Read from settings; the middle
  // of Madison is the fallback so a storm can always be started.
  const FALLBACK_START = { lat: 43.0731, lng: -89.4012, label: 'Madison (yard not set)' };
  let startPoint = FALLBACK_START;
  // The order set by hand on the Snow tab's route bar (snowroute.js), kept in
  // settings/snow.routeOrder: a list of account ids. Empty: worked out.
  let routeOrder = [];
  let routeOrderSaid = { by: '', at: '' };     // who set it, and when
  // Anyone working the route may put its stops in another order, the crew
  // too (Jonah, 31 Dec 2026: "make it so crew can drag and rearrange route
  // in snow"). The yard and everything else about it stay Snow change.
  const ordersRoute = () => {
    const a = window.YDAuth || {};
    return ydCan('snow', 'change') || (a.mode === 'cloud' && !!a.user && ['owner', 'admin', 'crew'].indexOf(a.role) !== -1);
  };
  let routeReadAt = 0;

  async function loadStartPoint() {
    routeReadAt = Date.now();
    try {
      const s = await window.YDDb.get('settings', 'snow');
      if (s && s.startLat != null) {
        startPoint = { lat: s.startLat, lng: s.startLng, label: s.startAddress || 'yard' };
      }
      routeOrder = s && Array.isArray(s.routeOrder) ? s.routeOrder.filter(x => typeof x === 'string') : [];
      routeOrderSaid = { by: String((s && s.routeOrderBy) || '').slice(0, 30), at: String((s && s.routeOrderAt) || '') };
      document.dispatchEvent(new CustomEvent('yd-route-order'));
    } catch (e) { /* keep the fallback */ }
    const el = document.getElementById('snowStartPoint');
    if (el) el.textContent = 'Route starts from ' + startPoint.label;
    // The crew see where the route starts; only someone who can change Snow
    // gets the button that changes it.
    const btn = el && el.parentElement && el.parentElement.querySelector('button');
    if (btn) btn.hidden = !ydCan('snow', 'change');
  }

  // ---------------------------------------------------------------- geometry

  function milesBetween(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return Infinity;
    const R = 3958.8, toRad = d => d * Math.PI / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // Straight-line nearest-neighbour. Not the shortest possible route -- that is
  // a hard problem and not worth solving for 8 stops -- but far better than
  // alphabetical, and it beats whatever order a tired person picks at 3am.
  // Accounts with a morning deadline go first regardless of distance, because
  // missing those costs a customer.
  //
  // An order set by hand (`order`, the route bar's) is followed as it is:
  // what is in it goes first, in its order, and anything added since goes
  // after, nearest first.
  function buildRoute(accounts, accumulation, start, order) {
    const eligible = Object.keys(accounts).filter(id => {
      const a = accounts[id];
      if (a.active === false) return false;
      if (onHold(a)) return false;
      return (a.minTriggerInches || 1) <= accumulation;
    });
    if (Array.isArray(order) && order.length) {
      const set = order.filter(id => eligible.indexOf(id) !== -1);
      const rest = buildRoute(Object.assign({}, ...eligible.filter(id => set.indexOf(id) === -1).map(id => ({ [id]: accounts[id] }))),
        accumulation, set.length ? accounts[set[set.length - 1]] : start);
      let here = start;
      return set.map(id => {
        const d = milesBetween(here, accounts[id]);
        if (accounts[id].lat != null) here = accounts[id];
        return { accountId: id, driveMiles: isFinite(d) ? Math.round(d * 10) / 10 : null };
      }).concat(rest);
    }

    const deadline = eligible.filter(id => accounts[id].serviceWindow === 'morning');
    const rest = eligible.filter(id => accounts[id].serviceWindow !== 'morning');

    const ordered = [];
    let here = start;
    const onMap = id => accounts[id].lat != null && accounts[id].lng != null;
    [deadline, rest].forEach(group => {
      // An account the map has not found still gets plowed, but it cannot be
      // measured from: it goes at the end of its group, and the next leg is
      // still measured from the last place that is on the map.
      const pool = group.filter(onMap);
      const lost = group.filter(id => !onMap(id));
      while (pool.length) {
        let best = 0, bestD = Infinity;
        pool.forEach((id, i) => {
          const d = milesBetween(here, accounts[id]);
          if (d < bestD) { bestD = d; best = i; }
        });
        const id = pool.splice(best, 1)[0];
        ordered.push({ accountId: id, driveMiles: isFinite(bestD) ? Math.round(bestD * 10) / 10 : null });
        here = accounts[id];
      }
      lost.forEach(id => ordered.push({ accountId: id, driveMiles: null }));
    });
    return ordered;
  }

  function onHold(a) {
    if (!Array.isArray(a.vacationHolds) || !a.vacationHolds.length) return false;
    // The LOCAL date. toISOString() is UTC, which in Wisconsin rolls over to
    // tomorrow at 6 or 7 pm -- exactly when storms start -- so a hold ending
    // today was ignored and one starting tomorrow already skipped tonight.
    const n = new Date();
    const today = n.getFullYear() + '-' + two(n.getMonth() + 1) + '-' + two(n.getDate());
    return a.vacationHolds.some(h => h.from <= today && today <= h.to);
  }

  // ---------------------------------------------------------------- helpers

  function two(n) { return String(n).padStart(2, '0'); }
  // Ids go into onclick handlers, and stop ids are written from crew phones.
  // Only the characters our own ids use get through.
  function safeId(s) { return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, ''); }
  // A figure from a stop record, or the fallback. Stops are written from crew
  // phones, so 'inches' or 'miles' is whatever was sent -- and this screen and
  // the bill print them. Text in a number's place was drawn as HTML on the
  // owner's screen, where it could run as the owner. Only a real number gets
  // through.
  function num(v, fallback) { return typeof v === 'number' && isFinite(v) ? v : fallback; }
  function clockTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    let h = d.getHours(); const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    return h + ':' + two(d.getMinutes()) + ampm;
  }
  function minutesBetween(a, b) {
    if (!a || !b) return null;
    return Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
  }

  function accountFor(stop) {
    return (window.YDSnow && YDSnow.accounts()[stop.accountId]) || {};
  }
  const nameOf = s => accountFor(s).name || s.accountId || 'this stop';
  const myUid = () => (window.YDAuth && window.YDAuth.user && window.YDAuth.user.uid) || '';
  // By `order`, then by id: two visits put in at the same moment with the
  // same order read the same on every phone.
  const sortedStops = () => Object.values(stops).sort((a, b) =>
    (num(a.order, 0) - num(b.order, 0)) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));

  // "Undo" beside the news where the app has it (app.js showUndo), else the
  // plain message.
  function undoOr(msg, onUndo) {
    if (typeof showUndo === 'function') showUndo(msg, onUndo, UNDO_MS);
    else showToast(msg);
  }

  // Google Maps driving directions to the stop, the way the crew job page
  // does it (crewjobs.js mapUrl): to the address, which is what Maps shows
  // the driver; the map point only when there is no address.
  function directionsUrl(a) {
    // With its town (unless it already has it) and the state, as snow.js's
    // own map link sends it.
    const line = window.YDSnow && YDSnow.addressShown ? YDSnow.addressShown(a) : String(a.address || '');
    const where = line
      ? (a.street || /\b(WI|Wisconsin)\b/i.test(line) ? line : line + ', WI')
      : (a.lat != null && a.lng != null ? a.lat + ',' + a.lng : '');
    return where ? 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(where) : '';
  }

  // The stop this phone should be looking at: the one this person is on
  // site at, else the next one nobody has started, else anybody's on site.
  function currentStop(list) {
    const me = myUid();
    const onSite = s => s.arrivedAt && !s.departedAt && !s.skipped;
    // Of this person's own, the one arrived at last.
    const mine = list.filter(s => onSite(s) && me && s.arrivedBy === me)
      .sort((a, b) => String(b.arrivedAt).localeCompare(String(a.arrivedAt)))[0];
    return mine || list.find(s => !s.arrivedAt && !s.skipped) || list.find(onSite) || null;
  }

  // Bring that stop on screen (or the one just arrived at, when
  // `scrollWanted` names it). Only while the Snow tab is showing (a hidden
  // card cannot be scrolled to); otherwise it waits for the tab to open.
  function showCurrent(list) {
    const panel = document.getElementById('panel-snow');
    if (!panel || !panel.classList.contains('active') || !list.length) return;
    const named = typeof scrollWanted === 'string' ? list.find(s => s.id === scrollWanted) : null;
    scrollWanted = false;
    const s = named || currentStop(list);
    if (!s) return;
    // The first stop: the storm's heading too, so the count stays in view.
    // The Go back box drawn just above the stop comes on screen with it.
    let el = s === list[0] ? document.getElementById('stormWrap')
      : document.getElementById('stop-' + safeId(s.id));
    const box = document.getElementById('goBackBox');
    if (box && el && el.id !== 'stormWrap' && box.nextElementSibling === el) el = box;
    const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
  }
  function watchSnowTab() {
    const p = document.getElementById('panel-snow');
    if (!p || typeof MutationObserver !== 'function') return;
    new MutationObserver(() => {
      if (scrollWanted && storm) showCurrent(sortedStops());
      // Someone else may have put the route in another order since this
      // phone read it: read again as the tab is opened.
      if (!storm && window.YDDb && window.YDAuth && YDAuth.user && p.classList.contains('active') &&
          Date.now() - routeReadAt > 30000) loadStartPoint();
    })
      .observe(p, { attributes: true, attributeFilter: ['class'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchSnowTab);
  else watchSnowTab();

  // The salt put down at each account on the last three storms closed, for
  // the "Same as last time" chip. A few small reads, once per storm, never
  // waited on: the chip just appears when they answer (from the phone's
  // copy with no signal).
  function loadPastSalt() {
    if (!storm || pastSaltFor === storm.id || !window.YDDb || !window.YDDb.list) return;
    const forId = pastSaltFor = storm.id;
    pastSalt = {};
    Object.values(known).filter(x => x.id !== forId && window.YDStages.storm(x).id === 'closed')
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, 3)
      .forEach(p => {
        Promise.resolve(window.YDDb.list('storms/' + p.id + '/stops')).then(rows => {
          if (pastSaltFor !== forId) return;
          let added = false;
          Object.values(rows || {}).forEach(x => {
            const lbs = num(x.saltLbs, null);
            if (lbs == null || !x.departedAt || x.skipped || !x.accountId) return;
            const was = pastSalt[x.accountId];
            if (!was || String(x.departedAt) > was.at) { pastSalt[x.accountId] = { lbs: lbs, at: String(x.departedAt) }; added = true; }
          });
          // Redrawn only where a salt box is showing.
          if (added && storm && storm.id === forId &&
              (fixing || Object.values(stops).some(s => s.arrivedAt && !s.departedAt && !s.skipped))) render();
        }).catch(() => { /* no chip, that is all */ });
      });
  }
  // This account's last salt: an earlier visit tonight first (a second
  // pass), then the last storms'. Null when nothing is known.
  function lastSaltOf(s) {
    let best = null;
    Object.values(stops).forEach(x => {
      if (x.id === s.id || x.accountId !== s.accountId || !x.departedAt || x.skipped) return;
      const lbs = num(x.saltLbs, null);
      if (lbs != null && (!best || String(x.departedAt) > best.at)) best = { lbs: lbs, at: String(x.departedAt) };
    });
    if (best) return best.lbs;
    const p = pastSalt[s.accountId];
    return p ? p.lbs : null;
  }

  // ---------------------------------------------------------------- render

  function render() {
    const wrap = document.getElementById('stormWrap');
    const accountsWrap = document.getElementById('snowAccountsWrap');
    const startBtn = document.getElementById('stormStartBtn');
    if (!wrap) return;
    // Not under a stop being dragged: drawn once it is let go.
    if (window.YDDragOrder && YDDragOrder.active('storm')) { renderWaiting = true; return; }
    renderLast();

    // Running storms is Snow; closing one and working out the bills is
    // Billing. The owner has both; an admin has whichever they were given.
    const runs = ydCan('snow', 'change');
    // Closing works out the bill, which takes each crew member's pauses off
    // the time on site -- so it needs everyone's hours as well as Billing.
    const bills = ydCan('billing', 'change') && ydCan('hours', 'see');
    if (startBtn) startBtn.hidden = !startsStorms() || !!storm;
    // Where the NEXT storm's route starts is beside the point during one.
    const startRow = document.getElementById('snowStartRow');
    if (startRow) startRow.hidden = !!storm;

    if (!storm) {
      wrap.innerHTML = '';
      wrap.hidden = true;
      if (accountsWrap) accountsWrap.closest('.section').hidden = false;
      clearInterval(sinceTimer); sinceTimer = null;
      return;
    }

    wrap.hidden = false;
    if (accountsWrap) accountsWrap.closest('.section').hidden = true;
    loadPastSalt();
    // Whoever is typing in a box keeps their place through the redraw.
    const typing = document.activeElement && wrap.contains(document.activeElement) ? document.activeElement.id : null;

    const list = sortedStops();
    const done = list.filter(s => s.departedAt || s.skipped).length;
    const openStop = list.find(s => s.arrivedAt && !s.departedAt && !s.skipped);
    const next = list.find(s => !s.arrivedAt && !s.skipped);
    const allDone = list.length > 0 && done === list.length;
    // Reordering ends with its storm, or once fewer than two stops can move.
    const movable = list.filter(movesFree).length;
    if (reordering && (reordering !== storm.id || movable < 2)) reordering = null;
    const ordering = !!reordering;
    const cur = ordering ? null : currentStop(list);
    // Visits put in that nobody has started: "Snow stopped" takes them off.
    const extras = extrasWaiting().length;

    wrap.innerHTML =
      '<div class="section">' +
        '<div class="section-head">' +
          '<span class="section-title">' + esc(storm.label || 'Storm') + '</span>' +
          '<span style="display:flex;align-items:center;gap:10px">' +
            '<span class="section-badge accent">' + done + ' / ' + list.length + ' done</span>' +
            // Night mode lives on the accounts section, which is hidden while a
            // storm is open -- the one time it is wanted most.
            // Says which way it goes, and is drawn again when tapped.
            '<button class="btn btn-sm" onclick="toggleNight(); YDStorm.render()" title="Night mode">◑ ' +
              (document.documentElement.hasAttribute('data-night') ? 'Day' : 'Night') + '</button>' +
          '</span>' +
        '</div>' +
        '<div class="section-body">' +
          '<div class="storm-meta">' +
            (num(storm.accumulationInches, null) != null
              ? '<span><strong>' + storm.accumulationInches + '"</strong> expected</span>' : '') +
            '<span><strong>' + storm.crewSize + '</strong> crew' +
              (storm.crewNames ? ' · ' + esc(storm.crewNames) : '') + '</span>' +
            (openStop ? '<span class="storm-onsite">on site at ' + esc(accountFor(openStop).name) + '</span>' : '') +
          '</div>' +
          clockBackHtml(list) +
          clockHtml() +
          // The Go back box: just above the stop being worked (or the next
          // one), where the list is brought to (showCurrent); at the top when
          // there is none.
          (ordering || cur ? '' : goBackHtml(list)) +
          orderBarHtml(movable, ordering) +
          // Numbered by place in the list, not by `order`: a visit put in
          // between two stops (Go back next) is given an order between theirs.
          (ordering
            ? '<div data-drag-list="storm">' + list.map((s, i) => reorderRow(s, list[i - 1], list[i + 1], i + 1)).join('') + '</div>' +
              // A Done at the foot as well: a long route is scrolled through.
              '<div class="stop-order stop-order-end"><button type="button" class="btn btn-filled stop-order-btn" onclick="stopReorder(false)">✓ Done reordering</button></div>'
            : list.map((s, i) => (s === cur ? goBackHtml(list) : '') + renderStop(s, next && next.id, i + 1)).join('')) +
          // Every stop done: run it all again (a big storm hits every
          // property more than once), for whoever is working the storm.
          (allDone && !ordering ? allDoneHtml(list) : '') +
          // The end of the night, well apart from the last stop's buttons and
          // each on its own row: a thumb reaching for that stop's Depart must
          // not land on Close.
          (runs || bills || extras || mails() ? '<div class="storm-end">' +
            (extras ? '<div class="storm-end-row"><button class="btn btn-sm storm-end-btn" onclick="snowStopped()">Snow stopped? Take off the ' +
              extras + ' visit' + (extras === 1 ? '' : 's') + ' nobody has started</button></div>' : '') +
            (runs ? '<div class="storm-end-row"><button class="btn btn-sm" onclick="addStormStop()">+ Add a stop</button></div>' : '') +
            (mails() ? '<div class="storm-end-row"><button class="btn btn-sm" onclick="snowEmailAll()">✉️ Email every snow customer</button></div>' : '') +
            (bills ? '<div class="storm-end-row"><button class="btn btn-filled storm-end-btn" onclick="closeStorm()">Close storm &amp; work out billing</button></div>' : '') +
            (runs ? '<div class="storm-end-row"><button class="btn btn-danger btn-sm" onclick="abandonStorm()">Abandon</button></div>' : '') +
            '</div>' : '') +
        '</div>' +
      '</div>';
    if (typing) {
      const el = document.getElementById(typing);
      if (el && el.tagName === 'INPUT') { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {} }
    }
    if (scrollWanted) showCurrent(list);
    if (!sinceTimer) sinceTimer = setInterval(freshenSince, 60000);
  }

  // This person's own clock, where they are working (Jonah, 31 Dec 2026:
  // "add pause button like work shifts to snow shift"): Pause and Back on
  // without leaving the route. The Clock tab's own buttons and reasons.
  let pauseAsk = false;
  const mails = () => typeof window.snowEmailAll === 'function' && window.YDSnow && YDSnow.mails && YDSnow.mails();
  function clockHtml() {
    const c = window.YDClock && YDClock.mine && YDClock.pauseReasons ? YDClock.mine().shift : null;
    if (!c || c.leaving || !c.canPause || (c.kind !== 'storm' && c.kind !== 'snow')) { pauseAsk = false; return ''; }
    const id = safeId(c.id);
    if (c.paused) {
      pauseAsk = false;
      return '<div class="storm-clock paused"><span>⏸ <b>Paused</b> — ' + esc(c.paused) + '. Still paid.</span>' +
        '<button type="button" class="btn btn-filled" onclick="stormResume(\'' + id + '\')">▶ Back on</button></div>';
    }
    if (pauseAsk) {
      return '<div class="storm-clock asking"><span><b>Pause for what?</b> Still paid, the customer isn’t charged.</span><div class="storm-clock-why">' +
        YDClock.pauseReasons.map((r, i) => '<button type="button" class="btn" onclick="stormPauseFor(\'' + id + '\',' + i + ')">' + esc(r) + '</button>').join('') +
        '<button type="button" class="btn" onclick="stormPause(false)">Never mind</button></div></div>';
    }
    return '<div class="storm-clock"><span>⏱ On the clock' + (c.inWords ? ' — ' + esc(c.inWords) : '') + '</span>' +
      '<button type="button" class="btn btn-accent" onclick="stormPause(true)">⏸ Pause</button></div>';
  }
  window.stormPause = function (on) { pauseAsk = !!on; render(); };
  window.stormPauseFor = async function (id, i) {
    const why = (window.YDClock && YDClock.pauseReasons || [])[i];
    pauseAsk = false;
    render();
    if (why) await pauseClock(id, why);
    render();
  };
  window.stormResume = function (id) { resumeClock(id); render(); };

  // ------------------------------------------------ going back during a storm
  //
  // Jonah, 30 Nov 2026: the commercial lots on a 1" trigger (two now, a
  // third to come) "we may need to make stops during routes to go
  // back and reclear them. i want the crew to be able to do this easily
  // during storms." An account marked Keep it open (snow.js, `reclear`) is
  // listed in a small box drawn just above the stop being worked (so it is
  // on screen when the list comes to that stop), with how long ago it was
  // last cleared and one tap to make another visit to it the very next stop.
  // Every visit is its own billed pass, as "Run the route again" always
  // was -- and a visit nobody works bills nothing (closeStorm bills departed
  // stops only), so the tap needs no question: Undo takes it straight back,
  // and "Not needed" takes it off later (as a skip, so the record stays and
  // the storm's clock ends when it should).
  const keepsOpen = a => !!(a && a.reclear === true);
  const stopWhen = s => s.departedAt || (s.skipped ? s.skippedAt : '') || '';
  const isWaiting = s => !s.arrivedAt && !s.skipped;
  // The skips that come back on another round or a Go back: the place had
  // too little snow, was blocked, or the visit was put off. "Cancelled by
  // customer" and a reason typed in stay skipped.
  const NOT_NEEDED = 'Not needed', SNOW_STOPPED = 'Snow stopped';
  const COMES_BACK = [SKIP_REASONS[0], SKIP_REASONS[1], SKIP_REASONS[3], NOT_NEEDED, SNOW_STOPPED, NO_SALT];
  const comesBack = s => !!(s && s.skipped && !s.arrivedAt && COMES_BACK.indexOf(s.skipReason) >= 0);
  // The highest `order` on the list (-1 with none): "at the end" is one past it.
  const maxOrder = list => list.reduce((m, s) => Math.max(m, num(s.order, 0)), -1);
  // An account's visits on this storm, in route order; its latest (highest pass).
  const visitsOf = id => sortedStops().filter(s => s.accountId === id);
  const latestOf = id => visitsOf(id).sort((a, b) => num(b.pass, 1) - num(a.pass, 1))[0] || null;
  // Its visit still to do, once it has had one already (a pass 1 still
  // ahead on the route is just the route, not a going back).
  function goingBack(id) {
    const v = visitsOf(id);
    if (!v.some(s => s.departedAt || s.skipped)) return null;
    return v.find(isWaiting) || null;
  }
  // Its last finished visit (departed, or skipped).
  function lastDone(id) {
    return visitsOf(id).filter(s => s.departedAt || s.skipped)
      .sort((a, b) => String(stopWhen(b)).localeCompare(String(stopWhen(a))))[0] || null;
  }
  // "12 min ago", "1 h 5 min ago".
  function agoWords(iso) {
    const t = Date.parse(iso);
    if (!isFinite(t)) return '';
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 1) return 'just now';
    return (m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min') + ' ago';
  }
  function freshenSince() {
    if (!storm) return;
    document.querySelectorAll('#stormWrap [data-since]').forEach(n => {
      const w = agoWords(n.getAttribute('data-since'));
      if (w) n.textContent = w;
    });
  }
  // A short first name for "put in by".
  function myShortName() {
    const u = (window.YDAuth && window.YDAuth.user) || {};
    return String(u.displayName || String(u.email || '').split('@')[0] || '').trim().split(/\s+/)[0].slice(0, 30);
  }

  // The box: one line per kept-open lot that has had a visit and is not
  // being worked. Its height is kept small -- it sits above the stop being
  // worked on a phone.
  function goBackHtml(list) {
    const accounts = (window.YDSnow && YDSnow.accounts()) || {};
    const ids = [];
    list.forEach(s => { if (keepsOpen(accounts[s.accountId]) && ids.indexOf(s.accountId) < 0) ids.push(s.accountId); });
    const rows = [], triggers = {};
    ids.forEach(id => {
      const a = accounts[id];
      const v = visitsOf(id);
      if (v.some(s => s.arrivedAt && !s.departedAt && !s.skipped)) return;     // being worked now
      const last = lastDone(id);
      if (!last) return;                                                        // still ahead on the route
      triggers[num(a.minTriggerInches, 1) || 1] = true;
      const waiting = goingBack(id);
      const when = stopWhen(last);
      const ago = agoWords(when);
      const said = (last.skipped ? 'skipped' : 'cleared') +
        (ago ? ' <span data-since="' + esc(when) + '">' + esc(ago) + '</span>' : '') +
        (!last.skipped && num(last.inchesCleared, null) != null ? ' · ' + num(last.inchesCleared, 0) + '"' : '');
      const sid = safeId(id);
      rows.push({ at: waiting ? '~' : (when || ' '), html:
        '<div class="goback-row' + (waiting ? ' going' : '') + '">' +
          '<div class="goback-main"><b>' + esc(a.name || id) + '</b><span class="goback-when">' + said + '</span></div>' +
          (waiting
            ? '<button type="button" class="btn btn-sm goback-on" onclick="YDStorm.focusStop(\'' + safeId(waiting.id) + '\')">↩ Stop ' +
                (list.indexOf(waiting) + 1) + '</button>'
            : '<button type="button" class="btn btn-filled goback-next" onclick="goBack(\'' + sid + '\',\'next\')">↩ Go back next</button>') +
        '</div>' });
    });
    if (!rows.length) return '';
    // The longest since it was cleared first; ones already on the list last.
    rows.sort((x, y) => String(x.at).localeCompare(String(y.at)));
    // "Trigger" is the office's word: said as the snow that has to fall.
    const t = Object.keys(triggers);
    const head = t.length === 1
      ? '↩ Keep these open — go back once about ' + t[0] + ' inch' + (t[0] === '1' ? '' : 'es') + ' more has fallen'
      : '↩ Keep these open — go back once each has its usual snow again';
    return '<div class="goback" id="goBackBox" role="group" aria-label="Lots to keep open">' +
      '<div class="goback-head">' + head + '</div>' + rows.map(r => r.html).join('') + '</div>';
  }

  // Where "Go back next" puts a visit: straight after the stop this person
  // is on (so it is the next one they come to), else just before the next
  // stop nobody has started; at the end when there is none. An `order`
  // between its neighbours' -- one write, nothing renumbered -- a little off
  // the middle, so two phones doing it at the same moment do not tie.
  function nextSlot(list) {
    const me = myUid();
    const onSite = s => s.arrivedAt && !s.departedAt && !s.skipped;
    const mine = list.filter(s => onSite(s) && me && s.arrivedBy === me)
      .sort((a, b) => String(b.arrivedAt).localeCompare(String(a.arrivedAt)))[0];
    const i = mine ? list.indexOf(mine) : list.findIndex(isWaiting) - 1;
    if (!mine && i === -2) return maxOrder(list) + 1;                 // nothing left to do: at the end
    if (i < 0) return num(list[0].order, 0) - 1 + Math.random() * 0.1;  // before the first
    const lo = num(list[i].order, 0);
    if (!list[i + 1]) return lo + 1;
    const hi = num(list[i + 1].order, lo + 2);
    return lo + (hi - lo) * (0.4 + Math.random() * 0.2);
  }

  // Another visit to an account: `where` 'next' or 'end'. One already on
  // the list and not started is pointed to instead. When its latest visit
  // was skipped and never arrived at (under trigger, blocked, not needed),
  // that visit is put back on rather than a new pass made -- so its bill
  // never reads "pass 2" for a first visit.
  function addVisit(accountId, where) {
    if (!storm || !accountId) return;
    const a = ((window.YDSnow && YDSnow.accounts()) || {})[accountId] || {};
    const name = a.name || accountId;
    const list = sortedStops();
    const already = list.find(s => s.accountId === accountId && isWaiting(s));
    if (already) {
      showToast(name + ' is on the list already — stop ' + (list.indexOf(already) + 1));
      focusStop(already.id);
      return;
    }
    const order = where === 'next' ? nextSlot(list) : maxOrder(list) + 1;
    const stormId = storm.id;
    const by = { addedBy: myUid() || null, addedByName: myShortName() || null, addedAt: new Date().toISOString() };
    const latest = latestOf(accountId);
    let id, undo;
    if (latest && latest.skipped && !latest.arrivedAt && latest.skipReason !== ALREADY_CLEARED) {
      // Put back on, as it was skipped -- Undo skips it again as it was.
      id = latest.id;
      const was = { skipped: true, skipReason: latest.skipReason || null, skippedAt: latest.skippedAt || null, order: num(latest.order, 0) };
      writeStop(id, Object.assign({ skipped: false, skipReason: null, skippedAt: null, order: order }, by));
      undo = () => { const x = stops[id]; if (x && isWaiting(x)) writeStop(id, was); };
    } else {
      // The next pass is one past the HIGHEST this customer has (a pass-1
      // card tapped after "Run the route again" made pass 2 must not write
      // over pass 2), and never an id already taken.
      let pass = 1;
      list.forEach(x => { if (x.accountId === accountId) pass = Math.max(pass, num(x.pass, 1)); });
      pass += 1;
      while (stops[accountId + '-p' + pass]) pass += 1;
      id = accountId + '-p' + pass;
      // Only what a new stop needs: the write merges, and blank figures
      // would wipe a pass another phone made under the same id meanwhile.
      const rec = Object.assign({ accountId: accountId, order: order, pass: pass }, by);
      stops[id] = Object.assign({ id: id }, rec);
      render();
      writeSoon(window.YDDb.put('storms/' + stormId + '/stops', id, rec), 'another visit');
      undo = () => dropNew(id);
    }
    const placeNo = sortedStops().findIndex(s => s.id === id) + 1;
    undoOr(name + (where === 'next' ? ' is the next stop (stop ' + placeNo + ')' : ' added at the end'), undo);
    // Clocked out when every stop was done: clocked back in -- once the
    // Undo is past, so a visit taken straight back leaves nobody on a clock.
    setTimeout(() => {
      if (storm && storm.id === stormId && stops[id] && isWaiting(stops[id])) clockBackIn();
    }, UNDO_MS + 500);
  }
  window.goBack = function (accountId, where) { addVisit(accountId, where === 'next' ? 'next' : 'end'); };

  // The Undo of a visit just made: gone again. Only a later pass nobody has
  // touched (the rules hold the crew to that too).
  function dropNew(id) {
    const s = stops[id];
    if (!storm || !s || !isWaiting(s) || num(s.pass, 1) < 2) return;
    delete stops[id];
    render();
    writeSoon(window.YDDb.remove('storms/' + storm.id + '/stops', id), 'visit taken back');
  }

  // A visit put in (a later pass, or a skip put back) that isn't needed after
  // all, taken off before anyone arrives: skipped as Not needed. A skip, not
  // a delete: the storm's clock ends at the moment it was taken off (a skip
  // counts to its time -- doneAtMs, autoclock.py), so whoever was clocked
  // back in for it is clocked out; and a phone with no signal that worked it
  // meanwhile still has its visit (closeStorm says so: skipped and departed).
  window.notNeeded = function (id) {
    const s = stops[id];
    if (!storm || !s || !isWaiting(s) || !(num(s.pass, 1) > 1 || s.addedAt)) return;
    holdDone();
    writeStop(id, { skipped: true, skipReason: NOT_NEEDED, skippedAt: new Date().toISOString() });
    undoOr(nameOf(s) + ' taken off — not needed', () => {
      const x = stops[id];
      if (!x || !x.skipped || x.skipReason !== NOT_NEEDED || x.arrivedAt) return;
      writeStop(id, { skipped: false, skipReason: null, skippedAt: null });
    });
  };
  // The visits put in that nobody has started (later passes, skips put back).
  const extrasWaiting = () => sortedStops().filter(s => isWaiting(s) && (num(s.pass, 1) > 1 || s.addedAt));
  // The snow stopped with a round still on the list: all of them off at once.
  window.snowStopped = async function () {
    const list = extrasWaiting();
    if (!storm || !list.length) return;
    if (!(await ydConfirm('The ' + list.length + ' visit' + (list.length === 1 ? '' : 's') + ' put in that nobody has started come off the list. ' +
        'The route’s own stops stay.', { title: 'Snow stopped?', ok: 'Take them off' }))) return;
    if (!storm) return;
    const at = new Date().toISOString();
    const now = extrasWaiting();
    holdDone();
    const ids = now.map(s => s.id);
    now.forEach(s => Object.assign(stops[s.id], { skipped: true, skipReason: SNOW_STOPPED, skippedAt: at }));
    render();
    writeSoon(window.YDDb.putMany(ids.map(id => ['storms/' + storm.id + '/stops', id, { skipped: true, skipReason: SNOW_STOPPED, skippedAt: at }])), 'snow stopped');
    undoOr(ids.length + ' visit' + (ids.length === 1 ? '' : 's') + ' taken off — snow stopped', () => {
      if (!storm) return;
      const back = ids.filter(id => stops[id] && stops[id].skipped && stops[id].skipReason === SNOW_STOPPED && !stops[id].arrivedAt);
      back.forEach(id => Object.assign(stops[id], { skipped: false, skipReason: null, skippedAt: null }));
      render();
      writeSoon(window.YDDb.putMany(back.map(id => ['storms/' + storm.id + '/stops', id, { skipped: false, skipReason: null, skippedAt: null }])), 'snow stopped undone');
    });
  };

  // This person's LATEST ended shift was this storm's, ended because every
  // stop was done (on this phone, endedFor 'stormDone', or by the server,
  // autoReason 'storm'), and they are on no clock now. A storm shift that
  // ended hours ago, followed by a day's work since, does not count.
  function clockedOutByStorm() {
    if (!storm || !window.YDClock || !YDClock.entries) return false;
    const me = myUid();
    if (!me) return false;
    const mine = Object.values(YDClock.entries() || {}).filter(e => e.uid === me);
    if (mine.some(e => !e.endedAt)) return false;
    const endOf = e => (typeof e.endedMs === 'number' ? e.endedMs : Date.parse(e.endedAt)) || 0;
    const last = mine.filter(e => e.status !== 'rejected').sort((a, b) => endOf(b) - endOf(a))[0];
    return !!(last && last.kind === 'storm' && last.targetId === storm.id &&
      (last.endedFor === 'stormDone' || last.autoReason === 'storm'));
  }
  // Back on the storm's clock, for whoever put the route going again.
  function clockBackIn() {
    if (!clockedOutByStorm() || typeof window.clockInTo !== 'function') return;
    if (!sortedStops().some(isWaiting)) return;
    window.clockInTo('storm', storm.id);
  }
  // Everyone else clocked out by the end of the route sees, at the top,
  // that it is going again, with the one tap to get back on its clock.
  function clockBackHtml(list) {
    if (!list.some(isWaiting) || typeof window.clockInTo !== 'function' || !clockedOutByStorm()) return '';
    return '<div class="storm-clockback"><span>The route is going again — you were clocked out when every stop was done.</span>' +
      '<button type="button" class="btn btn-filled" onclick="stormClockBack()">⏱ Clock back in to the storm</button></div>';
  }
  window.stormClockBack = function () {
    if (!storm || typeof window.clockInTo !== 'function') return;
    window.clockInTo('storm', storm.id);
    render();
  };

  // Every stop done: the next round, for whoever is working the storm.
  function allDoneHtml(list) {
    const p = roundPlan();
    const n = p.add.length + p.back.length;
    return '<div class="storm-alldone">' +
      '<div class="storm-alldone-say">✓ Every stop is done.' + (n ? ' Still snowing? Run the route again.' : '') + '</div>' +
      (n ? '<button type="button" class="btn btn-accent storm-end-btn" onclick="anotherRound()">Run the route again — ' + n + ' stop' + (n === 1 ? '' : 's') + '</button>' : '') +
      '<div class="hint">' + clockOutWords() + '</div>' +
    '</div>';
  }
  // What happens to the clock now every stop is done (checkDone).
  function clockOutWords() {
    const at = doneAtMs();
    if (at && Date.now() < at + STORM_GRACE_MS) {
      return 'If nobody runs it again, everyone’s clocked out at ' + clockTime(new Date(at + STORM_GRACE_MS).toISOString()) + ', paid to the last stop.';
    }
    return 'Everyone was clocked out at the last stop. Run it again and you’re clocked back in.';
  }

  // Another phone's change while a box here is being typed in: the list is
  // redrawn once the box is left, not under it -- rebuilt, the box got its
  // text back but an iPhone dropped the keyboard mid-number.
  let renderWaiting = false;
  const typingHere = () => {
    const wrap = document.getElementById('stormWrap'), a = document.activeElement;
    return !!(wrap && a && a.tagName === 'INPUT' && wrap.contains(a));
  };
  function renderSoon() {
    if (typingHere()) { renderWaiting = true; return; }
    render();
  }
  document.addEventListener('focusout', () => {
    if (!renderWaiting) return;
    setTimeout(() => { if (renderWaiting && !typingHere()) { renderWaiting = false; render(); } }, 300);
  });

  // A number that can be nudged or typed. The buttons are for gloves; the
  // field is for the times a stepper would take ten taps.
  //
  // What has been stepped or typed is kept here until Depart. The list is
  // redrawn whenever any stop changes -- another phone departing, this
  // phone's own location arriving a few seconds after Arrive -- and the boxes
  // used to go back to the storm's expected depth each time, so a stop could
  // be billed at the wrong tier.
  const drafts = {};          // input id -> what is in the box
  // The inches box starts EMPTY, like the salt box, and Depart waits for a
  // number (Jonah, 15 Oct 2026). It used to start on the storm's expected
  // depth, and an untouched box was billed at a forecast nobody measured.
  function stepper(stopId, kind, label, value, step) {
    const inputId = 'st-' + kind + '-' + stopId;
    const shown = drafts[inputId] != null ? drafts[inputId] : value;
    return '<div class="stepper">' +
      '<span class="stepper-label">' + label + '</span>' +
      '<button class="stepper-btn" onclick="nudge(\'' + inputId + '\',' + (-step) + ')" aria-label="Less">&minus;</button>' +
      '<input class="stepper-input" id="' + inputId + '" inputmode="decimal" value="' + esc(shown) + '" ' +
        'aria-label="' + esc(label) + '" oninput="stepperTyped(this)">' +
      '<button class="stepper-btn" onclick="nudge(\'' + inputId + '\',' + step + ')" aria-label="More">+</button>' +
    '</div>';
  }

  // The amounts as chips under a box, and "Same as last ..." when that is
  // known. A tap fills the box; Depart still reads the box, so typing and the
  // stepper work as before. list: [[number, words], ...]
  function chipRow(inputId, what, cur, list, cls) {
    const v = String(cur).trim() === '' ? NaN : parseFloat(cur);
    return '<div class="salt-chips' + (cls ? ' ' + cls : '') + '" data-chips-for="' + inputId + '" role="group" aria-label="' + what + '">' +
      list.map(([n, label]) => '<button type="button" class="salt-chip' + (n === v ? ' on' : '') + '" data-n="' + n + '" ' +
        'aria-pressed="' + (n === v) + '" onclick="stepperPick(\'' + inputId + '\',' + n + ')">' + esc(label) + '</button>').join('') +
    '</div>';
  }
  // zeroWords: what the 0 chip says. At a property that gets salt every
  // visit it is the one way to say this visit didn't (Jonah, 10 Nov 2026:
  // "everyone with salt gets salt every time ... a button to mark if they
  // didnt get salt") -- 0 lb is what bills no salt (priceVisit). null: no 0
  // chip at all (a salt-only visit is the salt; none needed is a skip).
  function saltChips(stopId, s, zeroWords) {
    const inputId = 'st-lbs-' + stopId;
    const cur = drafts[inputId] != null ? drafts[inputId] : (num(s.saltLbs, null) != null ? String(s.saltLbs) : '');
    const same = lastSaltOf(s);
    return chipRow(inputId, 'Salt used', cur, SALT_CHIPS.filter(n => n !== 0 || zeroWords !== null).map(n => [n, n === 0 && zeroWords ? zeroWords : n + ' lb'])
      .concat(same != null ? [[same, 'Same as last time · ' + same + ' lb']] : []));
  }
  // The depth measured at the last stop left on this storm: usually about
  // the same down the route. Only ever a tap: the box itself still starts
  // empty (see stepper), so nothing is billed at a number nobody put there.
  function lastInchesOf(s, only) {
    let best = null;
    Object.values(stops).forEach(x => {
      if (x.id === s.id || !x.departedAt || x.skipped || !!x.saltOnly !== !!only) return;
      const n = num(x.inchesCleared, null);
      if (n != null && (!best || String(x.departedAt) > best.at)) best = { n: n, at: String(x.departedAt) };
    });
    return best ? best.n : null;
  }
  function inchChips(stopId, s, list) {
    const inputId = 'st-inches-' + stopId;
    const cur = drafts[inputId] != null ? drafts[inputId] : (num(s.inchesCleared, null) != null ? String(s.inchesCleared) : '');
    const same = lastInchesOf(s, !!list);
    return chipRow(inputId, 'Inches cleared', cur, (list || INCH_CHIPS).map(n => [n, n + '"'])
      .concat(same != null ? [[same, 'Same as last stop · ' + same + '"']] : []), list ? 'inch-chips few' : 'inch-chips');
  }
  function markChips(inputId) {
    const el = document.getElementById(inputId);
    const group = document.querySelector('[data-chips-for="' + inputId + '"]');
    if (!el || !group) return;
    const v = el.value.trim() === '' ? NaN : parseFloat(el.value);
    group.querySelectorAll('.salt-chip').forEach(b => {
      const on = parseFloat(b.getAttribute('data-n')) === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }
  // The chips follow what is in the box, without redrawing the card.
  function touched(el) {
    if (el && /^st-(lbs|inches)-/.test(el.id)) markChips(el.id);
  }

  window.stepperTyped = function (el) { drafts[el.id] = el.value; touched(el); };
  window.nudge = function (inputId, by) {
    const el = document.getElementById(inputId);
    if (!el) return;
    const n = (parseFloat(el.value) || 0) + by;
    el.value = Math.max(0, Math.round(n * 10) / 10);
    drafts[inputId] = el.value;
    touched(el);
  };
  window.stepperPick = function (inputId, n) {
    const el = document.getElementById(inputId);
    if (!el || typeof n !== 'number' || !isFinite(n)) return;
    el.value = n;
    drafts[inputId] = el.value;
    touched(el);
  };

  // Salt went down on this visit: pounds above 0, or bags on a storm from
  // before salt was weighed. An account charged per application is charged
  // for it (snow.js priceVisit).
  function salted(s) {
    const lbs = num(s && s.saltLbs, null);
    return lbs != null ? lbs > 0 : num(s && s.saltBags, 0) > 0;
  }

  function readStepper(stopId, kind, fallback) {
    const el = document.getElementById('st-' + kind + '-' + stopId);
    if (!el) return fallback;
    const n = parseFloat(el.value);
    if (isNaN(n)) return fallback;
    // The field accepts typing, which means it accepts nonsense. Negative snow
    // does not exist, and a mistyped 1e9 would bill a fortune -- clamp rather
    // than trust, since these numbers go straight onto an invoice.
    const cap = kind === 'inches' ? 60 : kind === 'lbs' ? SALT_LBS_MAX : 200;
    return Math.max(0, Math.min(cap, n));
  }

  // Salt in pounds at every stop (Jonah, 12 Oct 2026: "for each property i
  // want whoevers filling out the storm to have to enter the quantity of salt
  // used in pounds"): a box that starts empty, so Depart waits until a number
  // -- 0 for none -- has been put in. Storms before this counted bags
  // (saltBags), which still read as bags wherever they show.
  const SALT_LBS_MAX = 20000;
  const SALT_STEP = 50;                 // a bag
  function saltWords(x) {
    const lbs = num(x.saltLbs, null), bags = num(x.saltBags, null);
    return lbs != null ? lbs + ' lb salt' : bags != null ? bags + ' bag' + (bags === 1 ? '' : 's') : '';
  }

  // A finished stop's one line: what went on the record, and when.
  function rowFigures(s) {
    if (s.skipped) return s.skipReason === ALREADY_CLEARED ? 'already cleared — trip charge' : 'skipped — ' + (s.skipReason || 'no reason given');
    const inches = num(s.inchesCleared, null);
    const lbs = num(s.saltLbs, null), bags = num(s.saltBags, null);
    return [s.saltOnly ? 'salt only' : '', inches != null ? inches + '"' : '',
      lbs != null ? lbs + ' lb' : bags != null ? bags + ' bag' + (bags === 1 ? '' : 's') : '',
      s.departedAt ? clockTime(s.departedAt) : '',
      s.fixedAt ? 'fixed' : ''].filter(Boolean).join(' · ');
  }

  // The skip reasons, as big buttons in place of Arrive / Skip.
  function skipChoices(sid) {
    return '<div class="skip-why" role="group" aria-label="Why is it being skipped?">' +
      '<div class="skip-why-q">Why skip it?</div>' +
      (saltRun()
        ? '<button type="button" class="btn skip-why-btn skip-cleared" onclick="skipNoSalt(\'' + sid + '\')">' +
            '🧂 Didn’t need salt<small>Dry, bare or already salted — nothing billed</small></button>'
        : '<button type="button" class="btn skip-why-btn skip-cleared" onclick="skipCleared(\'' + sid + '\')">' +
            '🚗 Already cleared when we got here<small>They get a trip charge on their bill</small></button>') +
      SKIP_REASONS.map((r, i) => '<button type="button" class="btn skip-why-btn" onclick="skipWhy(\'' + sid + '\',' + i + ')">' +
        esc(r) + '</button>').join('') +
      '<button type="button" class="btn skip-why-btn" onclick="skipWhy(\'' + sid + '\',-1)">Other…</button>' +
      '<button type="button" class="btn skip-why-cancel" onclick="skipCancel()">Cancel — don’t skip</button>' +
    '</div>';
  }

  // ---------------------------------------------------------- reordering
  //
  // Only a stop nobody has started can move (see moveStop).
  const movesFree = s => !!s && !s.arrivedAt && !s.skipped;

  // "↕ Reorder stops" above the list, or -- while reordering -- what to do
  // and Done. Offered only with two or more stops that can still move.
  function orderBarHtml(movable, on) {
    if (on) {
      return '<div class="stop-order on" role="group" aria-label="Reorder stops">' +
        '<span class="stop-order-say">Drag <b aria-hidden="true">⠿</b> to move a stop, or tap ▲ ▼. Ones already started stay where they are.</span>' +
        '<button type="button" class="btn btn-filled btn-sm stop-order-btn" onclick="stopReorder(false)">✓ Done</button>' +
      '</div>';
    }
    return movable >= 2
      ? '<div class="stop-order"><button type="button" class="btn btn-sm stop-order-btn" onclick="stopReorder(true)">↕ Reorder stops</button></div>'
      : '';
  }

  // A stop while reordering: one line -- its number, name and address (or
  // how it went), and the arrows for one that can still move. `before` and
  // `after` are its neighbours in the list. Crew testing, 16 Oct 2026: ▼ on
  // the last stop did nothing at all, and ▲ into a stop being worked said
  // "That stop is already done". So an arrow with nowhere to go (the first
  // stop's ▲, the last one's ▼) is not there -- its place kept, so the other
  // lines up -- and one that would swap with a started stop is greyed, and
  // says why when it is tapped (moveStop), rather than nothing.
  function reorderRow(s, before, after, place) {
    const a = accountFor(s), sid = safeId(s.id);
    const state = s.skipped ? 'skipped' : s.departedAt ? 'done' : s.arrivedAt ? 'onsite' : 'todo';
    const name = a.name || s.accountId;
    const pass = num(s.pass, 1);
    const moves = movesFree(s);
    const sub = moves ? (a.address || '') : state === 'onsite' ? 'on site now' : rowFigures(s);
    const arrow = (delta, next, sign, word) => !next
      ? '<span class="stop-move-none" aria-hidden="true"></span>'
      : '<button type="button" data-move="' + delta + '" ' +
        'onclick="moveStop(\'' + sid + '\',' + delta + ')" aria-label="Move ' + esc(name) + ' ' + word + '"' +
        (movesFree(next) ? '' : ' class="stop-move-held" aria-disabled="true" title="' + esc(heldWords(next)) + '"') +
        '>' + sign + '</button>';
    return '<div class="stop ' + state + ' stop-ro" id="stop-' + sid + '"' + (moves ? ' data-drag-row="' + sid + '"' : '') + '>' +
      (moves ? '<span class="drag-grip" data-drag-grip title="Drag to move" aria-hidden="true">⠿</span>' : '<span class="drag-grip none" aria-hidden="true"></span>') +
      '<span class="stop-num">' + place + '</span>' +
      '<span class="stop-ro-main"><span class="stop-ro-name">' + esc(name) +
          (pass > 1 ? ' <small>pass ' + pass + '</small>' : '') + '</span>' +
        (sub ? '<span class="stop-ro-sub">' + esc(sub) + '</span>' : '') + '</span>' +
      (moves ? '<span class="stop-move">' +
          arrow(-1, before, '&#9650;', 'earlier') +
          arrow(1, after, '&#9660;', 'later') +
        '</span>' : '') +
    '</div>';
  }
  // Why a stop cannot be moved past: in its own words, for the stop it is.
  function heldWords(s) {
    return s.skipped ? 'That stop was skipped — it stays where it is'
      : s.departedAt ? 'That stop is done — it stays where it is'
      : 'That stop is being worked — it stays where it is';
  }

  window.stopReorder = function (on) {
    reordering = on && storm ? storm.id : null;
    skipping = null;              // a skip question left open is put away
    // Back from it: to the stop being worked, as when the storm opens.
    if (!reordering) scrollWanted = true;
    render();
  };

  function renderStop(s, nextId, place) {
    const a = accountFor(s);
    const sid = safeId(s.id);
    const state = s.skipped ? 'skipped' : s.departedAt ? 'done' : s.arrivedAt ? 'onsite' : 'todo';
    const finished = state === 'done' || state === 'skipped';
    const mins = minutesBetween(s.arrivedAt, s.departedAt);
    const miles = num(s.driveMiles, null);
    const pass = num(s.pass, 1);
    // "pass 1" too once the account has a second visit, so the two read apart.
    const passTag = pass > 1 || Object.values(stops).some(x => x.accountId === s.accountId && x.id !== s.id);
    const num1 = '<span class="stop-num">' + place + '</span>';
    // Every stop carries id "stop-<stop id>", folded or not, so other
    // screens (Home) can point at one.
    const elId = 'stop-' + sid;

    // Finished and not opened: one line, tap to open.
    if (finished && !opened[s.id] && fixing !== s.id) {
      return '<div class="stop ' + state + ' folded" id="' + elId + '">' +
        '<button type="button" class="stop-row" onclick="stopOpen(\'' + sid + '\')" aria-expanded="false">' +
          num1 +
          '<span class="stop-row-main"><span class="stop-row-name">' + esc(a.name || s.accountId) +
            (passTag ? ' <small>pass ' + pass + '</small>' : '') + '</span>' +
            '<span class="stop-row-figs">' + esc(rowFigures(s)) + '</span></span>' +
          '<span class="stop-chev" aria-hidden="true">›</span>' +
        '</button></div>';
    }

    let actions;
    if (s.skipped && fixing === s.id && s.skipReason === ALREADY_CLEARED) {
      actions = '<div class="stop-times-fix"><label>Got there<input type="time" id="st-tin-' + sid + '" value="' +
          esc(drafts['st-tin-' + sid] != null ? drafts['st-tin-' + sid] : hm(s.arrivedAt || s.skippedAt)) + '" oninput="stepperTyped(this)"></label></div>' +
        '<div class="hint">Their trip charge says this time.</div>' +
        '<button class="btn btn-filled btn-sm" onclick="saveClearedTime(\'' + sid + '\')">Save</button>' +
        '<button class="btn btn-sm" onclick="cancelFix()">Cancel</button>';
    } else if (s.skipped) {
      actions = '<button class="btn btn-sm" onclick="unskipStop(\'' + sid + '\')">' +
        (s.skipReason === ALREADY_CLEARED ? 'Undo — it wasn’t already cleared' : 'Undo skip') + '</button>' +
        (s.skipReason === ALREADY_CLEARED ? '<button class="btn btn-sm" onclick="fixStop(\'' + sid + '\')">✏️ Fix the time</button>' : '');
    } else if (!s.arrivedAt) {
      actions = skipping === s.id ? skipChoices(sid)
        : '<button class="btn-stop arrive" onclick="arriveStop(\'' + sid + '\')">Arrive</button>' +
          '<button class="btn btn-sm stop-skip" onclick="skipStop(\'' + sid + '\')">Skip</button>' +
          // A visit put in after the first (Go back, Run the route again)
          // that isn't needed after all comes off the list (notNeeded).
          (pass > 1 || s.addedAt ? '<div class="stop-undo-row"><button class="btn btn-sm stop-not-here" onclick="notNeeded(\'' + sid + '\')">Not needed — take it off</button></div>' : '');
    } else if (!s.departedAt) {
      // Numbers are captured here, on the card, at the moment they are known --
      // steppers for gloved hands, and the field itself accepts typing for
      // anything the steppers make slow (13.5 inches, 11 bags).
      actions =
        visitKindPart(sid, s, a) +
        inchesPart(sid, s, a) +
        saltPart(sid, s, a) +
        '<button class="btn-stop depart" onclick="departStop(\'' + sid + '\')">Depart</button>' +
        // Arrive tapped on the wrong card, or too soon: taken back, not
        // left to bill a visit that never happened. Got there and someone
        // had cleared it already: a trip charge, nothing else (skipCleared).
        '<div class="stop-undo-row"><button class="btn btn-sm stop-not-here" onclick="notHere(\'' + sid + '\')">Not here — undo arrive</button>' +
          (saltRun()
            ? '<button class="btn btn-sm stop-not-here" onclick="skipNoSalt(\'' + sid + '\')">🧂 Didn’t need salt — nothing to do</button>'
            : '<button class="btn btn-sm stop-not-here" onclick="skipCleared(\'' + sid + '\')">🚗 Already cleared — nothing to do</button>') + '</div>';
    } else if (fixing === s.id) {
      // Departed with the wrong number in a box: put right while the storm
      // is still open (once it is closed, the bill is the office's).
      actions =
        timesPart(sid, s) +
        visitKindPart(sid, s, a) +
        inchesPart(sid, s, a) +
        saltPart(sid, s, a) +
        '<button class="btn btn-filled btn-sm" onclick="saveFix(\'' + sid + '\')">Save</button>' +
        '<button class="btn btn-sm" onclick="cancelFix()">Cancel</button>';
    } else {
      // Going back here: as the very next stop, or at the end. One already
      // on the list is pointed to instead.
      const waiting = Object.values(stops).find(x => x.accountId === s.accountId && isWaiting(x));
      actions = (waiting
        ? '<button class="btn btn-sm" onclick="YDStorm.focusStop(\'' + safeId(waiting.id) + '\')">↩ Going back — stop ' +
            (sortedStops().indexOf(waiting) + 1) + '</button>'
        : '<button class="btn btn-sm" onclick="goBack(\'' + safeId(s.accountId) + '\',\'next\')">↩ Go back here next</button>' +
          '<button class="btn btn-sm" onclick="goBack(\'' + safeId(s.accountId) + '\',\'end\')">Another visit at the end</button>') +
        '<button class="btn btn-sm" onclick="fixStop(\'' + sid + '\')">✏️ Fix the times or numbers</button>';
    }

    const headInner = num1 +
      '<span class="stop-name">' + esc(a.name || s.accountId) + '</span>' +
      (passTag ? '<span class="snow-tag trigger">pass ' + pass + '</span>' : '') +
      (keepsOpen(a) ? '<span class="snow-tag keepopen">↩ keep open</span>' : '') +
      (a.serviceWindow === 'morning' ? '<span class="snow-tag hold">by morning</span>' : '') +
      (window.YDSnow && YDSnow.saltTag ? YDSnow.saltTag(a, false) : (a.saltApplies ? '<span class="snow-tag salt">salt</span>' : ''));
    // A finished stop opened from its line folds back from its heading.
    const head = finished && fixing !== s.id
      ? '<button type="button" class="stop-head stop-head-btn" onclick="stopOpen(\'' + sid + '\')" aria-expanded="true">' +
          headInner + '<span class="stop-chev open" aria-hidden="true">›</span></button>'
      // No arrows here: they are in Reorder (reorderRow), so the name has
      // the width.
      : '<div class="stop-head">' + headInner + '</div>';
    // The big Directions button on the stop being worked and the next one.
    // The address is words, not a link: the little "maps" link that was on
    // every card did what Directions does, and a glove brushing the address
    // threw the driver out to the map mid-storm.
    const dirUrl = (state === 'onsite' || s.id === nextId) ? directionsUrl(a) : '';
    const addr = [a.address || '', miles != null ? miles + ' mi' : ''].filter(Boolean).join(' · ');

    return '<div class="stop ' + state + (s.id === nextId ? ' next' : '') + '" id="' + elId + '">' +
      head +
      (addr ? '<div class="stop-addr">' + esc(addr) + '</div>' : '') +
      (dirUrl ? '<a class="stop-dir" href="' + esc(dirUrl) + '" target="_blank" rel="noopener">🧭 Directions</a>' : '') +
      // The customer's phone and email, for whoever may see them (the crew
      // lead: "is it all right to move your car?").
      (window.YDSnow && YDSnow.contactHtml ? YDSnow.contactHtml(s.accountId) : '') +
      // Who put a going back in, and when -- a second truck sees why its
      // next stop changed.
      (isWaiting(s) && s.addedAt ? '<div class="stop-times">↩ Put in' + (s.addedByName ? ' by ' + esc(s.addedByName) : '') +
        ' at ' + clockTime(s.addedAt) + '</div>' : '') +
      (a.areaNotes ? '<div class="stop-notes">' + esc(a.areaNotes) + '</div>' : '') +
      // Its bird's-eye map, with what to watch for in words (snowmap.js).
      (window.YDSnowMap && a.siteMap ? YDSnowMap.cardLine(s.accountId, a) : '') +
      (s.arrivedAt ? '<div class="stop-times">in ' + clockTime(s.arrivedAt) +
        (s.departedAt ? ' · out ' + clockTime(s.departedAt) + ' · <strong>' + mins + ' min</strong>' +
          // What went on the record, so a wrong one can be seen and fixed.
          (s.saltOnly ? ' · salt only' : '') +
          (num(s.inchesCleared, null) != null ? ' · ' + num(s.inchesCleared, 0) + '"' : '') +
          (saltWords(s) ? ' · ' + saltWords(s) : '') +
          (s.fixedAt ? ' · fixed' : '') +
          // The times as they were tapped, once they have been put right.
          (s.tappedIn || s.tappedOut ? '<br><span class="muted">tapped in ' + clockTime(s.tappedIn || s.arrivedAt) + ', out ' + clockTime(s.tappedOut || s.departedAt) + '</span>' : '') : '') +
        '</div>' : '') +
      (s.skipped ? '<div class="stop-times">' + (s.skipReason === ALREADY_CLEARED
        ? '🚗 Already cleared when the crew got there' + (s.skippedAt ? ' (' + clockTime(s.skippedAt) + ')' : '') + ' — trip charge'
        : 'skipped — ' + esc(s.skipReason || 'no reason given')) + '</div>' : '') +
      '<div class="stop-actions">' + actions + '</div>' +
    '</div>';
  }

  // Firestore applies a write to the local cache immediately, but the promise
  // it hands back only settles when the SERVER acknowledges it. Awaiting that
  // means the interface waits for signal -- so with no bars, Start Storm built
  // the route locally and then sat there looking broken until a connection
  // came back. On a snow night that is the whole app appearing dead.
  //
  // So: send the write, never block the interface on it, and let the local
  // listener redraw. The queued write reaches the server on its own later.
  // `onRefused`: what to do instead when the rules refuse it (a Depart on a
  // storm closed meanwhile: sent to the office as a visit to add).
  function writeSoon(promise, what, onRefused) {
    Promise.resolve(promise).catch(e => {
      // Refused is not the same as "not sent yet". The usual case is a crew
      // member departing a stop after the owner has already closed the storm:
      // the phone showed the stop as done while the server kept the old one.
      if (e && e.code === 'permission-denied') {
        console.error('[storm] ' + what + ' refused by the rules');
        if (onRefused) onRefused();
        else showToast('Not saved — this storm has been closed');
      } else {
        console.warn('[storm] ' + what + ' not yet on the server:', (e && (e.code || e.message)));
      }
    });
  }

  // ---------------------------------------------------------------- actions

  // `quiet`: nothing on screen changes (a location fix -- the position is
  // kept as evidence and never shown), so the list is not redrawn under a
  // gloved thumb for it.
  async function writeStop(id, patch, quiet) {
    // A location fix can land seconds after the storm was closed or changed.
    if (!storm || !stops[id]) return;
    Object.assign(stops[id], patch);              // show it immediately
    if (!quiet) render();
    const stormId = storm.id, s = Object.assign({}, stops[id]);
    writeSoon(window.YDDb.put('storms/' + stormId + '/stops', id, patch), 'stop update',
      patch.departedAt && !patch.fixedAt ? () => missedVisit(stormId, s, patch) : null);
  }
  // A Depart that reached the server only after the storm was closed (made
  // with no signal, the owner closing meanwhile): refused, the visit was
  // left off the bill and its figures lost. Sent to the office instead as
  // a change to the visit -- approving it adds it to the bill (billing.js
  // fixVisit puts in a visit the bill does not have).
  function missedVisit(stormId, s, p) {
    const u = (window.YDAuth && window.YDAuth.user) || null;
    if (!u) return;
    const rid = 'cr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const rec = {
      type: 'stopFigures', stormId: stormId, targetId: s.id, targetPath: 'storms/' + stormId + '/stops/' + s.id,
      accountId: s.accountId || '', accountName: accountFor(s).name || '',
      requestedBy: u.uid, requestedByName: u.displayName || u.email || '',
      reason: ('Departed ' + clockTime(p.departedAt) + ' — the storm was closed before it got through, so this visit is not on its bill').slice(0, 300),
      status: 'pending',
      before: { inchesCleared: null, saltLbs: null },
      after: { inchesCleared: num(p.inchesCleared, 0), saltLbs: num(p.saltLbs, 0) },
      createdAt: new Date().toISOString(),
    };
    Promise.resolve(window.YDDb.put('changeRequests', rid, rec)).catch(e =>
      console.warn('[storm] missed visit not sent:', (e && e.code) || e));
    showToast('The storm was closed before this Depart got through — sent to the office to add to the bill', 8000);
  }

  // Who tapped Arrive and Depart is saved with the time (arrivedBy /
  // departedBy, the uid): it tells this phone which stop is its own, and
  // the office who was there.
  window.arriveStop = async function (id) {
    let s = stops[id];
    if (!storm || !s || s.arrivedAt || s.skipped) return;
    const me = myUid();
    // Still on site somewhere else: nearly always a forgotten Depart, or
    // Arrive tapped on the wrong card.
    const here = me && Object.values(stops).find(x => x.id !== id && x.arrivedAt && !x.departedAt && !x.skipped && x.arrivedBy === me);
    if (here) {
      if (!(await ydConfirm('You are still on site at ' + nameOf(here) + ' — nobody has departed it.',
          { title: 'Arrive at ' + nameOf(s) + ' as well?', ok: 'Arrive here too', cancel: 'Not yet' }))) return;
      s = stops[id];
      if (!storm || !s || s.arrivedAt || s.skipped) return;
    }
    const at = new Date().toISOString();
    if (skipping === id) skipping = null;
    scrollWanted = id;                     // this card, now its boxes are open
    writeStop(id, { arrivedAt: at, arrivedBy: me || null });
    locate(id, 'arrive', at);
    undoOr('Arrived at ' + nameOf(s) + ' · ' + clockTime(at), () => {
      const x = stops[id];
      if (!x || x.arrivedAt !== at || x.departedAt) return;
      takeBackArrival(id);
    });
  };

  function takeBackArrival(id) {
    delete drafts['st-inches-' + id]; delete drafts['st-lbs-' + id];
    writeStop(id, { arrivedAt: null, arrivedBy: null, arriveLat: null, arriveLng: null });
  }

  // "Not here — undo arrive": the arrival taken back. With Undo after it
  // where the app has one, else asked first -- the time would be lost.
  window.notHere = function (id) {
    const s = stops[id];
    if (!storm || !s || !s.arrivedAt || s.departedAt) return;
    // Never undefined in a write: a field that was missing comes back as null.
    const was = { arrivedAt: s.arrivedAt, arrivedBy: s.arrivedBy || null,
                  arriveLat: num(s.arriveLat, null), arriveLng: num(s.arriveLng, null) };
    takeBackArrival(id);
    undoOr('Arrival at ' + nameOf(s) + ' taken back', () => {
      const x = stops[id];
      if (!x || x.arrivedAt || x.skipped) return;
      writeStop(id, was);
    });
  };

  // The salt part of a stop being worked. A property that gets no salt
  // shows that in red instead of a salt box, so nobody salts it out of
  // habit -- no salt is recorded for it -- with one deliberate way to say
  // they did anyway (the customer asked on the spot). A paw-salt property
  // says so over its box. One that takes salt only when it is needed says
  // that instead of "every visit", and its 0 reads "Not needed this time".
  const saltAnyway = {};      // stop id -> the crew said they salted a no-salt property

  // Plowed, or salt only (Jonah, 1 Dec 2026: "salt only visits are billed
  // for just the price of salt"). Picked on the stop, this phone only until
  // Depart writes it (saltOnly); a salt-only run starts every stop on salt
  // only, a plowing storm on plowed. Offered wherever salt can go down.
  const saltOnlyPick = {};    // stop id -> true / false, tapped on this phone
  const saltRun = () => !!(storm && storm.kind === 'salt');
  function canSaltOnly(s, a) {
    const kind = window.YDSnow && YDSnow.saltKindOf ? YDSnow.saltKindOf(a) : '';
    return kind !== 'none' || !!saltAnyway[s.id] || num(s.saltLbs, 0) > 0;
  }
  function saltOnlyNow(s) {
    if (!s || !canSaltOnly(s, accountFor(s))) return false;
    if (Object.prototype.hasOwnProperty.call(saltOnlyPick, s.id)) return !!saltOnlyPick[s.id];
    if (s.departedAt) return !!s.saltOnly;
    return saltRun();
  }
  function visitKindPart(sid, s, a) {
    if (!canSaltOnly(s, a)) return '';
    const on = saltOnlyNow(s);
    const btn = (only, words) => '<button type="button" class="visit-kind-btn' + (on === only ? ' on' : '') + '" aria-pressed="' + (on === only) + '" ' +
      'onclick="visitKind(\'' + sid + '\',' + only + ')">' + words + '</button>';
    return '<div class="visit-kind" role="group" aria-label="What was done here">' +
      btn(false, '❄️ Plowed') + btn(true, '🧂 Salt only — no plowing') + '</div>';
  }
  // The depth box: the inches cleared, or on a salt-only visit the snow
  // there (under 1", chips to match).
  function inchesPart(sid, s, a) {
    const only = saltOnlyNow(s);
    return stepper(sid, 'inches', only ? 'Snow there (inches)' : 'Inches cleared', num(s.inchesCleared, ''), 0.5) +
      inchChips(sid, s, only ? SALT_ONLY_CHIPS : null);
  }
  window.visitKind = async function (id, only) {
    if (!stops[id]) return;
    if (!only && saltRun() && saltOnlyNow(stops[id]) &&
        !(await ydConfirm('This is a salt run. Plowed bills their full plowing price for this visit — only if you plowed here.',
          { title: 'Did you plow here?', ok: 'Yes, we plowed', cancel: 'No — salt only' }))) return;
    if (!stops[id]) return;
    saltOnlyPick[id] = !!only;
    render();
  };
  function saltPart(sid, s, a) {
    const kind = window.YDSnow && YDSnow.saltKindOf ? YDSnow.saltKindOf(a) : '';
    if (kind === 'none' && !saltAnyway[s.id] && !(num(s.saltLbs, 0) > 0)) {
      return '<div class="salt-warn none">🚫 <b>No salt here.</b> Don’t put any down at this property.</div>' +
        '<button type="button" class="btn btn-sm salt-anyway" onclick="saltAnywayOn(\'' + sid + '\')">They asked for salt today</button>';
    }
    const salts = kind === 'regular' || kind === 'paw';
    const needed = salts && !!(window.YDSnow && YDSnow.saltAsNeeded && YDSnow.saltAsNeeded(a));
    return (kind === 'paw' ? (needed
        ? '<div class="salt-warn paw">🐾 <b>Paw-friendly salt only, and only if it’s icy after plowing.</b> Skip it if it’s bare or just wet. Never rock salt here.</div>'
        : '<div class="salt-warn paw">🐾 <b>Paw-friendly salt only, every visit.</b> Never rock salt here.</div>')
      : kind === 'regular' ? (needed
        ? '<div class="salt-note">🧂 <b>Salt only if it’s icy after plowing</b> — skip it if it’s bare or just wet. Not every visit.</div>'
        : '<div class="salt-note">🧂 Salt goes down here every visit.</div>')
      : kind === 'none' ? '<div class="salt-warn none">🚫 This property doesn’t get salt — only if they asked for it today.</div>' : '') +
      stepper(sid, 'lbs', kind === 'paw' ? 'Paw salt used (lbs)' : 'Salt used (lbs)', num(s.saltLbs, ''), SALT_STEP) +
      saltChips(sid, s, saltOnlyNow(s) ? null : needed ? '🚫 Not needed this time' : salts ? '🚫 Didn’t salt this time' : '');
  }
  window.saltAnywayOn = function (id) {
    if (!stops[id]) return;
    saltAnyway[id] = true;
    render();
    const box = document.getElementById('st-lbs-' + id);
    if (box) box.focus();
  };

  // Both boxes must hold a number before a stop is saved: what is in them is
  // what the customer is billed. Says which one is missing and puts the
  // cursor in it. A no-salt property has no salt box (saltPart): none went down.
  function boxesFilled(id) {
    const empty = el => !el || el.value.trim() === '' || isNaN(parseFloat(el.value));
    const inBox = document.getElementById('st-inches-' + id);
    if (empty(inBox)) {
      showToast('Put in the inches cleared here');
      if (inBox) inBox.focus();
      return false;
    }
    const box = document.getElementById('st-lbs-' + id);
    if (box && empty(box)) {
      showToast('Put in the salt used, in pounds — 0 if none');
      if (box) box.focus();
      return false;
    }
    // A salt-only visit is the salt: with none down there was no visit.
    const s = stops[id];
    if (s && saltOnlyNow(s) && !(box && parseFloat(box.value) > 0)) {
      showToast(saltRun() ? 'Salt only: put in the salt put down, in pounds — none needed? Tap Didn’t need salt'
        : 'Salt only: put in the salt put down, in pounds — or tap Plowed if you plowed');
      if (box) box.focus();
      return false;
    }
    return true;
  }

  window.departStop = function (id) {
    if (!boxesFilled(id)) return;
    const s = stops[id];
    if (!storm || !s || s.departedAt) return;
    const inches = readStepper(id, 'inches', 0);
    const lbs = readStepper(id, 'lbs', 0);
    const only = saltOnlyNow(s);
    delete drafts['st-inches-' + id]; delete drafts['st-lbs-' + id]; delete saltOnlyPick[id];
    const at = new Date().toISOString();
    scrollWanted = true;
    holdDone();
    // saltOnly written every time (null when plowed): the write merges.
    writeStop(id, { departedAt: at, departedBy: myUid() || null, inchesCleared: inches, saltLbs: lbs, saltOnly: only || null });
    locate(id, 'depart', at);
    undoOr('Departed ' + nameOf(s) + ' — ' + (only ? 'salt only, ' + lbs + ' lb' : inches + '", ' + lbs + ' lb salt'), () => {
      const x = stops[id];
      if (!x || x.departedAt !== at) return;
      // Back on site, with what was typed still in the boxes.
      drafts['st-inches-' + id] = String(inches); drafts['st-lbs-' + id] = String(lbs);
      saltOnlyPick[id] = only;
      scrollWanted = id;
      writeStop(id, { departedAt: null, departedBy: null, inchesCleared: null, saltLbs: null, saltOnly: null,
                      departLat: null, departLng: null });
    });
  };

  // A finished stop's line opened or folded again (this phone only).
  window.stopOpen = function (id) {
    if (!stops[id]) return;
    if (opened[id]) delete opened[id]; else opened[id] = true;
    render();
  };

  // ------------------------------------------------------ putting times right
  //
  // Jonah (31 Dec 2026): "make it so times can be adjusted for houses on snow
  // route after theyve been completed in case crew got times wrong." On the
  // first real storm two stops read ten seconds long -- Arrive and Depart
  // tapped one after the other on the way out -- and time on site is what an
  // hourly customer pays for, and the arrival what every bill says.
  // A time box holds hours and minutes only. The day is worked out: the
  // arrival is the one nearest the time it replaces (a storm runs past
  // midnight), and the leaving the first such time after it.
  const LONGEST_VISIT_MS = 12 * 3600e3;
  function hm(iso) {
    const d = new Date(iso || '');
    return isNaN(d) ? '' : two(d.getHours()) + ':' + two(d.getMinutes());
  }
  function atDay(hhmm, ref, plus) {
    const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || '');
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    const d = new Date(ref);
    // Local parts, so a clock change overnight does not move it an hour.
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (plus || 0), +m[1], +m[2]);
  }
  function nearest(hhmm, refIso) {
    const ref = Date.parse(refIso);
    if (!isFinite(ref)) return null;
    let best = null;
    [-1, 0, 1].forEach(p => {
      const d = atDay(hhmm, ref, p);
      if (d && (!best || Math.abs(d - ref) < Math.abs(best - ref))) best = d;
    });
    return best;
  }
  // What the two boxes say for a visit that was `wasIn` to `wasOut`:
  // { in, out, moved } or { error }. A box left as it was keeps its seconds.
  function spanFrom(inHm, outHm, wasIn, wasOut) {
    if (!String(inHm || '').trim() || !String(outHm || '').trim()) return { error: 'Put in both times' };
    const sameIn = inHm === hm(wasIn), sameOut = outHm === hm(wasOut);
    if (sameIn && sameOut) return { in: wasIn, out: wasOut, moved: false };
    const a = sameIn ? new Date(wasIn) : nearest(inHm, wasIn);
    if (!a || isNaN(a)) return { error: 'Those times could not be read' };
    let b = sameOut ? new Date(wasOut) : null;
    if (!b || b <= a) {
      b = atDay(outHm, a, 0);
      // The same minute they got there: in and out, not a day later.
      if (b && outHm === hm(a)) b = new Date(+a);
      else if (b && b <= a) b = atDay(outHm, a, 1);
    }
    if (!b || isNaN(b)) return { error: 'Those times could not be read' };
    if (b - a > LONGEST_VISIT_MS) return { error: 'Check the times — they left after they got there, and within 12 hours' };
    if (b > Date.now() + 2 * 60000) return { error: 'That time hasn’t happened yet' };
    return { in: a.toISOString(), out: b.toISOString(), moved: true };
  }
  function timesPart(sid, s) {
    const box = (k, words, iso) => {
      const id = 'st-' + k + '-' + sid;
      return '<label>' + words + '<input type="time" id="' + id + '" value="' + esc(drafts[id] != null ? drafts[id] : hm(iso)) +
        '" oninput="stepperTyped(this);stopMins(\'' + sid + '\')"></label>';
    };
    return '<div class="stop-times-fix">' + box('tin', 'Got there', s.arrivedAt) + box('tout', 'Left', s.departedAt) +
      '<span class="stop-mins" id="st-mins-' + sid + '">' + esc(minsWords(readSpan(sid, s))) + '</span></div>';
  }
  function readSpan(sid, s) {
    const at = (k, iso) => {
      const id = 'st-' + k + '-' + sid, el = document.getElementById(id);
      return el ? el.value : drafts[id] != null ? drafts[id] : hm(iso);
    };
    return spanFrom(at('tin', s.arrivedAt), at('tout', s.departedAt), s.arrivedAt, s.departedAt);
  }
  const minsWords = sp => (sp.error ? sp.error : minutesBetween(sp.in, sp.out) + ' min there');
  window.stopMins = function (id) {
    const el = document.getElementById('st-mins-' + id), s = stops[id];
    if (el && s) el.textContent = minsWords(readSpan(id, s));
  };
  window.saveClearedTime = function (id) {
    const s = stops[id], el = document.getElementById('st-tin-' + id);
    if (!s || !storm || !s.skipped || !el) { fixing = null; render(); return; }
    const was = s.arrivedAt || s.skippedAt;
    if (el.value === hm(was)) { cancelFix(); return; }
    const d = nearest(el.value, was);
    if (!d) { showToast('Put in the time they got there'); el.focus(); return; }
    if (d > Date.now() + 2 * 60000) { showToast('That time hasn’t happened yet'); return; }
    const at = d.toISOString();
    const patch = { fixedAt: new Date().toISOString(), fixedBy: myUid() || '', tappedIn: s.tappedIn || was };
    // Arrived first and then marked cleared, or marked from the road: the
    // time their bill says is the arrival where there is one (closeStorm).
    if (s.arrivedAt) { patch.arrivedAt = at; if (!s.skippedAt || at > s.skippedAt) patch.skippedAt = at; }
    else patch.skippedAt = at;
    delete drafts['st-tin-' + id];
    fixing = null; delete opened[id];
    writeStop(id, patch);
    showToast('Fixed — got to ' + nameOf(s) + ' at ' + clockTime(at));
  };

  // Fixing a departed stop's figures (the storm still open). The rules let
  // the crew write numbers to a stop until the storm is closed.
  window.fixStop = function (id) { fixing = id; opened[id] = true; render(); };
  window.cancelFix = function () {
    if (fixing) { ['inches', 'lbs', 'tin', 'tout'].forEach(k => { delete drafts['st-' + k + '-' + fixing]; }); delete saltOnlyPick[fixing]; }
    fixing = null; render();
  };
  window.saveFix = function (id) {
    const s = stops[id];
    if (!s || !storm) { fixing = null; render(); return; }
    const span = readSpan(id, s);
    if (span.error) { showToast(span.error); return; }
    if (!boxesFilled(id)) return;
    const inches = readStepper(id, 'inches', num(s.inchesCleared, 0));
    const lbs = readStepper(id, 'lbs', num(s.saltLbs, 0));
    const only = saltOnlyNow(s);
    ['inches', 'lbs', 'tin', 'tout'].forEach(k => { delete drafts['st-' + k + '-' + id]; });
    delete saltOnlyPick[id];
    fixing = null;
    delete opened[id];          // back to its line, which shows the new figures
    const me = (window.YDAuth && window.YDAuth.user) || {};
    const patch = { inchesCleared: inches, saltLbs: lbs, saltOnly: only || null, fixedAt: new Date().toISOString(), fixedBy: me.uid || '' };
    // The times put right, with the ones first tapped kept beside them.
    if (span.moved) Object.assign(patch, { arrivedAt: span.in, departedAt: span.out,
      tappedIn: s.tappedIn || s.arrivedAt || null, tappedOut: s.tappedOut || s.departedAt || null });
    writeStop(id, patch);
    showToast('Fixed — ' + (span.moved ? clockTime(span.in) + ' to ' + clockTime(span.out) + ', ' : '') +
      (only ? 'salt only, ' + lbs + ' lb' : inches + '", ' + lbs + ' lb salt'));
  };

  // Skip shows the reasons as buttons on the card; one more tap says why.
  window.skipStop = function (id) {
    if (!stops[id]) return;
    skipping = id;
    render();
  };
  window.skipCancel = function () { skipping = null; render(); };
  window.skipWhy = async function (id, i) {
    let s = stops[id];
    if (!storm || !s || s.arrivedAt) { skipping = null; render(); return; }
    let why = SKIP_REASONS[i];
    const skippedAt = new Date().toISOString();
    if (i === -1) {
      const typed = await ydPrompt('', '', { title: 'Why is ' + nameOf(s) + ' being skipped?', placeholder: 'In a few words', ok: 'Skip it' });
      if (typed === null) return;
      why = typed.trim().slice(0, 200) || 'Other';
      s = stops[id];
      if (!storm || !s || s.arrivedAt) { skipping = null; render(); return; }
    }
    if (!why) return;
    skipping = null;
    holdDone();
    // When: the last property skipped after driving there ends the night
    // there, not at the departure before it (doneAtMs, autoclock.py).
    writeStop(id, { skipped: true, skipReason: why, skippedAt: skippedAt });
    undoOr('Skipped ' + nameOf(s) + ' — ' + why, () => {
      const x = stops[id];
      if (!x || !x.skipped || x.skipReason !== why) return;
      writeStop(id, { skipped: false, skipReason: null, skippedAt: null });
    });
  };

  window.unskipStop = function (id) {
    writeStop(id, { skipped: false, skipReason: null, skippedAt: null, skipLat: null, skipLng: null });
  };

  // Got there and it was already cleared (before Arrive, or after it): a
  // skip that bills a trip charge (closeStorm). Where the phone was is kept
  // with it, as Arrive and Depart keep theirs -- the answer if a customer
  // asks whether anyone came. One tapped on the site stays arrived, so its
  // Undo puts the visit back on site.
  function skipNothingToDo(id, reason, words) {
    const s = stops[id];
    if (!storm || !s || s.departedAt || s.skipped) { skipping = null; render(); return; }
    skipping = null;
    holdDone();
    const at = new Date().toISOString();
    delete drafts['st-inches-' + id]; delete drafts['st-lbs-' + id]; delete saltOnlyPick[id];
    writeStop(id, { skipped: true, skipReason: reason, skippedAt: at });
    locate(id, 'skip', at);
    undoOr(nameOf(s) + words, () => {
      const x = stops[id];
      if (!x || !x.skipped || x.skipReason !== reason || x.skippedAt !== at) return;
      writeStop(id, { skipped: false, skipReason: null, skippedAt: null, skipLat: null, skipLng: null });
    });
  }
  window.skipCleared = id => skipNothingToDo(id, ALREADY_CLEARED, ' already cleared — they get a trip charge');
  window.skipNoSalt = id => skipNothingToDo(id, NO_SALT, ' — didn’t need salt, nothing billed');

  // Reordering uses arrows rather than dragging. The spec said drag, and on a
  // desktop drag is nicer -- but this list is worked on a phone, one-handed,
  // with gloves, and a drag that needs a precise press-hold-move is the wrong
  // gesture for that. Two taps always work.
  //
  // Only stops not yet started can move. Once someone has arrived, the order
  // is a record of what happened rather than a plan.
  //
  // The arrows are shown only in Reorder (stopReorder), where the stop just
  // moved is kept under the thumb that moved it: the list scrolls with it,
  // so ▲ tapped again moves the same stop again -- not the one it swapped
  // places with, which would otherwise now be under the thumb.
  window.moveStop = async function (id, delta) {
    if (!storm) return;
    const list = Object.values(stops).sort((a, b) => a.order - b.order);
    const i = list.findIndex(s => s.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= list.length) return;
    // Started since the list was drawn (someone arrived), or the one it
    // would swap with has been: said so, in the words for what it is.
    if (!movesFree(list[i])) { showToast(heldWords(list[i]).replace('That stop', 'This stop')); return; }
    if (!movesFree(list[j])) { showToast(heldWords(list[j])); return; }

    const rowTop = () => {
      const n = document.getElementById('stop-' + safeId(id));
      return n ? n.getBoundingClientRect().top : null;
    };
    const was = rowTop();
    const a = list[i], b = list[j];
    const ao = a.order, bo = b.order;
    a.order = bo; b.order = ao;                      // show it at once
    render();
    const now = rowTop();
    if (was != null && now != null && now !== was) window.scrollBy({ top: now - was, left: 0, behavior: 'instant' });
    // A keyboard's place goes with it too.
    const again = document.querySelector('#stop-' + safeId(id) + ' [data-move="' + delta + '"]');
    if (again && !again.disabled && again.focus) again.focus({ preventScroll: true });
    writeSoon(window.YDDb.putMany([
      ['storms/' + storm.id + '/stops', a.id, { order: bo }],
      ['storms/' + storm.id + '/stops', b.id, { order: ao }],
    ]), 'reorder');
  };

  // Dragged into a new place (dragorder.js): the stops nobody has started, in
  // the order they now stand, take the places those stops had -- so one
  // already started stays where it is. One write for the lot.
  function dropStops(ids) {
    if (!storm) { render(); return; }
    const free = sortedStops().filter(movesFree);
    const places = free.map(s => num(s.order, 0));
    // Two with the same place (put in by two phones at once) are told apart.
    for (let i = 1; i < places.length; i++) if (places[i] <= places[i - 1]) places[i] = places[i - 1] + 0.001;
    const seq = ids.map(id => free.find(s => safeId(s.id) === id)).filter(Boolean);
    // One put on by another phone meanwhile keeps to the end.
    free.forEach(s => { if (seq.indexOf(s) === -1) seq.push(s); });
    const moved = seq.map((s, i) => ({ s: s, was: num(s.order, 0), now: places[i] })).filter(x => x.was !== x.now);
    if (!moved.length) { render(); return; }
    const stormId = storm.id;
    const put = key => {
      const go = moved.filter(x => stops[x.s.id] && movesFree(stops[x.s.id]));
      go.forEach(x => { stops[x.s.id].order = x[key]; });
      render();
      if (go.length) writeSoon(window.YDDb.putMany(go.map(x => ['storms/' + stormId + '/stops', x.s.id, { order: x[key] }])), 'reorder');
    };
    put('now');
    undoOr('Moved', () => { if (storm && storm.id === stormId) put('was'); });
  }
  if (window.YDDragOrder) YDDragOrder.on('storm', dropStops, () => { renderWaiting = false; render(); });

  // Every pass is a separate billed visit -- that is how a long storm pays.
  // A 14-inch night is not one four-hour visit, it is the route run several
  // times, each one billed at the account's rate. So running the whole route
  // again is a first-class action, not a per-stop afterthought.
  window.anotherRound = async function () {
    if (!storm) return;
    const plan = roundPlan();
    if (!plan.add.length && !plan.back.length) {
      showToast(Object.values(stops).some(s => s.departedAt && !s.skipped) ? 'That pass has already been added' : 'Nothing to run again yet');
      return;
    }
    // For whoever is working the storm, crew too (Jonah, 30 Nov 2026: "some
    // storms will be big enough where we hit houses multiple times. i want
    // the guys to easily be able to do that within 1 storm"). Asked first:
    // it puts a whole route's worth of stops on the list.
    const n = plan.add.length + plan.back.length;
    if (!(await ydConfirm(n + ' more stop' + (n === 1 ? '' : 's') + ' at the end of the list, in route order: another visit at each property worked' +
        (plan.back.length ? ', and the ' + plan.back.length + ' skipped (too little snow, blocked, not needed) put back on' : '') + '.\n\n' +
        (clockedOutByStorm() ? 'You’re clocked back in to the storm. ' : '') +
        'Anyone clocked out when every stop was done gets a button at the top to clock back in.',
        { title: 'Run the route again?', ok: 'Run it again' }))) return;
    if (!storm) return;
    // Worked out again now, not before the question: another phone may have
    // started the next pass while it was open, and its stops are kept.
    const again = roundPlan();
    const writes = again.add.concat(again.back).map(w => ['storms/' + storm.id + '/stops', w.id, w.rec]);
    if (!writes.length) { showToast('That pass has already been added'); return; }
    writes.forEach(w => { stops[w[1]] = Object.assign({ id: w[1] }, stops[w[1]] || {}, w[2]); });
    render();
    writeSoon(window.YDDb.putMany(writes), 'extra round');
    clockBackIn();
    showToast('Route added again — ' + writes.length + ' more stop' + (writes.length === 1 ? '' : 's'));
  };
  // The next round: for each account whose latest visit was worked, a visit
  // one pass past its highest (`add`); one whose latest visit was skipped
  // for a reason that comes back (comesBack: under its trigger -- a 2"
  // account early in a storm that went on to 8" -- blocked, not needed) put
  // back on the list at the end as it was (`back`: its own pass, so its bill
  // still reads right). Route order, starting past the last stop.
  function roundPlan() {
    const list = sortedStops();
    const top = {};
    list.forEach(s => { top[s.accountId] = Math.max(top[s.accountId] || 0, num(s.pass, 1)); });
    let order = maxOrder(list) + 1;
    const add = [], back = [], seen = {};
    const me = myUid(), who = myShortName(), at = new Date().toISOString();
    list.forEach(s => {
      if (seen[s.accountId] || num(s.pass, 1) !== top[s.accountId]) return;     // only the latest pass
      seen[s.accountId] = true;
      if (s.departedAt && !s.skipped) {
        const pass = top[s.accountId] + 1;
        const id = s.accountId + '-p' + pass;
        if (stops[id]) return;
        // Only what a new stop needs. Blank figures in the write (it merges)
        // wiped a pass another phone had already started or finished.
        add.push({ id: id, rec: { accountId: s.accountId, order: order++, pass: pass, driveMiles: num(s.driveMiles, null) } });
      } else if (comesBack(s)) {
        back.push({ id: s.id, rec: { skipped: false, skipReason: null, skippedAt: null, order: order++,
                                     addedBy: me || null, addedByName: who || null, addedAt: at } });
      }
    });
    return { add: add, back: back };
  }

  // An account that is not on tonight's route -- left off by the expected
  // depth (it snowed more than said), on hold when the storm began, or
  // added or switched back on since -- put on it, at the end. There was no
  // way to, short of abandoning the storm and starting again.
  window.addStormStop = async function () {
    if (!ydCan('snow', 'change') || !storm) return;
    const accounts = window.YDSnow ? YDSnow.accounts() : {};
    const on = {};
    Object.values(stops).forEach(s => { on[s.accountId] = true; });
    const left = Object.keys(accounts).filter(id => !on[id] && accounts[id] && accounts[id].active !== false)
      .sort((a, b) => String(accounts[a].name || '').localeCompare(String(accounts[b].name || '')));
    if (!left.length) { showToast('Every active account is on this storm already'); return; }
    const pick = await ydChoose('Not on tonight’s route — left off by the expected depth, on hold, or added since. ' +
      'It goes at the end of the list.',
      left.map(id => ({ id: id, label: accounts[id].name || id,
        hint: onHold(accounts[id]) ? 'on hold today' : accounts[id].minTriggerInches > 1 ? 'takes ' + accounts[id].minTriggerInches + '" or more' : '' })),
      { title: 'Add a stop to this storm' });
    if (!pick || !storm) return;
    const id = left.find(x => x === pick.id);
    if (!id) return;
    if (stops[id]) { showToast('That one is on the route now'); return; }
    const order = maxOrder(sortedStops()) + 1;
    const rec = { accountId: id, order: order, pass: 1, driveMiles: null };
    stops[id] = Object.assign({ id: id }, rec);
    render();
    writeSoon(window.YDDb.put('storms/' + storm.id + '/stops', id, rec), 'added stop');
    showToast((accounts[id].name || 'That account') + ' added at the end of the route');
  };

  // Position is recorded where the browser allows it, and simply skipped where
  // it does not. It is evidence for a billing dispute, not a requirement.
  // `at`: the arrive / depart time it belongs to. An Arrive or Depart taken
  // back (Undo) before the position answers must not get one.
  function locate(id, which, at) {
    if (!navigator.geolocation) return;
    const sid = storm && storm.id;
    navigator.geolocation.getCurrentPosition(
      pos => {
        // Only onto the storm it was asked for.
        if (!storm || storm.id !== sid) return;
        const s = stops[id];
        if (at && (!s || s[which === 'arrive' ? 'arrivedAt' : which === 'skip' ? 'skippedAt' : 'departedAt'] !== at)) return;
        writeStop(id, { [which + 'Lat']: pos.coords.latitude, [which + 'Lng']: pos.coords.longitude }, true);
      },
      () => {},
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
    );
  }

  // ---------------------------------------------------------------- lifecycle

  // Who may start a storm: whoever can change Snow, and every admin whatever
  // their Snow access (Jonah, 15 Oct 2026: "allow all admins to start
  // storms"). Starting writes only the storm and its stops -- no prices, no
  // billing -- so it gives an admin nothing they could not already see.
  // Running the route again, abandoning and changing the route stay Snow
  // change; closing stays Billing.
  function startsStorms() {
    const a = window.YDAuth || {};
    return ydCan('snow', 'change') || (a.mode === 'cloud' && !!a.user && (a.isAdmin || a.role === 'admin'));
  }

  window.startStorm = async function () {
    if (!startsStorms()) return;
    // A second storm started while one is open orphans the first: it stays
    // open forever, its stops unreachable from the interface, and it is never
    // billed. The realistic way in is tapping Start Storm, seeing nothing
    // obvious happen, and tapping again.
    if (storm) {
      showToast('A storm is already running — close it before starting another');
      return;
    }
    const accounts = window.YDSnow ? YDSnow.accounts() : {};
    if (!Object.keys(accounts).length) { showToast('No snow accounts yet'); return; }
    // The yard and the hand-set route order read again while the form is
    // filled in (they were read once a sign-in: a phone left open for days
    // started the storm on an old order). Not waited for -- no signal, and
    // the last ones read stand.
    loadStartPoint();
    // One form rather than three questions in a row: big buttons for gloves,
    // and the crew picked by tapping their names (the clock's people), so
    // the names match the time clock and the count is never mistyped.
    startForm = { inches: '', picked: {}, others: '', size: '2', kind: 'plow' };
    // Whoever starts the storm is working it (crew testing, 16 Oct 2026: the
    // form said "1 working" with nobody ticked, and saved no names) -- ticked
    // to begin with, and untapped if they are only starting it for the crew.
    const me = window.YDAuth && YDAuth.user && YDAuth.user.uid;
    if (me && crewChoices().some(p => p.uid === me)) startForm.picked[me] = true;
    renderStormStart();
    const m = document.getElementById('stormStartModal');
    if (m) m.classList.add('active');
  };

  let startForm = null;
  function crewChoices() {
    const ppl = window.YDClock && YDClock.people ? YDClock.people() : {};
    return Object.keys(ppl).filter(uid => ppl[uid] && ppl[uid].active !== false &&
        ['owner', 'admin', 'crew'].indexOf(ppl[uid].role) !== -1)
      .map(uid => ({ uid: uid, name: ppl[uid].name || ppl[uid].email || 'Worker' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const othersOf = f => String(f.others || '').split(',').map(s => s.trim()).filter(Boolean);
  function crewOf(f, people) {
    const names = people.filter(p => f.picked[p.uid]).map(p => p.name).concat(othersOf(f));
    // At least one: a typed "-2" made every labour line negative.
    const size = people.length ? names.length : Math.max(1, parseInt(f.size, 10) || 1);
    return { size: Math.max(1, size), names: names.join(', ') };
  }
  // Under the names: who is counted. With nobody tapped the storm is still
  // started for one -- "1 working" read as if someone had been picked
  // (office test, 16 Oct 2026), so it says so.
  function countWords(crew) {
    if (!crew.names && crewChoices().length) return 'Nobody tapped yet — counted as 1 working';
    return crew.size + ' working' + (crew.names ? ' — ' + crew.names : '');
  }
  function renderStormStart() {
    const body = document.getElementById('stormStartBody');
    if (!body || !startForm) return;
    const f = startForm, people = crewChoices(), crew = crewOf(f, people);
    const salt = f.kind === 'salt';
    const kindBtn = (k, words) => '<button type="button" class="ss-kind-btn' + (f.kind === k ? ' on' : '') + '" aria-pressed="' + (f.kind === k) + '" ' +
      'onclick="ssKind(\'' + k + '\')">' + words + '</button>';
    const all = window.YDSnow ? YDSnow.accounts() : {};
    const onRoute = saltRouteIds(all);
    body.innerHTML =
      '<div class="ss-kind" role="group" aria-label="What kind of run">' +
        kindBtn('plow', '❄️ Plowing') + kindBtn('salt', '🧂 Salt-only run') + '</div>' +
      (salt
        ? '<p class="hint">Snow under 1": only the properties on the salt-only route, each billed just its salt. ' +
            (onRoute.length ? onRoute.length + ' on it: ' + esc(onRoute.map(id => all[id].name || id).join(', ')) + '.'
              : '<b>Nobody is on the salt-only route yet</b> — tick it on their account (Snow tab → Edit → Salt).') + '</p>'
        : '<div class="stepper"><span class="stepper-label">Snow expected (inches) <span class="muted">— optional</span></span>' +
            '<button class="stepper-btn" onclick="ssNudge(-1)">&minus;</button>' +
            '<input class="stepper-input" id="ssInches" inputmode="decimal" value="' + esc(f.inches) + '" oninput="ssSet(\'inches\', this.value)">' +
            '<button class="stepper-btn" onclick="ssNudge(1)">+</button></div>' +
          '<p class="hint">Empty puts every account on the route. A number leaves off the accounts that only ' +
            'take bigger storms. Each stop’s inches are put in at the stop.</p>') +
      forecastLine() +
      (people.length
        ? '<div class="ss-label">Who is working? <span class="muted">(tap)</span></div>' +
          '<div class="ss-crew">' + people.map(p => '<button class="ss-person' + (f.picked[p.uid] ? ' on' : '') + '" ' +
            'onclick="ssPick(\'' + safeId(p.uid) + '\')">' + (f.picked[p.uid] ? '✓ ' : '') + esc(p.name) + '</button>').join('') + '</div>' +
          '<label class="ss-label">Anyone else <span class="muted">(names, comma between)</span>' +
            '<input value="' + esc(f.others) + '" oninput="ssSet(\'others\', this.value)" onchange="renderStormStartCount()"></label>'
        : '<div class="stepper"><span class="stepper-label">How many people are working?</span>' +
            '<input class="stepper-input" inputmode="numeric" value="' + esc(f.size) + '" oninput="ssSet(\'size\', this.value)"></div>' +
          '<label class="ss-label">Who <span class="muted">(optional)</span><input value="' + esc(f.others) + '" oninput="ssSet(\'others\', this.value)"></label>') +
      '<div class="ss-count" id="ssCount">' + esc(countWords(crew)) + '</div>' +
      '<div class="field-actions"><button class="btn btn-filled clock-big" onclick="beginStorm()">' + (salt ? '🧂 Start the salt run' : '❄ Start the storm') + '</button>' +
        '<button class="btn" onclick="closeStormStart()">Cancel</button></div>';
  }
  // What the weather cards on the Snow tab last said, as information beside
  // the box -- never put into it, nor into any stop: the depth billed is the
  // one measured at each property.
  function forecastLine() {
    const f = window.YDWeather && YDWeather.snowForecast ? YDWeather.snowForecast() : [];
    const shown = f.filter(x => typeof x.snow24 === 'number' && isFinite(x.snow24));
    if (!shown.length) return '';
    const inch = n => (n >= 0.05 ? n.toFixed(1) : '0') + '"';
    return '<p class="hint">Forecast, next 24 h: ' + shown.map(x => esc(x.county) + ' ' + inch(x.snow24) +
        (typeof x.snow48 === 'number' && x.snow48 >= x.snow24 + 0.05 ? ' (' + inch(x.snow48) + ' over 48 h)' : '')).join(' · ') +
      (shown[0].age ? ' <span class="muted">— ' + esc(shown[0].age) + '</span>' : '') + '</p>';
  }
  window.renderStormStartCount = function () {
    const c = document.getElementById('ssCount');
    if (!c || !startForm) return;
    const crew = crewOf(startForm, crewChoices());
    c.textContent = countWords(crew);
  };
  // The accounts a salt-only run takes, active and not on hold.
  function saltRouteIds(accounts) {
    return Object.keys(accounts).filter(id => {
      const a = accounts[id];
      return a && a.active !== false && !onHold(a) && window.YDSnow && YDSnow.onSaltRoute && YDSnow.onSaltRoute(a);
    });
  }
  window.ssKind = function (k) {
    if (!startForm) return;
    startForm.kind = k === 'salt' ? 'salt' : 'plow';
    renderStormStart();
  };
  window.ssSet = function (k, v) { if (startForm) { startForm[k] = v; if (k !== 'inches') renderStormStartCount(); } };
  window.ssNudge = function (by) {
    if (!startForm) return;
    const n = Math.max(0, (parseFloat(startForm.inches) || 0) + by);
    startForm.inches = String(n);
    const box = document.getElementById('ssInches'); if (box) box.value = startForm.inches;
  };
  window.ssPick = function (uid) {
    if (!startForm) return;
    const id = crewChoices().map(p => p.uid).find(u => safeId(u) === uid);
    if (!id) return;
    if (startForm.picked[id]) delete startForm.picked[id]; else startForm.picked[id] = true;
    renderStormStart();
  };
  window.closeStormStart = function () {
    startForm = null;
    const m = document.getElementById('stormStartModal');
    if (m) m.classList.remove('active');
  };

  window.beginStorm = function () {
    if (!startForm || !startsStorms()) return;
    if (storm) { closeStormStart(); showToast('A storm is already running — close it before starting another'); return; }
    // Expected depth is optional: empty puts every account on the route (one
    // under its trigger is skipped at the stop, "Under trigger"). Typed, it
    // must be a real depth.
    const salt = startForm.kind === 'salt';
    const typed = salt ? '' : String(startForm.inches == null ? '' : startForm.inches).trim();
    const inches = typed === '' ? null : parseFloat(typed);
    if (inches !== null && (isNaN(inches) || inches <= 0)) {
      showToast('Expected inches: a number above 0, or leave it empty');
      const b = document.getElementById('ssInches'); if (b) b.focus();
      return;
    }
    const crew = crewOf(startForm, crewChoices());
    const crewSize = crew.size, crewNames = crew.names;
    const accounts = window.YDSnow ? YDSnow.accounts() : {};

    const start = startPoint;
    // A salt-only run: only the salt-only route, whatever their triggers.
    const pool = salt ? Object.assign({}, ...saltRouteIds(accounts).map(id => ({ [id]: accounts[id] }))) : accounts;
    const route = buildRoute(pool, inches === null ? Infinity : inches, start, routeOrder);
    if (!route.length) {
      showToast(salt ? 'Nobody is on the salt-only route — tick it on their account first'
        : inches === null ? 'No active snow accounts — nothing to do tonight'
        : 'No accounts trigger at ' + inches + '" — nothing to do tonight');
      return;
    }
    closeStormStart();

    const now = new Date();
    // Seconds, not just hours and minutes. Two storms started in the same
    // minute produced the same id and the second silently overwrote the
    // first -- which is exactly how a night's billing would disappear
    // without anything appearing to go wrong.
    // Every part of this is LOCAL time. toISOString() is UTC, and Madison is
    // six hours behind it in winter -- so a storm started at 6pm on the 14th
    // came out as '2026-01-15-180000': tomorrow's date beside this evening's
    // time. Snow work is mostly done in the evening, so that was most storms.
    const id = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) + '-' +
               two(now.getHours()) + two(now.getMinutes()) + two(now.getSeconds());
    const rec = {
      id: id,
      // The year is part of the label. Two Januarys from now a storm called
      // 'Thu, Jan 14' with no year is ambiguous in every list it appears in,
      // and these records are what invoices are raised from.
      label: now.toLocaleDateString('en-US', { weekday: 'short', month: 'short',
                                               day: 'numeric', year: 'numeric' }) +
             (salt ? ' · Salt only' : inches !== null ? ' · ' + inches + '"' : ''),
      // 'salt': a salt-only run, every stop starting on Salt only.
      kind: salt ? 'salt' : 'plow',
      startedAt: now.toISOString(),
      accumulationInches: inches,
      crewSize: crewSize,
      crewNames: crewNames,
      status: 'open',
      // Its one status (stages.js): Open -> Closed or Abandoned, each move
      // saying who and when.
      statusChange: window.YDStages.stamp('open'),
      startedBy: (window.YDAuth && window.YDAuth.user && window.YDAuth.user.email) || '',
      startPoint: start,
      stopCount: route.length,
    };

    const writes = [['storms', id, rec]];
    route.forEach((r, i) => {
      writes.push(['storms/' + id + '/stops', r.accountId, {
        accountId: r.accountId, order: i, pass: 1, driveMiles: r.driveMiles,
        arrivedAt: null, departedAt: null, inchesCleared: null, saltBags: null, saltLbs: null,
        skipped: false,
      }]);
    });

    writeSoon(window.YDDb.putMany(writes), 'storm start');
    showToast((salt ? 'Salt run started — ' : 'Storm started — ') + route.length + ' stops');
  };

  window.abandonStorm = async function () {
    if (!ydCan('snow', 'change')) return;
    if (!storm) return;
    if (!(await ydConfirm('The record stays, but it will not be billed.', { title: 'Abandon this storm?', ok: 'Abandon it', danger: true }))) return;
    if (!storm) return;
    // closedAt as before (autoclock.py and the summaries read it), and who.
    const stamp = window.YDStages.stamp('abandoned');
    writeSoon(window.YDDb.put('storms', storm.id, { status: 'abandoned', closedAt: stamp.at, statusChange: stamp }), 'abandon');
  };

  window.closeStorm = async function () {
    if (!ydCan('billing', 'change') || !ydCan('hours', 'see')) return;
    if (!storm) return;
    let list = sortedStops();
    // Always asked, with where the route stands: closing is final (the crew
    // can no longer change a number) and the button is one tap away.
    const doneN = list.filter(s => s.departedAt && !s.skipped).length;
    const skippedN = list.filter(s => s.skipped).length;
    const clearedN = list.filter(s => s.skipped && s.skipReason === ALREADY_CLEARED).length;
    const onSiteN = list.filter(s => s.arrivedAt && !s.departedAt && !s.skipped).length;
    const openN = list.length - doneN - skippedN;
    // Skipped on one phone and worked on another: left off the bill, as a
    // skip is -- said, so a real visit is not lost without a word.
    const bothN = list.filter(s => s.skipped && s.departedAt).length;
    const closing = storm.id;
    if (!(await ydConfirm(doneN + ' done · ' + skippedN + ' skipped' +
        (clearedN ? ' (' + clearedN + ' already cleared — trip charge)' : '') + ' · ' + openN + ' still open' +
        (onSiteN ? ' (' + onSiteN + ' on site — nobody has departed)' : '') + '\n\n' +
        (openN ? 'Stops still open are left off the bill. ' : '') +
        (onSiteN ? 'A phone with no signal may still be sending its Depart — if so, it comes to you as a visit to add. ' : '') +
        (bothN ? bothN + ' skipped stop' + (bothN === 1 ? ' also has' : 's also have') +
          ' a Depart — un-skip ' + (bothN === 1 ? 'it' : 'them') + ' first if the visit was made, or it is left off. ' : '') +
        'Once it is closed, the crew can no longer change its numbers.',
        { title: 'Close this storm and work out the billing?', ok: 'Close the storm' }))) return;
    // The storm on screen may have changed while the question was open.
    if (!storm || storm.id !== closing) return;
    list = sortedStops();       // a stop departed while it was asked is billed too

    // Every customer visited must have a price before the bill is frozen. A
    // visit with no pricing loaded used to be left off the bill without a
    // word -- and closing is final, so that customer was simply never charged.
    const worked = list.filter(s => !s.skipped && s.departedAt);
    // The depth billed is the one put in at the stop. Depart has always
    // asked for one, but a storm can now start with no expected depth, so a
    // visit with no inches has nothing to fall back on: it is put right
    // (✏️ Fix the numbers) before anything is billed, never guessed.
    const noDepth = worked.filter(s => num(s.inchesCleared, num(storm.accumulationInches, null)) == null);
    if (noDepth.length) {
      ydAlert(noDepth.map(s => accountFor(s).name || s.accountId).join('\n') +
        '\n\nOpen each one, tap ✏️ Fix the numbers, put in the inches, then close the storm.', { title: 'No inches were put in for…' });
      return;
    }
    const clearedStops = list.filter(s => s.skipped && s.skipReason === ALREADY_CLEARED && !s.departedAt);
    await YDSnow.refreshPricing(Array.from(new Set(worked.concat(clearedStops).map(s => s.accountId))));
    // A pricing record with every box blank counts as no price: it would
    // bill $0 -- unless the account is charged by the hour alone. A
    // salt-only visit needs a salt price: it is billed nothing else.
    const noPrice = s => {
      const p = YDSnow.priceVisit(s.accountId, num(s.inchesCleared, storm.accumulationInches), 0, storm.crewSize, salted(s), { saltOnly: !!s.saltOnly });
      if (s.saltOnly) return !p || !(p.totalCents > 0);
      const hourly = ((YDSnow.pricing()[s.accountId] || {}).laborRateCents || 0) > 0;
      return !p || (!(p.plowCents + p.saltCents > 0) && !hourly);
    };
    const nameList = arr => Array.from(new Set(arr.map(s => (accountFor(s).name || s.accountId))));
    const unpriced = nameList(worked.filter(s => !s.saltOnly && noPrice(s)));
    const noSalt = nameList(worked.filter(s => s.saltOnly && noPrice(s)));
    if ((unpriced.length || noSalt.length) && !(await ydConfirm(
        (unpriced.length ? 'No price could be found for:\n' + unpriced.join('\n') + '\n\n' : '') +
        (noSalt.length ? 'No salt price for these salt-only visits:\n' + noSalt.join('\n') + '\n\n' : '') +
        'They would be left off this storm’s bill. Or go back, check their pricing on the Snow tab' +
        (noSalt.length ? ' (a salt-only visit bills the account’s “Charged each time it’s salted” price)' : '') + ', then close again.',
        { title: 'Some visits have no price', ok: 'Close anyway', cancel: 'Go back', danger: true }))) return;
    if (!storm || storm.id !== closing) return;
    // The trip charge for a property already cleared when the crew got
    // there (snowbills.js, the Bills screen sets it; $50 unless changed).
    const trip = window.YDSnowBills && YDSnowBills.tripCents ? await YDSnowBills.tripCents() : 5000;
    if (!storm || storm.id !== closing) return;
    list = sortedStops();

    const lines = [];
    let revenue = 0, salt = 0, minutes = 0, pausedTotal = 0;
    list.forEach(s => {
      if (s.skipped || !s.departedAt) return;
      const onSite = minutesBetween(s.arrivedAt, s.departedAt) || 0;

      // Time the crew were paused while standing on this property comes off
      // this customer's labour line -- a run for fuel or salt is paid work but
      // is not this customer's service. A pause taken BETWEEN two properties
      // falls outside every stop's window and so comes off nobody's bill,
      // which is the correct answer for driving time.
      //
      // With no clock running this is zero and the figure is the arrive-to-
      // depart time exactly as before, so nothing changes for a storm worked
      // without the clock.
      const paused = window.YDClock
        ? YDClock.pausedMinutesAt(storm.id, s.arrivedAt, s.departedAt, [s.arrivedBy, s.departedBy]) : 0;
      const mins = Math.max(0, onSite - paused);

      // Numbers only, as on the stop card: these are frozen into the bill, and
      // the billing screens print them.
      const inches = num(s.inchesCleared, storm.accumulationInches);
      const only = !!s.saltOnly;
      const p = YDSnow.priceVisit(s.accountId, inches, mins, storm.crewSize, salted(s), { saltOnly: only });
      // Left off, as the question before closing said: no $0 lines on a bill.
      if (!p || !(p.totalCents > 0)) return;
      minutes += mins;
      pausedTotal += paused;
      revenue += p.totalCents;
      salt += p.saltCents;
      lines.push({
        accountId: s.accountId, pass: s.pass || 1, inches: inches, minutes: mins,
        onSiteMinutes: onSite, pausedMinutes: paused,
        // When the crew got there and left: each visit on a customer's bill
        // says the time they arrived (snowbills.js; Jonah, 30 Nov 2026).
        arrivedAt: s.arrivedAt || null, departedAt: s.departedAt || null,
        // Stored rather than recomputed at invoice time, so the hours printed
        // on the customer's invoice are the ones the charge was worked out from.
        manHours: p.manHours,
        laborRateCents: ((YDSnow.pricing()[s.accountId] || {}).laborRateCents) != null
          ? YDSnow.pricing()[s.accountId].laborRateCents : null,
        saltBags: num(s.saltBags, null), saltLbs: num(s.saltLbs, null), plowCents: p.plowCents, saltCents: p.saltCents,
        // The salt charged because salt went down (priceVisit), kept apart so
        // a fixed salt figure can take it off or put it on exactly.
        saltAppCents: p.saltAppCents || 0,
        laborCents: p.laborCents, totalCents: p.totalCents,
        // A salt-only visit: billed its salt alone, and said so on the bill.
        saltOnly: only || null,
      });
    });
    // Already cleared when the crew got there: the trip charge, one line,
    // at the time they were there. No minutes, no depth: nothing was done.
    let trips = 0;
    if (trip > 0) list.forEach(s => {
      if (!s.skipped || s.skipReason !== ALREADY_CLEARED || s.departedAt) return;
      // Set on their account: no trip charge for them (a contract that
      // doesn't have one).
      if ((YDSnow.pricing()[s.accountId] || {}).noTrip === true) return;
      trips++;
      revenue += trip;
      lines.push({
        accountId: s.accountId, pass: s.pass || 1, kind: 'trip', inches: null, minutes: 0, onSiteMinutes: 0, pausedMinutes: 0,
        arrivedAt: s.arrivedAt || s.skippedAt || null, departedAt: null, manHours: 0, laborRateCents: null,
        saltBags: null, saltLbs: null, plowCents: 0, saltCents: 0, saltAppCents: 0, laborCents: 0,
        tripCents: trip, totalCents: trip,
      });
    });

    const crewHours = (minutes * storm.crewSize) / 60;
    const billing = {
      lines: lines,
      totalCents: revenue,
      saltCents: salt,
      onSiteMinutes: minutes,
      pausedMinutes: pausedTotal,
      crewHours: Math.round(crewHours * 100) / 100,
      revenuePerCrewHourCents: crewHours > 0 ? Math.round(revenue / crewHours) : 0,
      skipped: list.filter(s => s.skipped).map(s => ({ accountId: s.accountId, reason: s.skipReason })),
      computedAt: new Date().toISOString(),
    };

    writeSoon(window.YDDb.putMany([
      ['storms/' + storm.id + '/private', 'billing', billing],
      ['storms', storm.id, (stamp => ({ status: 'closed', closedAt: stamp.at, statusChange: stamp }))(window.YDStages.stamp('closed'))],
    ]), 'storm close');
    const visitsN = lines.length - trips;
    ydAlert(visitsN + ' billable visit' + (visitsN === 1 ? '' : 's') + '\n' +
      (trips ? trips + ' trip charge' + (trips === 1 ? '' : 's') + ' (already cleared)\n' : '') +
      'Revenue: $' + (revenue / 100).toFixed(2) + '\n' +
      (salt ? 'of which salt: $' + (salt / 100).toFixed(2) + '\n' : '') +
      'Crew hours: ' + billing.crewHours + '\n' +
      'Per crew-hour: $' + (billing.revenuePerCrewHourCents / 100).toFixed(2), { title: 'Storm closed' });
  };

  // ---------------------------------------------------------------- watching

  function watchStops(stormId) {
    if (unsubStops) { unsubStops(); unsubStops = null; }
    stops = {};
    // What was typed belongs to this storm: stop ids are the account ids, so
    // a depth left in a box would otherwise open the next storm's card.
    // So do the lines opened and the skip question.
    Object.keys(drafts).forEach(k => { delete drafts[k]; });
    Object.keys(opened).forEach(k => { delete opened[k]; });
    Object.keys(saltOnlyPick).forEach(k => { delete saltOnlyPick[k]; });
    skipping = null;
    clearTimeout(doneTimer); doneTimer = null; holdDoneUntil = 0;
    unsubStops = window.YDDb.watch('storms/' + stormId + '/stops', (changes, meta) => {
      let shown = false;      // anything that changes what the list shows
      changes.forEach(c => {
        if (!locationOnly(c)) shown = true;
        if (c.type === 'removed') delete stops[c.id];
        else stops[c.id] = Object.assign({ id: c.id }, c.data);
        // Departed (here or on another phone): its boxes are done with.
        // (Not the one whose figures are being fixed this minute.)
        if (c.type === 'removed' || (c.data && c.data.departedAt && c.id !== fixing)) {
          delete drafts['st-inches-' + safeId(c.id)]; delete drafts['st-lbs-' + safeId(c.id)];
          delete saltOnlyPick[c.id];
        }
      });
      // A phone's position landing a few seconds after Arrive or Depart is
      // not on screen, and redrawing every phone's list for it moved the
      // buttons under whoever was tapping. So is this phone's own write
      // coming back, already drawn when it was made.
      if (shown) { renderSoon(); stormNews(); }
      // Every property done: this phone's storm shift ends at the last
      // departure (timeclock.js stormDone). Only from a list the server has
      // given -- a part-filled cache could look finished when it is not.
      fromServer = !(meta && meta.fromCache);
      checkDone(stormId);
    });
  }
  // The last Depart or Skip from this phone can still be undone for a few
  // seconds; the shift is not ended under it until that has passed (an
  // undone last Depart used to leave the person clocked out mid-storm).
  function holdDone() { holdDoneUntil = Date.now() + UNDO_MS + 1000; }
  // And not until STORM_GRACE_MS after the last stop, as the server waits:
  // a crew running the route again, or going back to a lot, inside it is
  // never clocked out at all. The shift still ends at the last stop's time.
  function checkDone(stormId) {
    clearTimeout(doneTimer); doneTimer = null;
    if (!fromServer || !storm || storm.id !== stormId) return;
    const at = doneAtMs();
    if (!at) return;
    const wait = Math.max(holdDoneUntil, at + STORM_GRACE_MS) - Date.now();
    if (wait > 0) { doneTimer = setTimeout(() => checkDone(stormId), wait); return; }
    if (window.YDClock && YDClock.stormDone) YDClock.stormDone(stormId, at);
  }
  // When the storm's work was done: every property departed or skipped (at
  // least one departed) -> the last departure, else null. The same as the
  // server's (functions/autoclock.py storm_done_ms).
  function doneAtMs() {
    const list = Object.values(stops);
    if (!list.length) return null;
    let last = null;
    for (const s of list) {
      if (!s.departedAt && !s.skipped) return null;
      // A property skipped after driving there counts to the skip.
      const t = s.departedAt ? Date.parse(s.departedAt) : s.skippedAt ? Date.parse(s.skippedAt) : NaN;
      if (isFinite(t) && (last === null || t > last)) last = t;
    }
    return last;
  }
  // Home shows the storm under way and how far along it is (home.js).
  function stormNews() { document.dispatchEvent(new CustomEvent('yd-storm-changed')); }

  // A stop change that leaves what the list shows as it was: only the
  // recorded position moved (arriveLat/Lng, departLat/Lng), or nothing did.
  const LOCATION_KEY = /^(arrive|depart)(Lat|Lng)$/;
  function locationOnly(c) {
    if (c.type !== 'modified' || !stops[c.id] || !c.data) return false;
    const was = stops[c.id], now = c.data;
    const keys = new Set(Object.keys(was).concat(Object.keys(now)));
    keys.delete('id');
    for (const k of keys) {
      if (LOCATION_KEY.test(k)) continue;
      if (JSON.stringify(was[k]) !== JSON.stringify(now[k])) return false;
    }
    return true;
  }

  const known = {};        // every storm seen, so an orphan can be spotted

  function start() {
    if (unsubStorms || !window.YDDb) return;
    loadStartPoint();
    unsubStorms = window.YDDb.watch('storms', changes => {
      changes.forEach(c => {
        if (c.type === 'removed') delete known[c.id];
        else known[c.id] = Object.assign({ id: c.id }, c.data);
      });
      // Pick the most recently started open storm rather than whichever
      // happened to arrive last, and say so if more than one is open -- an
      // orphan should be visible, not quietly ignored.
      const open = Object.values(known).filter(window.YDStages.stormOpen)
        .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
      if (open.length > 1) {
        console.warn('[storm] %d storms are open at once', open.length);
        showToast(open.length + ' storms are open — working the most recent');
      }
      const openOne = open[0] || null;
      const changedStorm = (openOne && openOne.id) !== (storm && storm.id);
      storm = openOne;
      // A storm going: the Snow tab is on a phone's bar again (Jonah, 26 Oct
      // 2026: "snow tab doesnt need to be on main nav on mobile" -- only
      // while there is one to work; styles.css, app.js phoneBar).
      document.documentElement.toggleAttribute('data-storm-on', !!storm);
      // A stop being fixed belongs to the storm it was on (stop ids repeat
      // from storm to storm).
      if (changedStorm) fixing = null;
      // A storm newly on this phone: its current stop is brought on screen
      // once the stops are in (and the Snow tab is showing).
      if (storm && changedStorm) { scrollWanted = true; watchStops(storm.id); }
      if (!storm) scrollWanted = false;
      if (!storm && unsubStops) { unsubStops(); unsubStops = null; stops = {}; }
      render();
      stormNews();
    });
  }

  window.setStartPoint = async function () {
    if (!ydCan('snow', 'change')) { showToast('Changing this needs Snow access'); return; }
    const addr = await ydPrompt('Your yard, or wherever the truck leaves from.',
                        startPoint.label === 'Madison (yard not set)' ? '' : startPoint.label,
                        { title: 'Where does the route start from?', placeholder: 'Street, town', ok: 'Save' });
    if (addr === null || !addr.trim()) return;
    showToast('Finding that address…');
    const geo = await window.YDSnowGeocode(addr.trim());
    if (!geo) { showToast('Could not find that address'); return; }
    // Not awaited, like every other write here: the promise waits for the
    // server, so on a weak signal the screen sat on "Finding that address…"
    // long after the address had been found.
    Promise.resolve(window.YDDb.put('settings', 'snow', {
      startAddress: addr.trim(), startLat: geo.lat, startLng: geo.lng, startTown: geo.town,
    })).catch(e => {
      console.warn('[storm] route start not yet on the server:', e && (e.code || e.message));
      if (e && e.code === 'permission-denied') showToast('Not saved — only the owner can set this');
    });
    startPoint = { lat: geo.lat, lng: geo.lng, label: addr.trim() };
    const el = document.getElementById('snowStartPoint');
    if (el) el.textContent = 'Route starts from ' + startPoint.label;
    showToast('Route will start from ' + (geo.town || addr.trim()));
  };

  // ------------------------------------------- after the storm is closed
  //
  // Closing a storm freezes its bill, so a crew member who spots a wrong
  // figure afterwards asks the office (Jonah, 6 Oct: crew can ask for changes
  // to storm stop figures). The last storm closed in the past two weeks is
  // listed on their Snow tab, each visit with "Ask for a change"; the office
  // approves it under Waiting for You, which fixes the stop and works that
  // customer's bill out again (billing.js fixVisit).
  function lastClosed() {
    const cutoff = Date.now() - 14 * 864e5;
    return Object.values(known).filter(s => window.YDStages.storm(s).id === 'closed' && s.closedAt && Date.parse(s.closedAt) > cutoff)
      .sort((a, b) => String(b.closedAt).localeCompare(String(a.closedAt)))[0] || null;
  }
  const stormDay = s => {
    const d = new Date(s.startedAt || s.closedAt);
    return isNaN(d) ? 'storm' : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  };
  function dropLast() {
    if (unsubLast) { try { unsubLast(); } catch (e) {} }
    unsubLast = null; lastId = null; lastStops = {}; askingStop = null; lastLoaded = false;
  }
  function renderLast(force) {
    const wrap = document.getElementById('lastStormWrap');
    if (!wrap) return;
    // For whoever cannot put a closed storm's bill right themselves.
    const s = !storm && window.YDDb && !ydCan('billing', 'change') ? lastClosed() : null;
    if (!s) { wrap.hidden = true; wrap.innerHTML = ''; dropLast(); return; }
    if (s.id !== lastId) {
      dropLast();
      lastId = s.id;
      unsubLast = window.YDDb.watch('storms/' + s.id + '/stops', (changes, meta) => {
        changes.forEach(c => {
          if (c.type === 'removed') delete lastStops[c.id];
          else lastStops[c.id] = Object.assign({ id: c.id }, c.data);
        });
        if (!meta || meta.fromCache === false || changes.length) lastLoaded = true;
        renderLast();
      }, () => { lastLoaded = true; renderLast(); });
    }
    // Typing in the form is not interrupted by a redraw.
    if (!force && askingStop && document.activeElement && wrap.contains(document.activeElement)) return;
    const list = Object.values(lastStops).filter(x => x.departedAt && !x.skipped)
      .sort((a, b) => num(a.order, 0) - num(b.order, 0));
    wrap.hidden = false;
    wrap.innerHTML = '<div class="section"><div class="section-head">' +
        '<span class="section-title">Last storm — ' + esc(stormDay(s)) + '</span></div>' +
      '<div class="section-body">' +
        '<p class="hint" style="margin-top:0">Closed and billed. If a time or a number is wrong, ask for a change — the office checks it.</p>' +
        (list.length ? list.map(x => lastRow(s, x)).join('')
          : '<p class="empty-msg">' + (lastLoaded ? 'No visits were recorded on it.' : 'Loading…') + '</p>') +
      '</div></div>';
  }
  function latestRequest(stormId, stopId) {
    const reqs = window.YDClock && YDClock.requests ? YDClock.requests() : {};
    return Object.values(reqs).filter(r => r.type === 'stopFigures' && r.stormId === stormId && r.targetId === stopId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
  }
  function lastRow(s, x) {
    const a = accountFor(x);
    const inches = num(x.inchesCleared, null), lbs = num(x.saltLbs, null);
    const r = latestRequest(s.id, x.id);
    const asked = !!askedHere[s.id + '/' + x.id];
    // The last change asked for on this visit, by its one status (stages.js):
    // Waiting, Approved, Turned down (and why), with when. Sent from this
    // phone and not back yet: Waiting too. Withdrawn says nothing here.
    const S = window.YDStages;
    const st = r ? S.request(r) : asked ? S.request({ status: 'pending' }) : null;
    const status = st && st.id !== 'withdrawn'
      ? S.chip(st, { detail: st.why || '', nameOf: uid => uid === ((window.YDAuth && YDAuth.user) || {}).uid ? 'you' : '' }) : '';
    const canAsk = !(st && st.id === 'waiting');
    return '<div class="ls-row">' +
      '<div class="ls-main"><b>' + esc(a.name || x.accountId) + '</b>' + (num(x.pass, 1) > 1 ? ' <span class="muted">pass ' + num(x.pass, 1) + '</span>' : '') +
        '<div class="muted">' + (x.arrivedAt && x.departedAt ? clockTime(x.arrivedAt) + '–' + clockTime(x.departedAt) + ' · ' : '') + (inches != null ? inches + '"' : 'no depth') + (saltWords(x) ? ' · ' + saltWords(x) : '') +
        (status ? ' · ' + status : '') + '</div></div>' +
      (askingStop === x.id
        ? '<div class="ls-ask">' +
            '<div class="grid g2">' +
              '<div class="field"><span class="label">Inches it should be</span><input id="lsIn" inputmode="decimal" value="' + (inches != null ? inches : '') + '"></div>' +
              '<div class="field"><span class="label">Salt (lbs) it should be</span><input id="lsSalt" inputmode="decimal" value="' + (lbs != null ? lbs : '') + '"></div>' +
              '<div class="field"><span class="label">Got there</span><input type="time" id="lsTin" value="' + esc(hm(x.arrivedAt)) + '"></div>' +
              '<div class="field"><span class="label">Left</span><input type="time" id="lsTout" value="' + esc(hm(x.departedAt)) + '"></div>' +
            '</div>' +
            '<div class="field"><span class="label">Why</span><input id="lsWhy" placeholder="e.g. typed 3, it was 5 by the garage"></div>' +
            '<div class="field-actions"><button class="btn btn-filled btn-sm" onclick="sendStopAsk(\'' + safeId(x.id) + '\')">Send to the office</button>' +
              '<button class="btn btn-sm" onclick="askStop(\'\')">Cancel</button></div>' +
          '</div>'
        : canAsk ? '<button class="link-btn" onclick="askStop(\'' + safeId(x.id) + '\')">Ask for a change</button>' : '') +
    '</div>';
  }
  window.askStop = function (id) { askingStop = id || null; renderLast(true); };
  window.sendStopAsk = function (id) {
    const s = lastClosed(), x = lastStops[id], u = (window.YDAuth && window.YDAuth.user) || null;
    if (!s || !x || !u) return;
    const a = accountFor(x);
    const read = (elId, cap) => {
      const el = document.getElementById(elId);
      if (!el || el.value.trim() === '') return null;
      const n = parseFloat(el.value);
      return isNaN(n) ? NaN : Math.max(0, Math.min(cap, Math.round(n * 10) / 10));
    };
    const inches = read('lsIn', 60);
    const lbs = read('lsSalt', SALT_LBS_MAX);
    const why = ((document.getElementById('lsWhy') || {}).value || '').trim();
    if (inches == null || Number.isNaN(inches) || lbs == null || Number.isNaN(lbs)) { showToast('Put in the numbers it should be'); return; }
    if (!why) { showToast('Say why, so the office knows'); return; }
    const t = elId => (document.getElementById(elId) || {}).value;
    const span = x.arrivedAt && x.departedAt ? spanFrom(t('lsTin'), t('lsTout'), x.arrivedAt, x.departedAt) : { moved: false };
    if (span.error) { showToast(span.error); return; }
    if (!span.moved && inches === num(x.inchesCleared, null) && lbs === num(x.saltLbs, null)) { showToast('Those are the times and numbers it has now'); return; }
    const rid = 'cr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const rec = {
      type: 'stopFigures', stormId: s.id, targetId: x.id, targetPath: 'storms/' + s.id + '/stops/' + x.id,
      accountId: x.accountId || '', accountName: a.name || '',
      requestedBy: u.uid, requestedByName: u.displayName || u.email || '', reason: why.slice(0, 300), status: 'pending',
      before: { inchesCleared: num(x.inchesCleared, null), saltLbs: num(x.saltLbs, null) },
      after: { inchesCleared: inches, saltLbs: lbs },
      createdAt: new Date().toISOString(),
    };
    if (span.moved) {
      Object.assign(rec.before, { arrivedAt: x.arrivedAt, departedAt: x.departedAt });
      Object.assign(rec.after, { arrivedAt: span.in, departedAt: span.out });
    }
    askedHere[s.id + '/' + x.id] = true;
    askingStop = null;
    Promise.resolve(window.YDDb.put('changeRequests', rid, rec)).catch(e => {
      if (e && e.code === 'permission-denied') showToast('Not sent — not allowed');
      else console.warn('[storm] change request not yet on the server:', (e && e.code) || e);
    });
    renderLast(true);
    showToast('Sent — the office will look at it');
  };
  // A request decided (or arriving back) redraws the list.
  document.addEventListener('yd-requests', () => renderLast());
  // Clocked in or out (this phone, or the server ending the storm's shifts):
  // the "Clock back in" line and what the end of the route says follow it.
  document.addEventListener('yd-clock-changed', () => { if (storm) renderSoon(); });
  // The customers' phones and emails come in after the stops (snow.js).
  document.addEventListener('yd-snow-pricing', () => { if (storm) renderSoon(); });

  // Another screen pointing at a stop (Home): the Snow tab opened on it,
  // a finished one opened from its line.
  function focusStop(id) {
    const s = stops[id];
    if (!storm || !s) return false;
    if (s.departedAt || s.skipped) opened[id] = true;
    scrollWanted = false;
    if (typeof switchTab === 'function') switchTab('snow');
    render();
    const el = document.getElementById('stop-' + safeId(id));
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return true;
  }

  window.YDStorm = { current: () => storm, stops: () => stops, buildRoute, render,
                     // The stop this person is on, else the next to do (or null).
                     currentStop: () => (storm ? currentStop(sortedStops()) : null),
                     focusStop: focusStop,
                     startPoint: () => startPoint, routeOrder: () => routeOrder.slice(),
                     routeOrderSaid: () => routeOrderSaid, ordersRoute: ordersRoute,
                     // A visit's times, read and checked the one way (billing.js too).
                     hm: hm, spanFrom: spanFrom,
                     readRoute: loadStartPoint,       // the order as it is on the server now
                     // The route bar's order, set by hand (null: worked out again).
                     setRouteOrder: ids => {
                       if (!ordersRoute()) { showToast('Changing the route needs Snow access'); return false; }
                       const was = routeOrder, wasSaid = routeOrderSaid;
                       routeOrder = Array.isArray(ids) ? ids.slice() : [];
                       // One on hold or switched off isn't on the list being
                       // moved: it keeps its place, after the stop it followed.
                       if (routeOrder.length) was.forEach((id, i) => {
                         if (routeOrder.indexOf(id) === -1) routeOrder.splice(i ? routeOrder.indexOf(was[i - 1]) + 1 : 0, 0, id);
                       });
                       routeOrderSaid = { by: routeOrder.length ? myShortName() : '', at: new Date().toISOString() };
                       Promise.resolve(window.YDDb.put('settings', 'snow', { routeOrder: routeOrder,
                         routeOrderBy: routeOrderSaid.by || null, routeOrderAt: routeOrderSaid.at }))
                         .catch(e => {
                           console.warn('[storm] route order not yet on the server:', e && (e.code || e.message));
                           if (!e || e.code !== 'permission-denied') return;
                           routeOrder = was; routeOrderSaid = wasSaid;
                           showToast('Not saved — changing the route is not allowed for you');
                           document.dispatchEvent(new CustomEvent('yd-route-order'));
                         });
                       document.dispatchEvent(new CustomEvent('yd-route-order'));
                       return true;
                     } };

  // Signing out does not reload the page, so the watches and the data are
  // dropped here; otherwise the next person on the same phone would never get
  // fresh ones and would be looking at the last person's storm.
  let authKey = null;
  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    const key = a.mode === 'cloud' && a.user ? (a.key || a.user.uid + ':' + a.role) : null;
    if (key !== authKey) {
      [unsubStorms, unsubStops].forEach(u => { if (u) { try { u(); } catch (err) {} } });
      unsubStorms = unsubStops = null;
      storm = null; stops = {};
      Object.keys(known).forEach(k => delete known[k]);
      dropLast();
      Object.keys(askedHere).forEach(k => delete askedHere[k]);
      Object.keys(opened).forEach(k => delete opened[k]);
      skipping = null; scrollWanted = false; fixing = null;
      pastSalt = {}; pastSaltFor = null;
      clearTimeout(doneTimer); doneTimer = null; holdDoneUntil = 0; fromServer = false;
      authKey = key;
    }
    if (key) start(); else render();
  });
})();

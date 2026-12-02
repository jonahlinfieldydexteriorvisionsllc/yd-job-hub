// QuickBooks, from the app's side.
//
// Everything secret is on the server; this file only ever talks to it with the
// owner's Firebase sign-in token. It does three jobs:
//
//   CONNECT   hand the owner to Intuit and notice when they come back
//   MATCH     say which QuickBooks customer each snow account is, and which
//             product each kind of line is
//   SEND      the two-week snow bills go through here (snowbills.js asks)
//
// (Estimates, the invoice an accepted one becomes, and the payments on it
// go through the same connection from estimate.js and the server's hourly
// check; this screen is where the connection itself is seen to.)
//
// THE MATCHING IS THE PART THAT MATTERS. QuickBooks identifies a customer by
// an internal id, not by name, so an invoice cannot be raised until each snow
// account has been pointed at one. Names are matched automatically where they
// are obviously the same, but every match is shown and can be changed, because
// an invoice raised against the wrong customer is worse than one not raised.
//
// Nothing here guesses an invoice number. QuickBooks assigns it and hands it
// back, and that number is written onto the bill.

(function () {
  'use strict';

  const MAP_DOC = 'quickbooksMap';
  const LINE_KINDS = [
    ['plow', 'Snow removal', 'The plowing line'],
    ['salt', 'Salt', 'The salt line, where salt is part of the rate'],
    ['labor', 'Labor', 'The hourly line'],
    ['trip', 'Trip charge', 'A property already cleared when the crew got there — goes as Snow removal if left empty'],
  ];

  let state = null;        // last status from the server
  let customers = [];
  let items = [];
  let map = { customers: {}, items: {} };
  let busy = false;

  const el = id => document.getElementById(id);
  const isOwner = () => !!(window.YDAuth && window.YDAuth.isOwner);
  // Sending snow bills to QuickBooks is billing: the owner, or an admin who may
  // change billing. Connecting and disconnecting stay the owner's alone.
  const sends = () => ydCan('billing', 'change');
  const endpoint = () => ((window.YD_CONFIG || {}).claudeEndpoint || '').replace(/\/+$/, '');

  // ------------------------------------------------------------ the server

  async function ask(path, body) {
    const user = window.YDAuth && window.YDAuth.user;
    if (!user) throw new Error('Not signed in');
    if (!endpoint()) throw new Error('The server address is not configured');
    const token = await user.getIdToken();
    const res = await fetch(endpoint() + path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('QuickBooks request failed (' + res.status + ')'));
      err.reconnect = !!data.reconnect;
      throw err;
    }
    return data;
  }

  // ------------------------------------------------------------- the screen

  window.openQuickBooks = function () {
    const m = el('qbModal');
    if (m) m.classList.add('active');
    render();
    refresh();
  };
  window.closeQuickBooks = function () {
    const m = el('qbModal');
    if (m) m.classList.remove('active');
  };

  // A status check that never got an answer -- no signal, the server down
  // or busy -- is not "not connected": it said nothing either way. Only the
  // server's own answer (connected: false) shows the Connect button; this
  // shows "Couldn't check" and Try again, keeping the last answer it had.
  // (What it last knew stays, for the snow bills' Send button.)
  const couldNotCheck = (e, was) => ({
    connected: !!(was && was.connected), env: was && was.env, company: was && was.company,
    // A fetch that never reached anywhere says only "Failed to fetch": no use to anyone.
    checkFailed: true, checkError: e && !(e instanceof TypeError) ? String(e.message || '') : '' });
  window.retryQuickBooks = function () { refresh(); };

  async function refresh() {
    if (!sends()) return;
    busy = true; render();
    try {
      state = await ask('/qb/status');
      if (state.connected) {
        await loadMap();
        const [c, i] = await Promise.all([
          ask('/qb/customers').catch(() => ({ customers: [] })),
          ask('/qb/items').catch(() => ({ items: [] })),
        ]);
        customers = c.customers || [];
        items = i.items || [];
        autoMatch();
      }
    } catch (e) {
      state = couldNotCheck(e, state);
    }
    busy = false;
    render();
  }

  async function loadMap() {
    try {
      map = (await window.YDDb.get('settings', MAP_DOC)) || { customers: {}, items: {} };
    } catch (e) { map = { customers: {}, items: {} }; }
    map.customers = map.customers || {};
    map.items = map.items || {};
  }

  function saveMap() {
    return Promise.resolve(window.YDDb.put('settings', MAP_DOC, map))
      .catch(e => console.warn('[qb] mapping not saved:', e.code || e.message));
  }

  // Names that are obviously the same are matched without being asked about.
  // Anything less than obvious is left blank rather than guessed, because a
  // wrong match means an invoice raised against the wrong customer.
  function tidy(s) {
    return String(s || '').toLowerCase()
      // Dashes of every kind become spaces. The same customer is written
      // "Acme - O'Brien" in QuickBooks and "Acme — O'Brien" here, and treating
      // those as different names would leave an obvious match unmade.
      .replace(/[‐-―−-]/g, ' ')
      .replace(/[.,'‘’“”]/g, '')
      .replace(/\b(llc|inc|ltd|co|company|and|&)\b/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }

  // A name two QuickBooks customers share is no match at all: which of them
  // is not obvious. A match Jonah cleared by hand is stored as false and never
  // guessed again; one never set is missing (or null).
  function byTidyName(list) {
    const out = {}, twice = {};
    list.forEach(o => { const k = tidy(o.name); if (k in out) twice[k] = true; else out[k] = o.id; });
    Object.keys(twice).forEach(k => { delete out[k]; });
    return out;
  }
  const unset = v => v === undefined || v === null;
  function autoMatch() {
    const accounts = (window.YDSnow && YDSnow.accounts()) || {};
    const byName = byTidyName(customers);
    const known = {};
    customers.forEach(o => { known[String(o.id)] = true; });
    let added = 0;
    Object.keys(accounts).forEach(id => {
      if (!unset(map.customers[id])) return;
      // The QuickBooks customer the account was made for (the server ties
      // one made from an estimate by QuickBooks' own id), before a guess by
      // name: one customer's several properties are named apart on the route
      // ("<business> — <street>") and match no QuickBooks name.
      const cid = String(accounts[id].customerId || '');
      const hit = (cid && known[cid] ? cid : '') || byName[tidy(accounts[id].name)];
      if (hit) { map.customers[id] = hit; added++; }
    });
    const byItem = byTidyName(items);
    LINE_KINDS.forEach(([key, label]) => {
      if (!unset(map.items[key])) return;
      const hit = byItem[tidy(label)] || byItem[tidy(key)];
      if (hit) { map.items[key] = hit; added++; }
    });
    if (added) saveMap();
  }

  // Cleared is written as false, not left out: the map is saved by merging,
  // so a key left out kept the old match -- and the next send raised the
  // invoice against the customer that had just been unpicked.
  window.setQbCustomer = function (accountId, customerId) {
    map.customers[accountId] = customerId || false;
    saveMap(); render();
  };
  window.setQbItem = function (key, itemId) {
    map.items[key] = itemId || false;
    saveMap(); render();
  };

  window.connectQuickBooks = async function () {
    try {
      const { url } = await ask('/qb/connect-url');
      // A full navigation, not a popup: Intuit's consent screen refuses to run
      // in one, and a phone handles a redirect far better anyway.
      window.location.href = url;
    } catch (e) {
      showToast(e.message);
    }
  };

  window.disconnectQuickBooks = async function () {
    if (!(await ydConfirm('Nothing already in QuickBooks changes. ' +
                 'Until it is connected again, estimates can’t be sent to QuickBooks, accepted ones and ' +
                 'payments aren’t picked up, and snow billing goes back to being exported as a file.',
                 { title: 'Disconnect QuickBooks?', ok: 'Disconnect', danger: true }))) return;
    try { await ask('/qb/disconnect'); showToast('Disconnected'); }
    catch (e) { showToast(e.message); }
    refresh();
  };

  function render() {
    const wrap = el('qbBody');
    if (!wrap) return;

    if (busy && !state) { wrap.innerHTML = '<p class="empty-msg">Checking…</p>'; return; }
    if (!state) { wrap.innerHTML = '<p class="empty-msg">Not checked yet.</p>'; return; }

    if (state.checkFailed) {
      const offline = navigator.onLine === false;
      wrap.innerHTML =
        '<div class="qb-intro qb-unknown">' +
          '<p><b>Couldn’t check QuickBooks just now.</b> ' +
          (offline ? 'This device has no signal. ' : 'The Job Hub server didn’t give an answer. ') +
          'That doesn’t mean it is disconnected' +
          (state.connected ? ' — it was connected' + (state.company ? ' to ' + esc(state.company) : '') + ' the last time it was checked' : '') +
          '.</p>' +
          (state.checkError && !offline ? '<div class="qb-sub">' + esc(state.checkError) + '</div>' : '') +
          '<button class="btn btn-filled clock-big" onclick="retryQuickBooks()"' + (busy ? ' disabled' : '') + '>' +
            (busy ? 'Checking…' : 'Try again') + '</button>' +
        '</div>';
      return;
    }

    if (!state.connected) {
      wrap.innerHTML =
        '<div class="qb-intro">' +
          '<p>Connecting QuickBooks lets Job Hub put your estimates in QuickBooks for the customer ' +
          'to read and sign, make the invoice when one is accepted, keep an eye on what has been paid, ' +
          'and send the snow bills every two weeks — instead of typing them in twice or exporting a file. ' +
          'QuickBooks gives every estimate and invoice its own number, so the two can never drift apart.</p>' +
          (state.env === 'sandbox'
            ? '<div class="qb-note">This is pointed at a <strong>practice company</strong>, ' +
              'not your real books. Nothing here can touch your accounts.</div>' : '') +
          (state.error ? '<div class="qb-warn">' + esc(state.error) + '</div>' : '') +
          // Connecting is the owner's alone (the server refuses anyone else).
          (window.YDAuth && YDAuth.isOwner
            ? '<button class="btn btn-filled clock-big" onclick="connectQuickBooks()">Connect to QuickBooks</button>'
            : '<p class="hint">Only the owner can connect QuickBooks.</p>') +
        '</div>';
      return;
    }

    const accounts = (window.YDSnow && YDSnow.accounts()) || {};
    const ids = Object.keys(accounts).sort((a, b) =>
      String(accounts[a].name).localeCompare(accounts[b].name));
    const unmatched = ids.filter(id => !map.customers[id]).length;

    wrap.innerHTML =
      '<div class="qb-top">' +
        '<div><div class="qb-co">' + esc(state.company || 'Connected') + '</div>' +
        '<div class="qb-sub">' +
          (state.env === 'sandbox' ? 'Practice company' : 'Live company') +
          (state.refreshedAt ? ' · last checked ' + niceDate(state.refreshedAt) : '') +
        '</div></div>' +
        (window.YDAuth && YDAuth.isOwner ? '<button class="btn btn-sm" onclick="disconnectQuickBooks()">Disconnect</button>' : '') +
      '</div>' +
      (state.warning ? '<div class="qb-warn">' + esc(state.warning) + '</div>' : '') +
      (state.env === 'sandbox'
        ? '<div class="qb-note">A <strong>practice company</strong> — invoices raised ' +
          'here do not appear in your real books.</div>' : '') +
      '<p class="hint qb-what">Estimates, their invoices and payments go through this connection — from the Estimate ' +
        'on each job. Below is what the snow bills need: what each line is sold as, and which customer each snow account is.</p>' +

      '<div class="qb-head">Snow bills — what each line is sold as</div>' +
      '<div class="qb-rows">' +
        LINE_KINDS.map(([key, label, hint]) =>
          '<div class="qb-row">' +
            '<div><span class="qb-name">' + label + '</span>' +
            '<span class="qb-hint">' + hint + '</span></div>' +
            pick(items, map.items[key], 'setQbItem(\'' + key + '\', this.value)') +
          '</div>').join('') +
      '</div>' +

      '<div class="qb-head">Which customer each account is' +
        (unmatched ? '<span class="qb-todo">' + unmatched + ' to set</span>' : '') + '</div>' +
      (ids.length
        ? '<div class="qb-rows">' + ids.map(id =>
            '<div class="qb-row' + (map.customers[id] ? '' : ' unset') + '">' +
              '<div><span class="qb-name">' + esc(accounts[id].name) + '</span>' +
              (accounts[id].address ? '<span class="qb-hint">' + esc(accounts[id].address) + '</span>' : '') +
              '</div>' +
              pick(customers, map.customers[id], 'setQbCustomer(\'' + id + '\', this.value)') +
            '</div>').join('') + '</div>'
        : '<p class="empty-msg">No snow accounts yet.</p>') +

      '<div class="hint">Matched by name where the names are obviously the same. ' +
      'Anything else is left blank rather than guessed — an invoice raised against ' +
      'the wrong customer is worse than one not raised.</div>';
  }

  function pick(list, chosen, handler) {
    return '<select class="searchable" onchange="' + handler + '">' +
      '<option value="">— not set —</option>' +
      list.map(o => '<option value="' + esc(o.id) + '"' +
        (String(o.id) === String(chosen) ? ' selected' : '') + '>' +
        esc(o.name) + '</option>').join('') +
    '</select>';
  }

  function niceDate(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  // ------------------------------------------------------------- sending
  //
  // Snow is billed every two weeks, one invoice per customer for all their
  // visits since the last (snowbills.js; Jonah, 30 Nov 2026) -- no longer
  // storm by storm. That file builds the bills; this one says which
  // QuickBooks customer and product each is, and asks the server.

  // The matches and the connection, checked before anything is sent: the
  // customer list loads when the QuickBooks screen opens, which may not have
  // happened yet this session, and a check that got no answer is asked
  // again. True only when QuickBooks said it is connected.
  async function readyToSend() {
    if (!sends()) return false;
    if (!state || !state.connected || !customers.length || state.checkFailed) await refresh();
    return !!(state && state.connected && !state.checkFailed);
  }
  // The map as last read, for the bills screen to say who is not matched
  // yet without asking QuickBooks for its whole customer list.
  async function readMap() { if (sends() && !(map.customers && Object.keys(map.customers).length)) await loadMap(); return map; }
  // A dead connection, from a send: the Connect screen with the reason.
  function lostConnection(e) {
    state = { connected: false, reconnect: true, error: e.message, env: state && state.env };
    openQuickBooks();
  }

  // At sign-in only the status is asked for. That call is what keeps the
  // QuickBooks connection from expiring over a quiet summer, so it has to run;
  // the full customer and item lists are three more round trips over a phone
  // signal and are only needed once the QuickBooks screen is opened.
  async function checkStatus() {
    try { state = await ask('/qb/status'); }
    catch (e) { state = couldNotCheck(e, state); }
    // The snow bills usually draw before this answers; their Send button
    // depends on the answer.
    document.dispatchEvent(new CustomEvent('yd-qb-status'));
  }

  window.YDQuickBooks = {
    state: () => state,
    connected: () => !!(state && state.connected),
    refresh: refresh,
    // For the snow bills (snowbills.js).
    map: () => map,
    customers: () => customers,     // [{id, name, email}] once read
    readMap: readMap,
    readyToSend: readyToSend,
    lostConnection: lostConnection,
    ask: ask,
  };

  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    // Coming back from Intuit: the page reloads, so look at the connection.
    if (a.mode === 'cloud' && a.user && ydCan('billing', 'change')) {
      checkStatus();
    }
  });
})();

// Money → 🔎 Books check: what each check of the books found (owner only).
//
// Jonah, 15 Dec 2026: "i also want everything receipts and books and
// everything to be audited by you quarterly and twice when we go to file
// taxes to make sure jobs arent missing receipts for material etc any
// issues big or small flagged for me to go over to mention to my accountant
// who files my taxes."
//
// The server writes booksAudits/{id} (functions/booksaudit.py): on Jan 15
// (the year just ended), Mar 1 (before filing), Apr 10, Jul 10 and Oct 10
// (the quarter just ended), and when he presses Check the books now. Each
// has a summary and items {level big|small, title, detail, fix, ask, place,
// jobId}; he ticks them off (ticks {n: {at, by}}, the one field he writes).
// "Questions for your accountant" lists every ask on one screen to copy.
(function () {
  'use strict';

  const COL = 'booksAudits';
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isOwner = () => !!(window.YDAuth && YDAuth.mode === 'cloud' && YDAuth.user && YDAuth.isOwner === true);
  const PLACE_WORDS = {
    receipts: '🧾 Receipts to sort', 'receipts:notinqb': '⚠️ Not in QuickBooks yet', 'receipts:season': '🧹 Season photo cleanup',
    'money:pay': '💸 To pay', quickbooks: '🔗 QuickBooks', alljobs: '📊 All Jobs',
  };

  let audits = {}, unwatch = null, who = null, pick = '', busy = '', heard = false;
  const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const placeName = id => (window.YDReceipts && YDReceipts.placeName && YDReceipts.placeName(id)) ||
    ({ job: 'Jobs' }[id]) || id;

  const newest = () => Object.values(audits).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const current = () => audits[pick] || newest().find(a => !a.error || (a.items || []).length) || newest()[0] || null;
  const ticked = (a, n) => !!((a.ticks || {})[String(n)]);
  const openItems = a => (a.items || []).filter((x, n) => !ticked(a, n));
  const openBig = a => openItems(a).filter(x => x.level === 'big');
  const SCHEDULED = /^\d{4}-(year|tax|q[1-3])$/;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // '2026-10-01' → 'Oct 1, 2026'; '2026-10' → 'Oct 2026'.
  const ymd = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? MON[+m[2] - 1] + ' ' + (+m[3]) + ', ' + m[1] : (d || ''); };
  const ym = d => { const m = /^(\d{4})-(\d{2})/.exec(d || ''); return m ? MON[+m[2] - 1] + ' ' + m[1] : (d || ''); };

  function changed() {
    document.dispatchEvent(new CustomEvent('yd-booksaudit'));
    if (window.YDMoney && YDMoney.showing('audit')) draw();
  }

  function watch() {
    if (unwatch) { unwatch(); unwatch = null; }
    audits = {}; heard = false;
    if (!isOwner() || !window.YDDb || !YDDb.watch) return;
    unwatch = YDDb.watch(COL, changes => {
      heard = true;
      changes.forEach(c => {
        if (c.type === 'removed' || !c.data) delete audits[c.id];
        else audits[c.id] = Object.assign({ id: c.id }, c.data);
      });
      changed();
    }, () => {});
  }

  function day(iso) {
    const t = Date.parse(iso || '');
    return isNaN(t) ? '' : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function itemHtml(a, x, n) {
    const done = ticked(a, n);
    const go = x.jobId ? '<button type="button" class="btn btn-sm" onclick="ydGoTo(\'job:' + esc(x.jobId) + ':costs\')">📋 Open the job</button>'
      : x.place && PLACE_WORDS[x.place] ? '<button type="button" class="btn btn-sm" onclick="ydGoTo(\'' + esc(x.place) + '\')">' + PLACE_WORDS[x.place] + '</button>' : '';
    return '<div class="ba-item' + (done ? ' done' : '') + (x.level === 'big' ? ' big' : '') + '">' +
      '<label class="ba-tick"><input type="checkbox"' + (done ? ' checked' : '') + ' onchange="baTick(\'' + esc(a.id) + '\',' + n + ',this.checked)">' +
        '<b>' + (x.level === 'big' ? '❗ ' : '') + esc(x.title) + '</b></label>' +
      (x.detail ? '<p>' + esc(x.detail) + '</p>' : '') +
      (x.fix ? '<p class="ba-fix">🔧 ' + esc(x.fix) + '</p>' : '') +
      (x.ask ? '<p class="ba-ask">💬 Ask your accountant: ' + esc(x.ask) + '</p>' : '') +
      (go ? '<div class="ba-go">' + go + '</div>' : '') +
    '</div>';
  }

  function draw() {
    const box = el('baBody'), sec = el('baSection');
    if (!box || !sec) return;
    sec.hidden = !isOwner();
    if (!isOwner()) return;
    const list = newest(), a = current();
    const head = '<p class="muted">Job Hub checks the books by itself on Jan 15 (the year just ended), Mar 1 (the same year again, ' +
      'before your taxes are filed — that’s the list to go over with your accountant) and Apr 10, Jul 10 and Oct 10 (the quarter just ended). ' +
      'These are things to check, not findings or tax advice.</p>' +
      '<details class="ba-what"><summary>What it checks — and what it doesn’t</summary><ul>' +
        '<li>Jobs worked or finished with materials planned and no receipts on them, or far fewer than the estimate planned</li>' +
        '<li>Receipts still to sort, bills past due, receipts set aside, receipt photos that never reached QuickBooks or aren’t entered there yet</li>' +
        '<li>QuickBooks (read only, nothing changed): expenses on Uncategorized or Ask My Accountant, and $75+ expenses with no receipt attached</li>' +
        '<li>Where the money went: business by place, your own by store, month by month</li>' +
        '<li><b>Not checked:</b> what customers owe or paid, payroll, sub payments, bank-feed items still waiting in QuickBooks’ For review, ' +
          'and your bank statements (that’s a later step)</li></ul></details>' +
      '<div class="ba-btns"><button type="button" class="btn btn-sm" onclick="baRunNow(\'quarter\')"' + (busy ? ' disabled' : '') + '>' +
        (busy === 'quarter' ? 'Checking… (about a minute)' : '🔎 Check this quarter so far') + '</button>' +
        '<button type="button" class="btn btn-sm" onclick="baRunNow(\'year\')"' + (busy ? ' disabled' : '') + '>' +
        (busy === 'year' ? 'Checking… (about a minute)' : '📅 Check this year so far') + '</button></div>';
    if (!heard) { box.innerHTML = head + '<p class="muted">Loading…</p>'; return; }
    if (!a) { box.innerHTML = head + '<p class="muted">No check yet — the first by itself is Jan 15, or press Check the books now.</p>'; return; }
    const items = a.items || [];
    const open = openItems(a), asks = open.filter(x => x.ask);
    const chips = list.length > 1 ? '<div class="ba-chips">' + list.slice(0, 8).map(x =>
      '<button type="button" class="rc-dest-chip' + (x.id === a.id ? ' on' : '') + '" onclick="baPick(\'' + esc(x.id) + '\')">' + esc(x.label || x.id) + '</button>').join('') + '</div>' : '';
    box.innerHTML = head + chips +
      '<h4 class="ba-title">' + esc(a.label || a.id) + ' <span class="muted">· ' + esc(day(a.at)) + '</span></h4>' +
      (a.error || a.lastError ? '<p class="rc-tag rc-owed">' + esc(a.error ? a.error : 'The last try failed: ' + a.lastError) +
        (a.error && SCHEDULED.test(a.id) ? ' — it tries again by itself each hour today' : '') + '</p>' +
        '<div class="ba-btns"><button type="button" class="btn btn-sm" onclick="baAgain(\'' + esc(a.id) + '\')"' + (busy ? ' disabled' : '') + '>' +
          (busy === 'again' ? 'Checking…' : '↻ Try again') + '</button></div>' : '') +
      (a.facts && a.facts.quickbooksError ? '<p class="muted">⚠️ ' + esc(a.facts.quickbooksError) + ' — the QuickBooks part was left out' +
        (SCHEDULED.test(a.id) ? '; it tries again by itself.' : '.') + '</p>' : '') +
      (a.summary ? '<p class="ba-summary">' + esc(a.summary) + '</p>' : '') +
      (items.length ? '<p class="muted">' + open.length + ' of ' + items.length + ' left to go over' +
        (asks.length ? ' · ' + asks.length + ' question' + (asks.length === 1 ? '' : 's') + ' for your accountant' : '') + '</p>' : '') +
      items.map((x, n) => itemHtml(a, x, n)).join('') +
      (asks.length ? '<div class="ba-btns"><button type="button" class="btn btn-sm" onclick="baCopyAsks(\'' + esc(a.id) + '\')">📋 Copy the questions for your accountant</button></div>' : '') +
      spendHtml(a);
  }

  // Where the money went, from the check's own figures (not Claude's words).
  function spendHtml(a) {
    const f = a.facts || {}, biz = (f.receipts && f.receipts.businessByPlace) || {}, me = f.personalSpending || {}, months = f.byMonth || [];
    const before = (f.quickbooks && f.quickbooks.noReceiptBeforeKeptFrom) || null;
    const places = Object.keys(biz);
    if (!places.length && !(me.byStore || []).length && !months.length) return '';
    const bizTotal = places.reduce((t, p) => t + Number(biz[p] || 0), 0);
    const row = (a1, b1) => '<tr><td>' + esc(a1) + '</td><td class="ba-num">' + money(b1) + '</td></tr>';
    return '<details class="ba-spend"' + (/year|tax/.test(a.kind || '') ? ' open' : '') + '><summary>💵 Where the money went · ' +
        esc(ymd(f.period && f.period.from)) + ' – ' + esc(ymd(f.period && f.period.to)) + '</summary>' +
      '<p class="muted">From receipts filed in Job Hub' + (before && before.count ? '. ' + before.count + ' QuickBooks expense' +
        (before.count === 1 ? '' : 's') + ' (' + money(before.dollars) + ') from before Dec 15, 2026 have no receipt attached — expected: ' +
        'receipts weren’t kept for every purchase then.' : '.') + '</p>' +
      (places.length ? '<h5>Business, by place · ' + money(bizTotal) + '</h5><table class="ba-table">' +
        places.map(p => row(placeName(p), biz[p])).join('') + '</table>' : '') +
      ((me.byStore || []).length ? '<h5>Your own, by store · ' + money(me.dollars) + (me.stores > me.byStore.length ? ' (biggest ' + me.byStore.length + ' of ' + me.stores + ' stores)' : '') +
        '</h5><table class="ba-table">' + me.byStore.map(x => row(x.store, x.dollars)).join('') + '</table>' : '') +
      (months.length ? '<h5>Month by month</h5><table class="ba-table"><tr><th></th><th class="ba-num">Business</th><th class="ba-num">Your own</th></tr>' +
        months.map(m => '<tr><td>' + esc(ym(m.month)) + '</td><td class="ba-num">' + money(m.business) + '</td><td class="ba-num">' + money(m.personal) + '</td></tr>').join('') +
        '</table>' : '') +
      '<div class="ba-btns"><button type="button" class="btn btn-sm" onclick="baCopySpend(\'' + esc(a.id) + '\')">📋 Copy as a spreadsheet</button></div>' +
    '</details>';
  }

  window.baCopySpend = function (id) {
    const a = audits[id], f = (a && a.facts) || {};
    if (!a) return;
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [['Kind', 'Place / store / month', 'Business', 'Your own'].map(q).join('\t')];
    Object.entries((f.receipts && f.receipts.businessByPlace) || {}).forEach(([p, d]) => lines.push([q('Business'), q(placeName(p)), d, ''].join('\t')));
    ((f.personalSpending || {}).byStore || []).forEach(x => lines.push([q('Your own'), q(x.store), '', x.dollars].join('\t')));
    (f.byMonth || []).forEach(m => lines.push([q('Month'), q(ym(m.month)), m.business, m.personal].join('\t')));
    copy(lines.join('\n'), 'Copied — paste it into a spreadsheet');
  };

  window.baPick = function (id) { pick = id; draw(); };

  window.baTick = function (id, n, on) {
    const a = audits[id];
    if (!a || !isOwner()) return;
    const ticks = Object.assign({}, a.ticks || {});
    // Untaken is written as null: put() merges, so a key left out would stay.
    ticks[String(n)] = on ? { at: new Date().toISOString(), by: YDAuth.user.uid } : null;
    a.ticks = ticks;
    draw();
    YDDb.put(COL, id, { ticks: ticks }).catch(e => {
      if (typeof toast === 'function') toast('Couldn’t save that tick — ' + (e && e.message || 'try again'));
    });
    if (on && !openItems(a).length) closeCard(a);
  };

  // Every item ticked: its to-do card on My to-dos goes to Done (made by
  // booksaudit.py _card, id 'ba' + the check's id).
  async function closeCard(a) {
    const cid = 'ba' + String(a.id || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    try {
      const board = await YDDb.get('boards', 'todo');
      const card = await YDDb.get('boards/todo/cards', cid);
      const done = board && board.doneColumn;
      if (!card || !done || card.column === done) return;
      const now = new Date().toISOString();
      YDDb.put('boards/todo/cards', cid, { column: done, doneAt: now, updatedAt: now, updatedBy: YDAuth.user.uid })
        .catch(() => {});
      if (typeof toast === 'function') toast('All gone over — its to-do card is done');
    } catch (e) { /* the card stays; he can move it */ }
  }

  function copy(text, said) {
    const done = () => { if (typeof toast === 'function') toast(said); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => window.prompt('Copy this:', text));
    else window.prompt('Copy this:', text);
  }

  window.baCopyAsks = function (id) {
    const a = audits[id];
    if (!a) return;
    // Only the ones not ticked off (asked already = ticked).
    const lines = openItems(a).filter(x => x.ask).map((x, n) => (n + 1) + '. ' + x.ask + (x.detail ? '\n   (' + x.detail + ')' : ''));
    copy((a.label || '') + '\n\n' + lines.join('\n\n'), 'Copied ' + lines.length + ' question' + (lines.length === 1 ? '' : 's'));
  };

  // A check that failed: run it again (a scheduled one by its id, one made
  // by hand as the same span).
  window.baAgain = function (id) {
    if (SCHEDULED.test(id)) return ask({ again: id }, 'again');
    return ask({ span: /^now-year-/.test(id) ? 'year' : 'quarter' }, 'again');
  };
  window.baRunNow = span => ask({ span: span === 'year' ? 'year' : 'quarter' }, span === 'year' ? 'year' : 'quarter');
  async function ask(body, why) {
    if (busy || !isOwner() || !window.YDClaude || !YDClaude.post) return;
    busy = why; draw();
    try {
      const got = await YDClaude.post('/books/audit-now', body);
      if (got && got.id) pick = got.id;
      if (got && got.error && typeof toast === 'function') toast(got.error);
    } catch (e) {
      if (typeof toast === 'function') toast('The check couldn’t run just now — ' + (e && e.message || 'try again'));
    }
    busy = ''; draw();
  }

  // Opened from Money, Home, a card's button or the push.
  function show() { draw(); }
  window.openBooksAudit = function () { if (window.YDMoney) YDMoney.show('audit'); };

  document.addEventListener('yd-auth', e => {
    const d = e.detail || {};
    const k = d.mode === 'cloud' && d.user && d.isOwner ? d.user.uid : null;
    if (k === who) return;
    who = k; pick = ''; busy = '';
    if (k) watch(); else { if (unwatch) { unwatch(); unwatch = null; } audits = {}; heard = false; changed(); }
  });

  window.YDBooksAudit = {
    show: show,
    // Home: the newest check's BIG items not ticked off (small ones and
    // questions don't nag); Money's button says both.
    left: () => { const a = isOwner() ? current() : null; return a && !a.error ? openBig(a).length : 0; },
    open: () => { const a = isOwner() ? current() : null; return a && !a.error ? openItems(a).length : 0; },
    latest: () => (isOwner() ? current() : null),
  };
})();

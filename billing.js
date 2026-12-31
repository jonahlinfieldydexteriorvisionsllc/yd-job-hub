// Closed storms: what they earned, and getting them into QuickBooks.
//
// The point of this file is that a storm should never be typed up twice. The
// app was there when the work happened -- it knows who was visited, how many
// times, how deep it was, how long it took and what that bills. An invoice is
// a rearrangement of facts already recorded, not a fresh act of data entry.

(function () {
  'use strict';

  const DUE_DAYS = 30;

  let storms = {};          // closed storms, id -> record
  // Abandoned ones (stages.js: Open -> Closed or Abandoned), never billed:
  // listed under the closed ones so they can be seen -- and deleted.
  let abandoned = {};
  let billingCache = {};    // id -> billing record (owner only)
  let unsub = null;

  // A missing figure prints as a dash, never as "$NaN". This goes in front of
  // customers: a storm closed by an older version of the app, or a record that
  // only half arrived, should look incomplete rather than broken.
  const money = c => (typeof c === 'number' && isFinite(c))
    ? '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '—';
  const accountName = id => ((window.YDSnow && YDSnow.accounts()[id]) || {}).name || id;
  // A count that came from a crew phone (salt bags, depth), or 0. Storms
  // closed before the stop figures were checked could hold text there, and
  // adding text to a total turns the total into text -- which this screen
  // then drew as HTML.
  const count = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
  // How much salt a visit's line says went down -- pounds, or (storms before
  // 12 Oct 2026) bags.
  // One customer's salt on a storm as invoice lines: every visit salted at
  // the same price put on one line, its quantity the number of times salt
  // went down (Jonah, 10 Nov 2026: "invoices properly show everything
  // including number of salt applications"). [{cents each, n, words}], in
  // pass order; a price that changed between passes is a line of its own.
  // `labelOf` (a two-week snow bill, snowbills.js): the lines are already in
  // the order to print, and each salting is named by its day -- "Dec 3:
  // 120 lb" -- since a bill holds several storms; one with no weight still
  // names its day.
  function saltGroups(lines, labelOf) {
    const by = {}, order = [];
    const list = (lines || []).slice();
    if (!labelOf) list.sort((a, b) => (count(a.pass) || 1) - (count(b.pass) || 1));
    list.forEach(l => {
      const c = count(l.saltCents);
      if (!(c > 0)) return;
      if (!by[c]) { by[c] = { cents: c, n: 0, lbs: [] }; order.push(c); }
      const g = by[c];
      g.n++;
      const lb = count(l.saltLbs) > 0 ? count(l.saltLbs).toLocaleString('en-US') + ' lb'
        : count(l.saltBags) > 0 ? count(l.saltBags) + ' bags' : '';
      if (labelOf) {
        const day = String(labelOf(l) || '');
        if (day || lb) g.lbs.push(day && lb ? day + ': ' + lb : day || lb);
      } else if (lb) g.lbs.push((count(l.pass) > 1 ? 'pass ' + count(l.pass) + ': ' : '') + lb);
    });
    return order.map(c => Object.assign(by[c], {
      words: 'Salt application' + (by[c].n > 1 ? 's (' + by[c].n + ')' : '') +
        (by[c].lbs.length ? ' — ' + by[c].lbs.join(', ') : ''),
    }));
  }
  // A trip charge: a property already cleared when the crew got there
  // (storm.js "Already cleared"), billed the drive and nothing else. No
  // depth, no time on site: it isn't a visit in any count of visits.
  const isTrip = l => !!l && l.kind === 'trip';
  // A skipped stop that was already cleared: its trip charge is a line.
  const clearedSkip = x => !!x && x.reason === 'Already cleared';
  const saltNote = l => (l.saltLbs != null && count(l.saltLbs) > 0) ? ' — ' + count(l.saltLbs).toLocaleString('en-US') + ' lb'
    : l.saltBags ? ' — ' + l.saltBags + ' bags' : '';

  // ------------------------------------------------------- dates and seasons
  //
  // Always worked out from the storm's timestamp rather than read off its
  // stored label, so a storm recorded before the label carried a year still
  // shows one. Two Januarys from now, 'Thu, Jan 14' on an invoice line is
  // ambiguous, and these records are what invoices are raised from.

  const stormStart = s => new Date((s && (s.startedAt || s.closedAt)) || 0);

  function stormDay(s) {
    const d = stormStart(s);
    if (!d.getTime()) return '';
    return d.toLocaleDateString('en-US',
      { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }

  function stormTitle(s, id) {
    const day = stormDay(s);
    if (!day) return (s && s.label) || id;
    const inches = s.accumulationInches;
    return day + (inches != null ? ' · ' + inches + '"' : '');
  }

  // A snow season runs across the turn of the year, so the calendar year is
  // the wrong bucket: December and the January after it are one winter's work.
  // Anything from July onwards starts that year's season; anything before it
  // belongs to the season that began the previous year.
  function seasonOf(s) {
    const d = stormStart(s);
    if (!d.getTime()) return 'Undated';
    const y = d.getFullYear();
    const startYear = d.getMonth() >= 6 ? y : y - 1;
    return startYear + '–' + String(startYear + 1).slice(2);
  }

  function usDate(iso) {
    const d = new Date(iso);
    return (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear();
  }
  function plusDays(iso, n) {
    const d = new Date(iso);
    d.setDate(d.getDate() + n);
    return usDate(d.toISOString());
  }

  // ------------------------------------------------------- invoice numbers
  //
  // QuickBooks keeps its own running number and expects the next invoice to
  // continue it. There is no connection to QuickBooks to read that number
  // from, so the owner tells the app once where the sequence is up to and the
  // app carries on from there.
  //
  // The important part is that a number, once given out, is WRITTEN DOWN
  // AGAINST THE STORM. Exporting the same storm a second time -- to redo a
  // failed import, or because a file was lost -- must produce the same numbers
  // it produced the first time. If it invented new ones, a re-import would
  // land as a second set of invoices for work already billed.
  //
  // Only a storm that has never been exported consumes new numbers.

  const INVOICE_DOC = 'invoicing';
  let invoiceSettings = null;

  // Read fresh every time rather than once per session: the laptop and the
  // phone each kept their own copy of "next number" and would both hand out
  // the same one. Falls back to the last known copy with no signal.
  async function invoicing() {
    try {
      invoiceSettings = (await window.YDDb.get('settings', INVOICE_DOC)) || invoiceSettings || {};
    } catch (e) { invoiceSettings = invoiceSettings || {}; }
    return invoiceSettings;
  }

  // Returns { accountId: 'number' } for this storm, assigning and saving any
  // that have not been given out yet. `b` must be the server's copy of the
  // storm's billing (see exportStormCsv).
  //
  // The "next number" and the storm's numbers are read and written in ONE
  // step on the server (YDDb.transact). Read separately -- even both from the
  // server -- two devices exporting at the same moment could each read the
  // same "next" and give out the same numbers (review B11, 6 Oct 2026); in a
  // transaction the second is run again on what the first wrote. With no
  // signal it fails, and nothing is numbered.
  async function invoiceNumbersFor(id, b, accountIds) {
    const known = Object.assign({}, b.invoiceNos || {});
    if (!accountIds.some(a => !known[a])) return known;

    let out = null, cfgOut = null;
    await window.YDDb.transact([['settings', INVOICE_DOC], ['storms/' + id + '/private', 'billing']], ([cfg, bill]) => {
      cfg = cfg || {};
      const existing = Object.assign({}, (bill && bill.invoiceNos) || {});
      const missing = accountIds.filter(a => !existing[a]);
      out = existing; cfgOut = cfg;
      if (!missing.length) return [null, null];       // another device has just numbered them
      // No starting point set yet: fall back to a storm-based reference, which
      // is unique but does not pretend to continue anybody's sequence.
      if (cfg.nextInvoiceNo == null) {
        const d = stormStart(storms[id]);
        const stamp = String(d.getFullYear()).slice(2) +
          two(d.getMonth() + 1) + two(d.getDate()) + '-' + two(d.getHours()) + two(d.getMinutes());
        const taken = Object.keys(existing).length;
        missing.forEach((a, i) => { existing[a] = 'SNOW-' + stamp + '-' + two(taken + i + 1); });
        // Written against the storm like a sequence number. These used to be
        // worked out afresh on every export, so once a starting number was set
        // the same storm came out with a second set -- and re-importing it
        // raised every invoice again.
        return [null, { invoiceNos: existing }];
      }
      let next = parseInt(cfg.nextInvoiceNo, 10) || 1;
      const prefix = cfg.invoicePrefix || '';
      missing.forEach(a => { existing[a] = prefix + next; next++; });
      cfgOut = Object.assign({}, cfg, { nextInvoiceNo: next });
      return [{ nextInvoiceNo: next }, { invoiceNos: existing }];
    });
    invoiceSettings = cfgOut;
    b.invoiceNos = out;
    return out;
  }

  const two = n => String(n).padStart(2, '0');

  // Numbering is done one storm at a time. Each export reads what the server
  // holds and then records what it handed out; two side by side -- a double
  // tap, or two storms exported in quick succession -- could both read before
  // either had recorded, and give out the same numbers twice.
  let numberingTurn = Promise.resolve();
  function oneAtATime(task) {
    const turn = numberingTurn.then(task);
    numberingTurn = turn.catch(() => {});
    return turn;
  }

  // The accounts on a storm's bill, in the order their invoices are numbered.
  function accountOrder(b) {
    const ids = {};
    b.lines.forEach(l => { ids[l.accountId] = true; });
    return Object.keys(ids).sort((x, y) => accountName(x).localeCompare(accountName(y)));
  }

  // Set from the season report, so the sequence can be pointed at whatever
  // QuickBooks is actually up to.
  window.setInvoiceStart = async function () {
    if (!ydCan('billing', 'change')) { showToast('Only someone who can change billing can set this'); return; }
    const cfg = await invoicing();
    const read = v => parseInt(String(v).replace(/[^0-9]/g, ''), 10);
    const v = await ydPrompt('Each exported invoice takes the next number from here, so they carry on ' +
      'in order. Storms already exported keep the numbers they were given.',
      cfg.nextInvoiceNo != null ? String(cfg.nextInvoiceNo) : '', {
        title: 'Next invoice number in QuickBooks', type: 'number', ok: 'Save',
        check: v => read(v) > 0 ? '' : 'That is not a number' });
    if (v === null) return;
    const n = read(v);
    if (!(n > 0)) return;
    invoiceSettings = Object.assign({}, cfg, { nextInvoiceNo: n });
    // Not awaited: the promise waits for the server, so with a weak signal the
    // screen hung here. The number is in place locally at once and the next
    // export's server read sees it; a refusal still says so.
    Promise.resolve(window.YDDb.put('settings', INVOICE_DOC, { nextInvoiceNo: n }))
      .catch(e => {
        console.warn('[billing] next invoice number not saved:', e.code || e.message);
        showToast('Could not save that');
      });
    showToast('Next invoice will be ' + n);
    renderSeason();
  };

  // ---------------------------------------------------------------- loading

  // One read per storm at a time: the list redraws on every change to any
  // storm, and a redraw that started while the first was still reading asked
  // the server for every bill a second time.
  const fetching = {};      // id -> the read under way
  function billingFor(id) {
    if (billingCache[id]) return Promise.resolve(billingCache[id]);
    if (fetching[id]) return fetching[id];
    const key = authKey;
    const read = Promise.resolve(window.YDDb.get('storms/' + id + '/private', 'billing'))
      .then(b => {
        // Not into the next person's cache, after a sign-out meanwhile.
        if (b && authKey === key) billingCache[id] = b;
        return b;
      }, () => null)
      .then(b => { if (fetching[id] === read) delete fetching[id]; return b; });
    fetching[id] = read;
    return read;
  }

  function start() {
    if (unsub || !window.YDDb) return;
    // The next invoice number, for the season screen: otherwise it said "not
    // following QuickBooks yet" after every load until something was exported.
    invoicing().then(() => { if (window.renderSeason) renderSeason(); });
    unsub = window.YDDb.watch('storms', changes => {
      changes.forEach(c => {
        if (c.type === 'removed') { delete storms[c.id]; delete abandoned[c.id]; delete billingCache[c.id]; return; }
        // Its one status: only a closed storm is billed.
        const st = window.YDStages.storm(c.data).id;
        if (st === 'closed') storms[c.id] = Object.assign({ id: c.id }, c.data);
        else delete storms[c.id];
        if (st === 'abandoned') abandoned[c.id] = Object.assign({ id: c.id }, c.data);
        else delete abandoned[c.id];
      });
      render();
      document.dispatchEvent(new CustomEvent('yd-billing-changed'));
    });
  }

  // ---------------------------------------------------------------- render

  async function render() {
    const wrap = document.getElementById('stormHistoryWrap');
    if (!wrap) return;
    const ids = Object.keys(storms).sort().reverse();
    const gone = Object.keys(abandoned).sort().reverse();
    const section = wrap.closest('.section');
    if (section) section.hidden = !ids.length && !gone.length;
    if (!ids.length) { wrap.innerHTML = abandonedHtml(gone); return; }

    // All the bills at once, not one after another: each read waits on the
    // network, and every storm ever closed is listed (the season cards and
    // the season picker need them all).
    await Promise.all(ids.map(billingFor));

    // The cards are for the season on screen (the newest by default), not
    // every storm ever closed -- by the second winter those were all-time
    // totals that disagreed with the season table below them.
    const season = shownSeason && seasonsWithStorms().indexOf(shownSeason) !== -1 ? shownSeason : seasonsWithStorms()[0];
    const inSeason = ids.filter(id => seasonOf(storms[id]) === season);
    let seasonTotal = 0, seasonVisits = 0, seasonHours = 0;
    inSeason.forEach(id => {
      const b = billingCache[id];
      if (!b) return;
      seasonTotal += b.totalCents; seasonVisits += b.lines.length; seasonHours += b.crewHours;
    });

    wrap.innerHTML =
      '<div class="dash-totals" style="margin-bottom:16px">' +
        card('Storms' + (season ? ' ' + esc(season) : ''), inSeason.length) +
        card('Billable visits', seasonVisits) +
        card('Season revenue', money(seasonTotal), 'accent-top') +
        card('Per crew-hour', seasonHours ? money(Math.round(seasonTotal / seasonHours)) : '—', 'pos-top') +
      '</div>' +
      ids.map(id => {
        const s = storms[id], b = billingCache[id];
        return '<div class="storm-row">' +
          '<div class="storm-row-main">' +
            // Its one status, with when it was closed and by whom.
            '<div class="storm-row-name">' + esc(stormTitle(s, id)) + window.YDStages.chip(window.YDStages.storm(s)) + '</div>' +
            '<div class="storm-row-sub">' +
              (b ? b.lines.length + (b.lines.length === 1 ? ' visit · ' : ' visits · ') + b.crewHours + ' crew hrs · ' +
                   money(b.totalCents) + (b.saltCents ? ' (salt ' + money(b.saltCents) + ')' : '')
                 : 'billing not available') +
              (b && b.skipped && b.skipped.filter(x => !clearedSkip(x)).length ? ' · ' + b.skipped.filter(x => !clearedSkip(x)).length + ' skipped' : '') +
            '</div>' +
            // Billed with everyone's other visits every two weeks (snowbills.js;
            // Jonah, 30 Nov 2026), not storm by storm: where its visits stand.
            (b && window.YDSnowBills ? YDSnowBills.stormLine(id, b) : '') +
          '</div>' +
          '<div class="storm-row-actions">' +
            '<button class="btn btn-sm" onclick="stormDetail(\'' + id + '\')">Detail</button>' +
            (window.YDAuth && YDAuth.isOwner
              ? '<button class="btn btn-sm btn-danger" onclick="deleteStorm(\'' + id + '\')" title="Delete this storm">🗑 Delete</button>' : '') +
          '</div>' +
        '</div>';
      }).join('') + abandonedHtml(gone);

    if (window.renderSeason) renderSeason();
  }

  // The abandoned storms, folded under the closed ones: when, who abandoned
  // it, and -- for the owner -- Delete. Nothing in them is billed.
  function abandonedHtml(gone) {
    if (!gone.length) return '';
    return '<details class="storm-gone"><summary>' + gone.length + ' abandoned storm' + (gone.length === 1 ? '' : 's') +
        ' <span class="muted">— not billed</span></summary>' +
      gone.map(id => {
        const s = abandoned[id];
        return '<div class="storm-row"><div class="storm-row-main"><div class="storm-row-name">' + esc(stormTitle(s, id)) +
            window.YDStages.chip(window.YDStages.storm(s)) + '</div>' +
            '<div class="storm-row-sub">' + esc(String(s.stopCount || 0)) + ' stops on its route</div></div>' +
          '<div class="storm-row-actions">' +
            (window.YDAuth && YDAuth.isOwner
              ? '<button class="btn btn-sm btn-danger" onclick="deleteStorm(\'' + String(id).replace(/[^A-Za-z0-9_-]/g, '') + '\')" title="Delete this storm">🗑 Delete</button>' : '') +
          '</div></div>';
      }).join('') + '</details>';
  }

  function card(label, value, cls) {
    return '<div class="summary-card ' + (cls || '') + '">' +
      '<div class="summary-label">' + label + '</div>' +
      '<div class="summary-value">' + value + '</div></div>';
  }

  // A storm closed by mistake or as a try-out (Jonah, 14 Oct 2026: "delete
  // the one saved storm"): the owner deletes it whole -- the storm, every
  // stop and its billing -- in one go. Invoices already sent to QuickBooks
  // stay there; the question says so when numbers were handed out.
  window.deleteStorm = async function (id) {
    if (!(window.YDAuth && YDAuth.isOwner) || !window.YDDb) return;
    const s = storms[id] || abandoned[id], b = billingCache[id];
    if (!s) return;
    const numbered = b && b.invoiceNos ? Object.keys(b.invoiceNos).length : 0;
    if (!(await ydConfirm('Its stops and its billing are deleted with it' +
      (b ? ' (' + b.lines.length + ' visits, ' + money(b.totalCents) + ')' : '') + '. This cannot be undone.' +
      (numbered ? '\n\n' + numbered + ' invoice number(s) were handed out for it — anything already sent to QuickBooks stays there.' : ''),
      { title: 'Delete the storm of ' + stormTitle(s, id) + '?', ok: 'Delete the storm', danger: true }))) return;
    if (!storms[id] && !abandoned[id]) return;
    let stops = {}, priv = {};
    try {
      [stops, priv] = await Promise.all([window.YDDb.list('storms/' + id + '/stops'), window.YDDb.list('storms/' + id + '/private')]);
    } catch (e) { showToast('Could not read the storm — try again with signal'); return; }
    const gone = Object.keys(stops).map(k => ['storms/' + id + '/stops', k])
      .concat(Object.keys(priv).map(k => ['storms/' + id + '/private', k]))
      .concat([['storms', id]]);
    delete storms[id]; delete abandoned[id]; delete billingCache[id];
    render();
    Promise.resolve(window.YDDb.removeMany(gone))
      .then(() => showToast('Storm deleted'))
      .catch(e => { console.warn('[billing] storm not deleted', e); showToast('The storm was not deleted — ' + ((e && e.code) || e)); });
  };

  window.stormDetail = async function (id) {
    const s = storms[id], b = await billingFor(id);
    if (!b) { showToast('No billing recorded for that storm'); return; }

    // group the visits by account, since that is how an invoice reads
    const byAccount = {};
    b.lines.forEach(l => {
      (byAccount[l.accountId] = byAccount[l.accountId] || []).push(l);
    });
    const canFix = ydCan('billing', 'change');

    const rows = Object.keys(byAccount).sort((x, y) => accountName(x).localeCompare(accountName(y)))
      .map(aid => {
        const ls = byAccount[aid];
        const total = ls.reduce((t, l) => t + l.totalCents, 0);
        return '<tr><td class="bold">' + esc(accountName(aid)) + '</td>' +
          '<td>' + ls.filter(l => !isTrip(l)).length + (ls.some(isTrip) ? ' <span class="muted">+ trip</span>' : '') + '</td>' +
          // Escaped: depths come from crew phones (see count() above). Each
          // one opens the fix for that visit, for whoever may change bills.
          '<td>' + ls.map(l => {
            // A trip charge has no depth to fix: Don't bill on Snow → Bills takes it off.
            if (isTrip(l)) return '<span class="muted" title="Already cleared when the crew got there">trip charge ' + money(l.totalCents) + '</span>';
            const words = esc(count(l.inches)) + '"' + (l.saltOnly ? ' salt only' : '') + (l.fixedAt ? ' ✏️' : '');
            return canFix
              ? '<button class="link-btn" title="Fix this visit" onclick="fixVisitForm(\'' + sid(id) + '\', \'' + sid(l.accountId) + '\', ' +
                  (count(l.pass) || 1) + ')">' + words + '</button>'
              : words;
          }).join(', ') + '</td>' +
          '<td>' + ls.reduce((t, l) => t + l.minutes, 0) + ' min</td>' +
          '<td>' + money(ls.reduce((t, l) => t + l.plowCents, 0)) + '</td>' +
          // The salt and how many times it went down.
          '<td>' + (ls.some(l => l.saltCents) ? money(ls.reduce((t, l) => t + l.saltCents, 0)) +
            ' <span class="muted">×' + ls.filter(l => count(l.saltCents) > 0).length + '</span>' : '—') + '</td>' +
          '<td>' + (ls.some(l => l.laborCents) ? money(ls.reduce((t, l) => t + l.laborCents, 0)) : '—') + '</td>' +
          '<td class="bold">' + money(total) + '</td></tr>';
      }).join('');

    document.getElementById('stormDetailTitle').textContent = stormTitle(s, id);
    document.getElementById('stormDetailBody').innerHTML =
      '<div class="dash-totals" style="margin-bottom:16px">' +
        card('Revenue', money(b.totalCents), 'accent-top') +
        card('Crew hours', b.crewHours) +
        card('Per crew-hour', money(b.revenuePerCrewHourCents), 'pos-top') +
        card('On site', b.onSiteMinutes + ' min') +
      '</div>' +
      (canFix ? '<div class="hint" style="margin-bottom:8px">A depth or a time wrong? Tap the depth to fix that visit.</div>' : '') +
      '<div id="stormFixArea"></div>' +
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Account</th><th>Visits</th><th>Depth</th><th>On site</th>' +
        '<th>Plowing</th><th>Salt</th><th>Labor</th><th>Total</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      (b.skipped && b.skipped.length
        ? '<div style="margin-top:14px"><span class="label">Skipped</span>' +
          b.skipped.map(s2 => '<div class="storm-row-sub">' + esc(accountName(s2.accountId)) +
            ' — ' + esc(s2.reason || 'no reason given') + '</div>').join('') + '</div>'
        : '') +
      // Its visits go out on the two-week snow bills (snowbills.js), not
      // from here; the file is for when QuickBooks isn't connected.
      '<div class="hint" style="margin-top:16px">These visits are billed with each customer’s others, every two weeks: ' +
        '<button class="link-btn" onclick="closeStormDetail(); openSnowBills()">Snow → Bills</button></div>' +
      '<div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">' +
        (ydCan('billing', 'change') ? '<button class="btn" onclick="exportStormCsv(\'' + id + '\')">Download QuickBooks CSV</button>' : '') +
        '<button class="btn" onclick="copyStormSummary(\'' + id + '\')">Copy summary</button>' +
      '</div>';
    document.getElementById('stormDetailModal').classList.add('active');
  };

  window.closeStormDetail = function () {
    document.getElementById('stormDetailModal').classList.remove('active');
  };

  // ------------------------------------------------------------ fixing a visit
  //
  // A storm's bill is frozen when it closes. When a figure on it turns out to
  // be wrong -- a crew member asked (a change request, approved in Waiting for
  // You) or the office spotted it -- the visit is put right here: the stop
  // gets the right figures and that visit's line is worked out again from the
  // customer's pricing as it stands today; the storm's totals follow. An
  // invoice already in QuickBooks is not touched -- the screen says to change
  // it there too.
  const sid = v => String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '');
  const minutesBetween = (a, b) => (a && b ? Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)) : 0);
  // Stop ids are the account id, with "-p2" and so on for later passes.
  const stopIdOf = (accountId, pass) => (pass > 1 ? accountId + '-p' + pass : accountId);

  // `expect` (a crew request being approved): the customer it names and the
  // figures it says the stop has now. The request is the crew's own writing,
  // so it is checked against the stop itself -- a visit fixed by the office
  // since, or a request pointing at a different customer's stop, is refused.
  // saltLbs: the salt used, in pounds (a number), or undefined to leave it as
  // it is. Salt is a figure on the record, never what a visit is charged by.
  // only: true / false to make it a salt-only visit or a plowed one
  // (billed just the salt, or as plowed); left out, it stays as it was.
  // times: { arrivedAt, departedAt } when those are put right too (Jonah, 31
  // Dec 2026); left out, they stay. The plowing and the salt are priced by
  // the depth and the pounds, so new times move only an hourly customer's
  // labour, at the rate the visit was billed at.
  async function fixVisit(id, stopId, inches, saltLbs, by, expect, only, times) {
    if (!ydCan('billing', 'change')) throw new Error('Changing a bill needs Billing access');
    const s = storms[id];
    if (!s) throw new Error('That storm is not closed');
    if (!(typeof inches === 'number' && isFinite(inches) && inches >= 0 && inches <= 60)) throw new Error('That depth is not a number the bill can use');
    if (saltLbs != null && !(typeof saltLbs === 'number' && isFinite(saltLbs) && saltLbs >= 0 && saltLbs <= 20000)) {
      throw new Error('That salt figure is not a number the bill can use');
    }
    if (times) {
      const a = Date.parse(times.arrivedAt), d = Date.parse(times.departedAt);
      if (!(d >= a) || d - a > 12 * 3600e3 || d > Date.now() + 2 * 60000) throw new Error('Those times are not ones a visit can have');
    }
    const needSignal = () => new Error('This needs a signal — try again when there is one');
    // The customer's pricing is loaded first: the step on the server below
    // must work everything out from what it reads, without waiting on more.
    let first;
    try { first = await window.YDDb.getFresh('storms/' + id + '/stops', stopId); } catch (e) { throw needSignal(); }
    if (!first || !first.accountId) throw new Error('That visit is not on the storm');
    await YDSnow.refreshPricing([first.accountId]);
    // So are the crew's shifts: a visit left off the bill has their pauses
    // and breaks taken off (pausedMinutesAt), and the office's devices keep
    // only the recent shifts live -- for a storm from before the clock's
    // cutoff (timeclock.js, "older shifts") they are read first.
    const visitStart = Date.parse(first.arrivedAt || s.startedAt || '');
    if (window.YDClock && YDClock.olderReady && isFinite(visitStart) &&
        (await YDClock.olderReady(visitStart - 864e5)) === 'failed') {
      throw new Error('That storm’s shifts could not be read — try again with a signal');
    }

    // Read and written as ONE step on the server, so two devices fixing the
    // same storm cannot each put back the other's lines (YDDb.transact). It
    // may be run again on fresh data, so it only works things out.
    let result = null;
    const keepSalt = saltLbs === undefined;
    try {
      await window.YDDb.transact([['storms/' + id + '/private', 'billing'], ['storms/' + id + '/stops', stopId]], ([b, stop]) => {
        result = null;
        if (!b || !Array.isArray(b.lines)) throw new Error('No bill recorded for that storm');
        if (!stop || !stop.accountId) throw new Error('That visit is not on the storm');
        if (expect) {
          const bf = expect.before || {};
          const fig = v => (typeof v === 'number' && isFinite(v) ? v : null);
          if (expect.accountId && expect.accountId !== stop.accountId) {
            throw new Error('That request names a different customer than its stop — reject it');
          }
          // A request from before salt was in pounds names bags.
          const saltMoved = 'saltLbs' in bf ? fig(stop.saltLbs) !== fig(bf.saltLbs) : fig(stop.saltBags) !== fig(bf.saltBags);
          const timeMoved = !!bf.arrivedAt && (Date.parse(bf.arrivedAt) !== Date.parse(stop.arrivedAt) || Date.parse(bf.departedAt) !== Date.parse(stop.departedAt));
          if (fig(stop.inchesCleared) !== fig(bf.inchesCleared) || saltMoved || timeMoved) {
            throw new Error('That visit has been changed since they asked — reject it, and they can ask again');
          }
        }
        const accountId = stop.accountId, pass = count(stop.pass) || 1;
        const lines = b.lines.slice();
        const i = lines.findIndex(l => l.accountId === accountId && (count(l.pass) || 1) === pass);
        const old = i === -1 ? null : lines[i];
        // A trip charge isn't a visit with figures: nothing was done there.
        if (isTrip(old) || (stop.skipped && stop.skipReason === 'Already cleared')) {
          throw new Error('That was already cleared when the crew got there — no visit to fix. ' +
            'A trip charge on it comes off with Don’t bill on Snow → Bills (or in QuickBooks once it’s on a sent bill)');
        }
        const onlyNow = only === undefined || only === null ? !!(old ? old.saltOnly : stop.saltOnly) : !!only;
        const at = new Date().toISOString();
        const was = old ? { inches: old.inches, saltBags: old.saltBags == null ? null : old.saltBags,
                            saltLbs: old.saltLbs == null ? null : old.saltLbs, totalCents: count(old.totalCents),
                            arrivedAt: old.arrivedAt || null, departedAt: old.departedAt || null, minutes: count(old.minutes) } : null;
        const timed = !!times && (Date.parse(times.arrivedAt) !== Date.parse(stop.arrivedAt) || Date.parse(times.departedAt) !== Date.parse(stop.departedAt));
        const from = timed ? times.arrivedAt : stop.arrivedAt, to = timed ? times.departedAt : stop.departedAt;
        // The minutes there, the crew's pauses taken off, as closing works them out.
        const spanNow = () => {
          const onSite = minutesBetween(from, to);
          const paused = window.YDClock ? YDClock.pausedMinutesAt(id, from, to, [stop.arrivedBy, stop.departedBy]) : 0;
          return { minutes: Math.max(0, onSite - paused), onSiteMinutes: onSite, pausedMinutes: paused, arrivedAt: from || null, departedAt: to || null };
        };
        const salt = keepSalt ? (stop.saltLbs == null ? null : stop.saltLbs) : saltLbs;
        // Salt went down on this visit (pounds, or bags on an older storm).
        const salted = salt != null ? count(salt) > 0 : count(stop.saltBags) > 0;
        let line;
        if (old && count(old.inches) === inches && !!old.saltOnly === onlyNow) {
          // Only the salt changed. The plowing stays as it was billed --
          // re-pricing would move it to whatever the customer's price is
          // today. Salt charged each time it goes down comes off when the
          // visit turns out unsalted, and goes on (at today's price) when it
          // turns out salted; one already charged keeps its price.
          // A visit already salted keeps whatever it was charged for that
          // (nothing, on a bill closed before salt was charged this way).
          const hadApp = count(old.saltAppCents);
          const wasSalted = old.saltLbs != null ? count(old.saltLbs) > 0 : count(old.saltBags) > 0;
          const app = !salted ? 0 : wasSalted ? hadApp : (YDSnow.saltPerApplication(accountId) || 0);
          line = Object.assign({}, old, { saltLbs: salt, fixedAt: at, fixedBy: by || '', was: was,
            saltAppCents: app, saltCents: count(old.saltCents) - hadApp + app, totalCents: count(old.totalCents) - hadApp + app });
          if (timed) {
            const sp = spanNow(), rate = onlyNow ? 0
              // A bill from before the rate was kept on it: today's.
              : count(old.laborRateCents != null ? old.laborRateCents : (YDSnow.pricing()[accountId] || {}).laborRateCents);
            // In whole hundredths of an hour, as snow.js priceVisit does.
            const hundredths = rate ? Math.round(sp.minutes / 60 * (count(s.crewSize) || 1) * 100) : 0;
            const labor = Math.round(hundredths * rate / 100);
            Object.assign(line, sp, { manHours: hundredths / 100, laborCents: labor, totalCents: line.totalCents - count(old.laborCents) + labor });
          }
        } else {
          // The time on site is the bill's own (pauses already taken off). A
          // visit that was left off the bill gets it worked out the way
          // closing does.
          const extra = {};
          let mins = old && !timed ? count(old.minutes) : null;
          if (mins == null) {
            Object.assign(extra, { accountId: accountId, pass: pass }, spanNow());
            mins = extra.minutes;
          }
          const p = YDSnow.priceVisit(accountId, inches, mins, s.crewSize, salted, { saltOnly: onlyNow });
          if (!p) {
            throw new Error(onlyNow ? 'Add a “Charged each time it’s salted” price for ' + accountName(accountId) + ' first — a salt-only visit bills just that'
              : 'No price for ' + accountName(accountId) + ' — check their pricing on the Snow tab');
          }
          // Worked out at the customer's price today, so the rate printed
          // beside the labour line is today's too.
          const rate = (YDSnow.pricing()[accountId] || {}).laborRateCents;
          line = Object.assign({}, old || {}, extra, {
            inches: inches, saltLbs: salt, laborRateCents: rate != null ? rate : null,
            manHours: p.manHours, plowCents: p.plowCents, saltCents: p.saltCents, saltAppCents: p.saltAppCents || 0,
            laborCents: p.laborCents, totalCents: p.totalCents, saltOnly: onlyNow || null,
            fixedAt: at, fixedBy: by || '', was: was,
          });
        }
        // As when closing: no $0 lines on a bill.
        if (count(line.totalCents) > 0) { if (i === -1) lines.push(line); else lines[i] = line; }
        else if (i !== -1) lines.splice(i, 1);
        // The totals the way closing works them out.
        const totalCents = lines.reduce((t, l) => t + count(l.totalCents), 0);
        const minutes = lines.reduce((t, l) => t + count(l.minutes), 0);
        const crewHours = minutes * count(s.crewSize) / 60;
        // Through JSON, so a field missing on an old line cannot reach the
        // write as undefined (which would refuse the whole thing).
        const patch = JSON.parse(JSON.stringify({
          lines: lines, totalCents: totalCents,
          saltCents: lines.reduce((t, l) => t + count(l.saltCents), 0),
          onSiteMinutes: minutes,
          pausedMinutes: lines.reduce((t, l) => t + count(l.pausedMinutes), 0),
          crewHours: Math.round(crewHours * 100) / 100,
          revenuePerCrewHourCents: crewHours > 0 ? Math.round(totalCents / crewHours) : 0,
          fixes: (Array.isArray(b.fixes) ? b.fixes : []).concat([{ at: at, by: by || '', stopId: stopId, accountId: accountId,
            inches: inches, saltLbs: salt, totalCents: count(line.totalCents), was: was }]),
        }));
        const sent = (b.quickbooks || {})[accountId];
        result = { bill: Object.assign({}, b, patch), name: accountName(accountId), totalCents: count(line.totalCents),
                   wasCents: was ? was.totalCents : 0, inQuickBooks: sent ? (sent.number || sent.id || 'yes') : null,
                   numbered: (b.invoiceNos || {})[accountId] || null,
                   // The two-week bill it went on, if any (snowbills.js).
                   onBill: window.YDSnowBills ? YDSnowBills.billWords(id, stopId) : '' };
        return [patch, Object.assign({ inchesCleared: inches, saltLbs: salt, saltOnly: onlyNow || null, fixedAt: at, fixedBy: by || '' },
          timed ? { arrivedAt: from, departedAt: to, tappedIn: stop.tappedIn || stop.arrivedAt || null, tappedOut: stop.tappedOut || stop.departedAt || null } : {})];
      });
    } catch (e) {
      if (e && e.message && !e.code) throw e;          // our own refusal, said as it is
      console.warn('[billing] visit fix not saved:', (e && e.code) || e);
      if (e && e.code === 'permission-denied') throw new Error('Not saved — not allowed');
      throw needSignal();
    }
    billingCache[id] = result.bill;
    render();
    // The snow bills (snowbills.js) follow the fixed figure.
    document.dispatchEvent(new CustomEvent('yd-billing-changed'));
    delete result.bill;
    return result;
  }

  // What the office is told after a fix: the new charge, and what still needs
  // doing by hand.
  function fixedWords(r) {
    return r.name + ': ' + money(r.wasCents) + ' → ' + money(r.totalCents) +
      (r.onBill ? ' — ' + r.onBill
        : r.inQuickBooks ? ' — invoice ' + r.inQuickBooks + ' is already in QuickBooks: change it there too'
        : r.numbered ? ' — invoice ' + r.numbered + ' was already exported: export it again or change it in QuickBooks' : '');
  }

  window.fixVisitForm = function (id, accountId, pass) {
    const area = document.getElementById('stormFixArea');
    const b = billingCache[id];
    if (!area || !b) return;
    const l = b.lines.find(x => x.accountId === accountId && (count(x.pass) || 1) === pass) || {};
    const a = (window.YDSnow && YDSnow.accounts()[accountId]) || {};
    area.innerHTML = '<div class="add-area">' +
      '<div class="add-label">Fix ' + esc(accountName(accountId)) + (pass > 1 ? ' (pass ' + pass + ')' : '') + '</div>' +
      '<div class="grid g2">' +
        '<div class="field"><span class="label">Inches</span><input id="fvIn" inputmode="decimal" value="' + count(l.inches) + '"></div>' +
        '<div class="field"><span class="label">Salt used (lbs)</span><input id="fvSalt" inputmode="decimal" value="' +
          (l.saltLbs != null ? count(l.saltLbs) : '') + '" placeholder="' + (l.saltBags != null ? count(l.saltBags) + ' bags before' : '') + '"></div>' +
        // A storm closed before December 2026 has no times on its bill.
        (l.arrivedAt && l.departedAt && window.YDStorm && YDStorm.hm
          ? '<div class="field"><span class="label">Got there</span><input type="time" id="fvTin" value="' + YDStorm.hm(l.arrivedAt) + '"></div>' +
            '<div class="field"><span class="label">Left</span><input type="time" id="fvTout" value="' + YDStorm.hm(l.departedAt) + '"></div>' : '') +
      '</div>' +
      '<label class="chk mt"><input type="checkbox" id="fvOnly"' + (l.saltOnly ? ' checked' : '') + '> Salt only — no plowing (billed just the salt)</label>' +
      '<div class="hint">The charge is worked out again from ' + esc(accountName(accountId)) + '’s pricing as it is today. New times on their own move only hourly labor.</div>' +
      '<div class="field-actions"><button class="btn btn-filled btn-sm" onclick="saveVisitFix(\'' + sid(id) + '\', \'' + sid(accountId) + '\', ' + pass + ')">Save</button>' +
        '<button class="btn btn-sm" onclick="document.getElementById(\'stormFixArea\').innerHTML=\'\'">Cancel</button></div>' +
    '</div>';
  };
  window.saveVisitFix = async function (id, accountId, pass) {
    const inches = parseFloat((document.getElementById('fvIn') || {}).value);
    const saltEl = document.getElementById('fvSalt');
    // Left empty: the salt stays as it is.
    const salt = saltEl && saltEl.value.trim() !== '' ? parseFloat(saltEl.value) : undefined;
    const onlyEl = document.getElementById('fvOnly');
    if (isNaN(inches) || (salt !== undefined && isNaN(salt))) { showToast('Put in numbers'); return; }
    const l = ((billingCache[id] || {}).lines || []).find(x => x.accountId === accountId && (count(x.pass) || 1) === pass) || {};
    const tin = document.getElementById('fvTin'), tout = document.getElementById('fvTout');
    const span = tin && tout ? YDStorm.spanFrom(tin.value, tout.value, l.arrivedAt, l.departedAt) : { moved: false };
    if (span.error) { showToast(span.error); return; }
    try {
      const me = (window.YDAuth && window.YDAuth.user) || {};
      const r = await fixVisit(id, stopIdOf(accountId, pass), Math.round(inches * 10) / 10,
                               salt === undefined ? undefined : Math.round(salt), me.uid || '', undefined, onlyEl ? onlyEl.checked : undefined,
                               span.moved ? { arrivedAt: span.in, departedAt: span.out } : undefined);
      await stormDetail(id);
      // Kept on screen, not only in a passing message: an invoice already in
      // QuickBooks has to be changed there by hand.
      const area = document.getElementById('stormFixArea');
      if (area) area.innerHTML = '<div class="hint fix-done">✔ ' + esc(fixedWords(r)) + '</div>';
      showToast(fixedWords(r), r.inQuickBooks || r.numbered || r.onBill ? 9000 : 3000);
    } catch (e) { showToast(e.message || String(e), 6000); }
  };

  // ---------------------------------------------------------------- export

  // One invoice per account per storm, with a line per visit. Rows sharing an
  // invoice number become one invoice on import, which is why the number
  // repeats down the file.
  //
  // QuickBooks' import columns have varied between versions, so this is
  // deliberately plain and readable: check one invoice after the first import
  // rather than trusting a whole night blind.
  // Exporting hands out invoice numbers, which is changing the billing --
  // someone who may only look at it would number invoices nobody records.
  window.exportStormCsv = async function (id) {
    if (!ydCan('billing', 'change')) { showToast('Exporting gives out invoice numbers — ask the owner'); return; }
    const s = storms[id];

    // The storm's billing is read from the SERVER here, never from the copy
    // cached when the app opened. A cached copy is stale the moment another
    // device exports: the laptop, still holding the version from the morning,
    // saw no numbers on a storm the phone had already numbered, handed out a
    // fresh set and wrote them over the first -- and re-importing billed every
    // customer twice. With no signal there is no knowing what has been handed
    // out, so nothing is numbered rather than guessed.
    let b = null, numbers = null;
    // The other way in: invoices for this storm already raised in QuickBooks
    // from Job Hub (Send to QuickBooks). Importing this file as well bills
    // those customers twice -- asked before any number is given out.
    try {
      const peek = await window.YDDb.getFresh('storms/' + id + '/private', 'billing');
      const inQb = Object.keys((peek && peek.quickbooks) || {}).filter(a => peek.quickbooks[a]);
      if (inQb.length && !(await ydConfirm(inQb.length + ' of this storm’s invoices are already in QuickBooks, sent from Job Hub. ' +
          'Importing this file as well would bill those customers twice.',
          { title: 'Already sent to QuickBooks', ok: 'Download anyway', cancel: 'Don’t', danger: true }))) return;
      // On a two-week snow bill already (snowbills.js), or left off there.
      const onBills = peek && Array.isArray(peek.lines) && window.YDSnowBills
        ? peek.lines.filter(l => YDSnowBills.billOf(id, stopIdOf(l.accountId, count(l.pass) || 1))).length : 0;
      if (onBills && !(await ydConfirm(onBills + ' of this storm’s visits are already on a snow bill (Snow → Bills). ' +
          'Importing this file as well would bill them twice.',
          { title: 'Already on a snow bill', ok: 'Download anyway', cancel: 'Don’t', danger: true }))) return;
    } catch (e) { /* no signal: the numbering below says so */ }
    try {
      await oneAtATime(async () => {
        b = await window.YDDb.getFresh('storms/' + id + '/private', 'billing');
        if (b && Array.isArray(b.lines)) numbers = await invoiceNumbersFor(id, b, accountOrder(b));
      });
    } catch (e) {
      console.warn('[billing] could not number invoices from the server:', e && (e.code || e.message));
      showToast('Needs signal — invoice numbers are only given out from the server’s copy. Try again with a connection.');
      return;
    }
    if (!b || !Array.isArray(b.lines)) { showToast('No billing recorded for that storm'); return; }
    billingCache[id] = b;

    // The invoice is dated when the storm STARTED, not when it was closed.
    //
    // Those differ more often than they sound like they should. A storm begun
    // at 11pm and finished at 4am closes on the following date, so the invoice
    // disagreed with what the app itself calls that storm and with what the
    // customer remembers. Worse, a storm closed out days later -- because
    // closing it was forgotten -- was invoiced with the date it was finally
    // tidied up rather than the night the work happened.
    //
    // The start is when the service happened, and that is what a customer is
    // being billed for.
    const service = s.startedAt || s.closedAt;
    const date = usDate(service);
    const due = plusDays(service, DUE_DAYS);

    const d0 = new Date(service);
    // Only for naming the downloaded file; the invoice numbers themselves come
    // from the running sequence.
    const stamp = '' + d0.getFullYear() + two(d0.getMonth() + 1) + two(d0.getDate());

    // Quote for CSV, and flatten line breaks. A site note typed across two
    // lines would otherwise split the row in half and corrupt every invoice
    // after it in the file.
    const q = v => '"' + String(v == null ? '' : v)
      .replace(/[\r\n]+/g, ' ')
      .replace(/"/g, '""') + '"';
    const rows = [[
      'InvoiceNo', 'Customer', 'InvoiceDate', 'DueDate', 'Item',
      'ItemDescription', 'ItemQuantity', 'ItemRate', 'ItemAmount',
    ].join(',')];

    const byAccount = {};
    b.lines.forEach(l => { (byAccount[l.accountId] = byAccount[l.accountId] || []).push(l); });
    const order = accountOrder(b);

    order.forEach(aid => {
      const name = accountName(aid);
      const invoiceNo = numbers[aid];
      byAccount[aid].sort((a, c) => a.pass - c.pass).forEach(l => {
        // The date with its year, taken from the storm rather than its label,
        // and without the accumulation -- the depth cleared follows, and
        // printing both reads like a mistake.
        const day = stormDay(s);
        const at = l.arrivedAt && window.YDSnowBills ? YDSnowBills.timeWords(l.arrivedAt) : '';
        if (isTrip(l)) {
          rows.push([invoiceNo, q(name), date, due, q('Snow Removal'),
                     q('Trip charge ' + day + (at ? ' — our crew arrived ' + at + ' and it was already cleared' : ' — already cleared when our crew arrived')),
                     1, (count(l.totalCents) / 100).toFixed(2), (count(l.totalCents) / 100).toFixed(2)].join(','));
          return;
        }
        if (l.saltOnly) {
          rows.push([invoiceNo, q(name), date, due, q('Salt'),
                     q('Salt-only visit ' + day + (l.pass > 1 ? ' (pass ' + l.pass + ')' : '') + (at ? ' — arrived ' + at : '') +
                       (count(l.inches) > 0 ? ' — ' + count(l.inches) + '" of snow' : '') + saltNote(l)),
                     1, (count(l.totalCents) / 100).toFixed(2), (count(l.totalCents) / 100).toFixed(2)].join(','));
          return;
        }
        const visit = 'Snow removal ' + day + (l.pass > 1 ? ' (pass ' + l.pass + ')' : '') +
                      (l.arrivedAt && window.YDSnowBills ? ' — arrived ' + YDSnowBills.timeWords(l.arrivedAt) : '') +
                      ' — ' + l.inches + '" cleared';
        // Plowing, salt and labour are separate lines because a customer
        // querying a bill asks about one of them, not the total. Salt is put
        // together after the visits (saltGroups), counted.
        rows.push([invoiceNo, q(name), date, due, q('Snow Removal'), q(visit),
                   1, (l.plowCents / 100).toFixed(2), (l.plowCents / 100).toFixed(2)].join(','));
        if (l.laborCents) {
          // Quantity is MAN-hours, not elapsed hours. 21 minutes with 2 crew is
          // 0.7 man-hours at $25, not 0.35 hours at $50. Both arrive at the
          // same total, but only one matches the rate the customer agreed --
          // and the rate is what gets queried when a bill is questioned.
          const crew = (storms[id] && storms[id].crewSize) || 1;
          // The hours the charge was worked out from, so quantity times rate
          // equals the amount on the face of the invoice. Older storms, closed
          // before this was stored, fall back to the same calculation.
          const manHours = l.manHours != null
            ? l.manHours
            : Math.round((l.minutes / 60) * crew * 100) / 100;
          // Take the rate from the account rather than dividing the total by
          // rounded hours -- that produced $25.03 on a $25 rate, which looks
          // like a mistake on a customer's invoice even though the total was
          // right. The amount still carries the exact figure.
          // The rate stored when the storm closed, so an old storm still shows
          // the rate it was billed at after a price rise. Storms closed before
          // that was stored fall back to the account's current rate.
          const rateCents = l.laborRateCents != null ? l.laborRateCents
            : ((window.YDSnow && YDSnow.pricing()[l.accountId]) || {}).laborRateCents;
          const rate = rateCents != null ? (rateCents / 100) : ((l.laborCents / 100) / (manHours || 1));
          rows.push([invoiceNo, q(name), date, due, q('Labor'),
                     q('Labor — ' + l.minutes + ' min on site, ' + crew + ' crew'),
                     manHours, rate.toFixed(2),
                     (l.laborCents / 100).toFixed(2)].join(','));
        }
      });
      saltGroups(byAccount[aid].filter(l => !isTrip(l) && !l.saltOnly)).forEach(g => {
        rows.push([invoiceNo, q(name), date, due, q('Salt'), q(g.words),
                   g.n, (g.cents / 100).toFixed(2), (g.cents * g.n / 100).toFixed(2)].join(','));
      });
    });

    // Two details that decide whether this imports cleanly anywhere else.
    //
    // The byte-order mark tells Excel and QuickBooks the file is UTF-8.
    // Without it they assume the local Windows encoding, and every dash in a
    // description arrives as mojibake. The invoice still imports; the
    // customer's description just reads as rubbish.
    //
    // CRLF is what the CSV convention specifies. Most things cope with bare
    // newlines, not everything does, and it costs nothing to be correct.
    const blob = new Blob(['﻿' + rows.join('\r\n') + '\r\n'],
      { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'snow-billing-' + stamp + '.csv';
    a.click();
    // Not at once: Safari on an iPhone can still be reading the file.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast(Object.keys(byAccount).length + ' invoices · ' + (rows.length - 1) + ' lines downloaded');
  };

  window.copyStormSummary = async function (id) {
    const s = storms[id], b = await billingFor(id);
    if (!b) return;
    const lines = ['YD Exterior Visions — ' + stormTitle(s, id), ''];
    const byAccount = {};
    b.lines.forEach(l => { (byAccount[l.accountId] = byAccount[l.accountId] || []).push(l); });
    Object.keys(byAccount).sort((x, y) => accountName(x).localeCompare(accountName(y))).forEach(aid => {
      const ls = byAccount[aid];
      const n = ls.filter(l => !isTrip(l)).length, trips = ls.length - n;
      lines.push(accountName(aid) + ' — ' + [n ? n + ' visit' + (n > 1 ? 's' : '') : '', trips ? trips + ' trip charge' + (trips > 1 ? 's' : '') : '']
                   .filter(Boolean).join(', ') + ' — ' + money(ls.reduce((t, l) => t + l.totalCents, 0)));
    });
    // Worked out here when it was not stored, rather than shown as a gap.
    const perHour = b.revenuePerCrewHourCents != null ? b.revenuePerCrewHourCents
      : (b.crewHours > 0 ? Math.round(b.totalCents / b.crewHours) : null);
    lines.push('', 'Total: ' + money(b.totalCents));
    if (b.crewHours) {
      lines.push('Crew hours: ' + b.crewHours, 'Per crew-hour: ' + money(perHour));
    }
    const text = lines.join('\n');
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => showToast('Summary copied'));
    else showToast('Copy not supported here');
  };

  // ---------------------------------------------------------------- season

  // Which accounts actually earn. A big invoice is not the same as a good
  // account: a property that bills $815 and eats an hour of two people is
  // worth less per crew-hour than one that bills $95 in fourteen minutes.
  // That comparison is the reason this view exists.
  function seasonByAccount(season) {
    const acc = {};
    Object.keys(storms).forEach(id => {
      const b = billingCache[id];
      if (!b) return;
      // One winter at a time. Totalling every storm ever recorded together
      // would compare this season's accounts against last season's rates and
      // make both meaningless.
      if (season && seasonOf(storms[id]) !== season) return;
      const crew = storms[id].crewSize || 1;
      b.lines.forEach(l => {
        const a = acc[l.accountId] = acc[l.accountId] || {
          visits: 0, minutes: 0, crewMinutes: 0, plow: 0, salt: 0, labor: 0, total: 0,
          bags: 0, lbs: 0, storms: {},
        };
        if (isTrip(l)) {
          a.trips = (a.trips || 0) + 1;
          a.total += count(l.totalCents);
          a.storms[id] = true;
          return;
        }
        a.visits++;
        a.minutes += l.minutes;
        a.crewMinutes += l.minutes * crew;
        a.plow += l.plowCents; a.salt += l.saltCents;
        if (count(l.saltCents) > 0) a.saltApps = (a.saltApps || 0) + 1;
        a.labor += l.laborCents; a.total += l.totalCents;
        a.bags += count(l.saltBags);
        a.lbs += count(l.saltLbs);
        a.storms[id] = true;
      });
      (b.skipped || []).filter(s => !clearedSkip(s)).forEach(s => {
        const a = acc[s.accountId] = acc[s.accountId] || {
          visits: 0, minutes: 0, crewMinutes: 0, plow: 0, salt: 0, labor: 0, total: 0,
          bags: 0, lbs: 0, storms: {}, skips: 0,
        };
        a.skips = (a.skips || 0) + 1;
      });
    });
    return acc;
  }

  // Which season is on screen. Defaults to the most recent one with storms in
  // it, so opening the app mid-winter shows this winter.
  let shownSeason = null;

  function seasonsWithStorms() {
    const set = {};
    Object.keys(storms).forEach(id => { if (billingCache[id]) set[seasonOf(storms[id])] = true; });
    return Object.keys(set).sort().reverse();
  }

  // render() draws the season's cards as well, then the table.
  window.showSeason = function (s) { shownSeason = s; render(); };

  window.renderSeason = function () {
    const wrap = document.getElementById('seasonWrap');
    if (!wrap) return;

    const seasons = seasonsWithStorms();
    const section = wrap.closest('.section');
    if (!seasons.length) { if (section) section.hidden = true; wrap.innerHTML = ''; return; }
    if (section) section.hidden = false;
    if (!shownSeason || seasons.indexOf(shownSeason) === -1) shownSeason = seasons[0];
    const badge = document.getElementById('seasonBadge');
    if (badge) badge.textContent = shownSeason;

    const picker = seasons.length > 1
      ? '<div class="filter-bar season-pick">' + seasons.map(s =>
          '<button class="btn btn-sm' + (s === shownSeason ? ' btn-filled' : '') +
          '" onclick="showSeason(\'' + s + '\')">' + s + '</button>').join('') + '</div>'
      : '<div class="season-one">' + esc(shownSeason) + ' season</div>';

    const nextNo = invoiceSettings && invoiceSettings.nextInvoiceNo;
    const invoiceBar = '<div class="invoice-bar">' +
      '<span>' + (nextNo != null
        ? 'Next invoice number: <strong>' + nextNo + '</strong>'
        : 'Invoice numbers are not following QuickBooks yet') + '</span>' +
      (ydCan('billing', 'change') ? '<button class="btn btn-sm" onclick="setInvoiceStart()">' +
        (nextNo != null ? 'Change' : 'Set it') + '</button>' : '') +
    '</div>';

    const acc = seasonByAccount(shownSeason);
    const ids = Object.keys(acc);
    if (!ids.length) { wrap.innerHTML = picker + invoiceBar +
      '<p class="empty-msg">Nothing billed in this season yet.</p>'; return; }

    // Ordered by what each returns per crew-hour, worst last -- the question
    // being answered is "which of these is worth keeping".
    const perHour = id => acc[id].crewMinutes ? acc[id].total / (acc[id].crewMinutes / 60) : 0;
    ids.sort((x, y) => perHour(y) - perHour(x));

    const best = perHour(ids[0]);
    const rows = ids.map(id => {
      const a = acc[id];
      const ph = perHour(id);
      const weak = ph > 0 && ph < best * 0.5;      // less than half the best earner
      return '<tr' + (weak ? ' class="weak-earner"' : '') + '>' +
        '<td class="bold">' + esc(accountName(id)) + '</td>' +
        '<td>' + a.visits + (a.skips ? ' <span class="muted">(' + a.skips + ' skipped)</span>' : '') +
          (a.trips ? ' <span class="muted">+ ' + a.trips + ' trip charge' + (a.trips === 1 ? '' : 's') + '</span>' : '') + '</td>' +
        '<td>' + Object.keys(a.storms).length + '</td>' +
        '<td>' + Math.round(a.minutes) + ' min</td>' +
        '<td>' + (a.crewMinutes / 60).toFixed(1) + '</td>' +
        '<td>' + money(a.plow) + '</td>' +
        '<td>' + (a.salt || a.lbs ? (a.salt ? money(a.salt) + (a.saltApps ? ' <span class="muted">×' + a.saltApps + '</span>' : '') : '') + (a.lbs ? ' <span class="muted">' + a.lbs.toLocaleString('en-US') + ' lb</span>' : '') +
          (a.bags ? ' <span class="muted">' + a.bags + ' bags</span>' : '') : '—') + '</td>' +
        '<td>' + (a.labor ? money(a.labor) : '—') + '</td>' +
        '<td class="bold">' + money(a.total) + '</td>' +
        '<td class="bold" style="color:' + (weak ? 'var(--neg)' : 'var(--pos)') + '">' +
          (ph ? money(Math.round(ph)) : '—') + '</td>' +
      '</tr>';
    }).join('');

    // The pounds (and old bags) of salt are added up too, as each row shows
    // them: a season with salt put down but none billed separately read
    // "—" in the total row (office test, 16 Oct 2026).
    const totals = ids.reduce((t, id) => {
      const a = acc[id];
      t.visits += a.visits; t.crewMin += a.crewMinutes; t.total += a.total; t.salt += a.salt;
      t.lbs += a.lbs || 0; t.bags += a.bags || 0;
      return t;
    }, { visits: 0, crewMin: 0, total: 0, salt: 0, lbs: 0, bags: 0 });

    wrap.innerHTML = picker + invoiceBar +
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Account</th><th>Visits</th><th>Storms</th><th>On site</th><th>Crew hrs</th>' +
        '<th>Plowing</th><th>Salt</th><th>Labor</th><th>Billed</th><th>Per crew-hr</th>' +
      '</tr></thead><tbody>' + rows + '</tbody>' +
      '<tfoot><tr style="font-weight:700">' +
        '<td>All accounts</td><td>' + totals.visits + '</td><td></td><td></td>' +
        '<td>' + (totals.crewMin / 60).toFixed(1) + '</td><td></td>' +
        '<td>' + (totals.salt || totals.lbs || totals.bags
          ? (totals.salt ? money(totals.salt) : '') + (totals.lbs ? ' <span class="muted">' + totals.lbs.toLocaleString('en-US') + ' lb</span>' : '') +
            (totals.bags ? ' <span class="muted">' + totals.bags + ' bags</span>' : '')
          : '—') + '</td><td></td>' +
        '<td>' + money(totals.total) + '</td>' +
        '<td>' + (totals.crewMin ? money(Math.round(totals.total / (totals.crewMin / 60))) : '—') + '</td>' +
      '</tr></tfoot></table></div>' +
      '<div class="hint">Sorted by what each returns per crew-hour. Anything earning less than half ' +
      'the best is flagged — worth a look at the rate, not necessarily worth dropping.</div>';
  };

  // Every visit on every closed storm's bill, flat, for the Snow numbers
  // (snowstats.js): what each took and what it was billed. Read only.
  async function visits() {
    const ids = Object.keys(storms);
    await Promise.all(ids.map(billingFor));
    const out = [];
    ids.forEach(id => {
      const b = billingCache[id], s = storms[id];
      if (!b || !s || !Array.isArray(b.lines)) return;
      const d = stormStart(s);
      const date = d.getTime() ? d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') : '';
      // A trip charge or a salt-only visit says nothing about how long a
      // depth takes to clear or what it bills: left out of the numbers.
      b.lines.filter(l => l && !isTrip(l) && !l.saltOnly).forEach(l => out.push({
        stormId: id, date: date, season: seasonOf(s), crew: s.crewSize || null, accountId: l.accountId, pass: l.pass || 1,
        minutes: count(l.minutes), inches: l.inches == null ? null : count(l.inches),
        saltLbs: l.saltLbs == null ? null : count(l.saltLbs), cents: count(l.totalCents),
      }));
    });
    return out;
  }

  window.YDBilling = { storms: () => storms, render, seasonByAccount, fixVisit, fixedWords, saltGroups, visits,
                       billingOf: billingFor, stopIdOf: stopIdOf };

  // Dropped on sign-out (the page does not reload), so the next person on the
  // same device neither inherits these figures nor misses a fresh watch.
  let authKey = null;
  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    const key = a.mode === 'cloud' && a.user && ydCan('billing', 'see') ? (a.key || a.user.uid) : null;
    if (key !== authKey) {
      if (unsub) { try { unsub(); } catch (err) {} unsub = null; }
      // The bills and the invoice numbering too, not only the list: the next
      // person on the device (or this one, with Billing taken away) must not
      // be shown the last one's figures from memory.
      storms = {}; billingCache = {}; invoiceSettings = null; shownSeason = null;
      Object.keys(fetching).forEach(k => { delete fetching[k]; });
      authKey = key;
    }
    // No longer allowed: the bills on screen go too.
    if (key) start(); else render();
  });
})();

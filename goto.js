// Where a card's thing gets done in Job Hub, and a button that goes there.
//
// Jonah, 30 Nov 2026: "for cards like 'hook up facebook again' and stuff like
// that i want to click them and then have a button that takes me where in the
// job hub i need to do the thing."
//
// A card says where with `goTo`, one of the places below: "media:hookup",
// "money:owed", "snow:route", "job:<jobId>:papers", "customer:<id>",
// "equipment:<machineId>", "board:<boardId>". Job Hub's own cards and
// Claude's chats write it, and the card's editor has a box for it ("Button on
// this card"), with "No buttons" (goTo 'none') for when nothing should show.
//
// A card with no goTo still gets one when it is one of Job Hub's own about a
// part of a job (Order materials → the job's Materials), or when its title
// says one of the few things done in only one place (TITLE_RULES: hooking
// Facebook or Instagram up again, reconnecting QuickBooks...). Read only from
// the title, which says what to do; the notes say a lot of other things.
//
// Then what the card is linked to, each its own plainer button in the card's
// window (Home shows only the main one): its job (Job tab, or the crew's page
// of it on a crew phone), the customer or lead it is about, the machine of an
// upkeep card.
//
// A place someone may not use (a tab they don't have, a job not on this
// device) gives no button, rather than one that does nothing.
(function () {
  'use strict';

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const call = (name, ...a) => { const f = window[name]; if (typeof f === 'function') { f(...a); return true; } return false; };
  const owner = () => !!(window.YDAuth && window.YDAuth.isOwner);
  const signedIn = () => !!(window.YDAuth && window.YDAuth.user);
  const can = (area, level) => typeof window.ydCan === 'function' && window.ydCan(area, level);
  // A tab is offered to whoever may use it (app.js hides the rest): its button
  // there, not hidden. On a phone a tab behind More is still not `hidden`.
  const tabShown = tab => {
    const id = typeof tabButtonId === 'function' ? tabButtonId(tab) : '';
    const b = id && document.getElementById(id);
    return !!b && !b.hidden;
  };
  const tab = name => { if (typeof switchTab === 'function') switchTab(name); };
  const part = (screen, id) => { if (window.YDParts) window.YDParts.show(screen, id); };
  // Something drawn a moment after its tab opens: brought into view once it is
  // there, for up to two seconds.
  function bringUp(find, tries) {
    const n = find();
    if (n) { n.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
    if ((tries || 0) < 14) setTimeout(() => bringUp(find, (tries || 0) + 1), 150);
  }

  // ---------------------------------------------------------------- places
  //
  // id: [where it is, in the app's own words; who may use it; how to get there].
  const media = view => () => { call('openPosts'); call('spView', view); };
  const money = view => () => { if (window.YDMoney) window.YDMoney.show(view); else tab('money'); };
  const parted = (screen, id, tabName) => () => { tab(tabName || screen); part(screen, id); };
  const PLACES = {
    'home':            ['Home', () => tabShown('home'), () => tab('home')],
    'media':           ['Media', () => tabShown('media'), () => call('openPosts')],
    'media:hookup':    ['Media → Hook up', () => tabShown('media'), media('hookup')],
    'media:schedule':  ['Media → The schedule', () => tabShown('media'), media('schedule')],
    'media:coming':    ['Media → Coming up', () => tabShown('media'), media('coming')],
    'media:up':        ['Media → Went up', () => tabShown('media'), media('up')],
    'media:website':   ['Media → Website', () => tabShown('media'), () => call('openSiteReport')],
    'media:nextdoor':  ['Media → Ready for Nextdoor', () => tabShown('media'), () => call('openNextdoor')],
    'media:asks':      ['Media → Neighbors asking for work', () => tabShown('media'), () => call('openAsks')],
    'media:reviews':   ['Media → Google reviews', () => tabShown('media'), () => call('openReviews')],
    'money':           ['Money', () => tabShown('money'), () => tab('money')],
    'money:owed':      ['Money → Owed to you', () => tabShown('money') && can('billing', 'see'), money('owed')],
    'money:pay':       ['Money → To pay', () => tabShown('money') && (owner() || can('billing', 'see')), money('pay')],
    'money:subs':      ['Money → Subs', () => tabShown('money') && owner(), money('subs')],
    'money:payroll':   ['Money → Payroll', () => tabShown('money') && can('hours', 'see'), money('payroll')],
    'money:tax':       ['Money → Tax dates', () => tabShown('money') && owner(), money('tax')],
    'money:audit':     ['Money → Books check', () => tabShown('money') && owner(), money('audit')],
    'receipts':        ['Receipts', () => tabShown('receipts'), () => tab('receipts')],
    'receipts:odometer': ['Receipts → Odometer needed', () => tabShown('receipts'),
                          () => { tab('receipts'); bringUp(() => document.querySelector('#panel-receipts .rc-odo')); }],
    'receipts:notinqb': ['Receipts → Not in QuickBooks yet', () => tabShown('receipts'),
                          () => { tab('receipts'); bringUp(() => document.getElementById('rcNotInQb')); }],
    'receipts:season': ['Receipts → Season cleanup', () => tabShown('receipts') && !!(window.YDAuth && window.YDAuth.isOwner),
                          () => { tab('receipts'); bringUp(() => document.querySelector('#panel-receipts .rc-season')); }],
    'snow':            ['Snow', () => tabShown('snow'), () => tab('snow')],
    'snow:route':      ['Snow → Route', () => tabShown('snow'), parted('snow', 'route')],
    'snow:quote':      ['Snow → To view', () => tabShown('snow'), parted('snow', 'quote')],
    'snow:storms':     ['Snow → Storms', () => tabShown('snow'), parted('snow', 'storms')],
    'snow:bills':      ['Snow → Bills', () => tabShown('snow') && can('billing', 'see'), parted('snow', 'bills')],
    'snow:season':     ['Snow → Season', () => tabShown('snow'), parted('snow', 'season')],
    'snow:past':       ['Snow → Past seasons', () => tabShown('snow'), parted('snow', 'past')],
    'supplies':        ['Supplies', () => tabShown('supplies'), () => tab('supplies')],
    'supplies:orders': ['Supplies → Orders', () => tabShown('supplies'), parted('supplies', 'orders')],
    'supplies:list':   ['Supplies → Supplies', () => tabShown('supplies'), parted('supplies', 'list')],
    'supplies:bought': ['Supplies → Bought', () => tabShown('supplies'), parted('supplies', 'bought')],
    'supplies:checks': ['Supplies → Prices to check', () => tabShown('supplies'),
                        () => { tab('supplies'); if (window.YDSupplies && window.YDSupplies.showChecks) window.YDSupplies.showChecks(); }],
    'alljobs':         ['All Jobs', () => tabShown('dashboard'), () => tab('dashboard')],
    'alljobs:jobs':    ['All Jobs → Jobs', () => tabShown('dashboard'), parted('dashboard', 'jobs')],
    'alljobs:eva':     ['All Jobs → Estimate vs actual', () => tabShown('dashboard'), parted('dashboard', 'eva')],
    'alljobs:time':    ['All Jobs → How long', () => tabShown('dashboard'), parted('dashboard', 'time')],
    'alljobs:issues':  ['All Jobs → Issues', () => tabShown('dashboard'), parted('dashboard', 'issues')],
    'clock':           ['Clock', () => tabShown('clock'), () => tab('clock')],
    'clock:approvals': ['Clock → Shifts to approve', () => tabShown('clock') && can('hours', 'change'),
                        () => { tab('clock'); part('clock', 'clock'); bringUp(() => { const w = document.getElementById('approveWrap'); return w && w.closest('.section:not([hidden])'); }); }],
    'clock:crew':      ['Clock → Crew', () => tabShown('clock') && owner(), parted('clock', 'crew')],
    'clock:log':       ['Clock → Work log', () => tabShown('clock') && owner(), parted('clock', 'log')],
    'calendar':        ['Calendar', () => tabShown('calendar'), () => tab('calendar')],
    'boards':          ['Boards', () => tabShown('boards'), () => tab('boards')],
    'bids':            ['Bids', () => tabShown('boards') && can('jobs', 'see'),
                        () => { tab('boards'); if (window.YDBoards && window.YDBoards.openBids) window.YDBoards.openBids(); }],
    'customers':       ['Customers', () => tabShown('contacts'), () => tab('contacts')],
    'equipment':       ['Equipment', () => tabShown('equipment'), () => tab('equipment')],
    'changeorders':    ['Change orders', () => tabShown('boards'), () => call('openChangeOrders')],
    'pins':            ['Pins to place', () => owner(), () => call('openPins')],
    'notes':           ['Notes from the crew', () => owner(), () => call('openCrewNotes')],
    'quickbooks':      ['QuickBooks connection', () => owner(), () => call('openQuickBooks')],
    'pricing':         ['Pricing rules', () => owner(), () => call('openPricingRules')],
    'services':        ['Services list', () => signedIn() && can('jobs', 'see'), () => call('openServices')],
    'notifications':   ['Notification settings', () => signedIn(), () => call('openNotifications')],
    'settings':        ['All settings', () => signedIn(), () => call('openSettings')],
  };
  const isPlace = s => Object.prototype.hasOwnProperty.call(PLACES, s);
  // Each place's button wears its tab's icon.
  const ICONS = { home: '🏡', media: '📣', money: '💵', receipts: '🧾', snow: '❄️', supplies: '🛒', alljobs: '📊',
    clock: '🕒', calendar: '📅', boards: '📌', bids: '📝', customers: '📇', equipment: '🚜', changeorders: '🧾',
    pins: '📍', notes: '📝', quickbooks: '⚙️', pricing: '⚙️', services: '🧰', notifications: '🔔', settings: '⚙️' };
  // In the order the editor's box lists them, grouped as the tabs are.
  const GROUPS = [
    ['Media', ['media', 'media:hookup', 'media:schedule', 'media:coming', 'media:up', 'media:website', 'media:nextdoor', 'media:asks', 'media:reviews']],
    ['Money', ['money', 'money:owed', 'money:pay', 'money:subs', 'money:payroll', 'money:tax', 'money:audit']],
    ['Receipts', ['receipts', 'receipts:odometer', 'receipts:notinqb', 'receipts:season']],
    ['Snow', ['snow', 'snow:route', 'snow:quote', 'snow:storms', 'snow:bills', 'snow:season', 'snow:past']],
    ['Supplies', ['supplies', 'supplies:orders', 'supplies:list', 'supplies:bought', 'supplies:checks']],
    ['All Jobs', ['alljobs', 'alljobs:jobs', 'alljobs:eva', 'alljobs:time', 'alljobs:issues']],
    ['Clock', ['clock', 'clock:approvals', 'clock:crew', 'clock:log']],
    ['Other screens', ['home', 'calendar', 'bids', 'boards', 'customers', 'equipment', 'changeorders', 'pins', 'notes']],
    ['Settings', ['quickbooks', 'pricing', 'services', 'notifications', 'settings']],
  ];

  // ------------------------------------------------------- linked records
  //
  // A job (and which part of it), a customer or lead, a machine.
  const JOB_VIEWS = { details: 'Details', estimate: 'Estimate', materials: 'Materials', costs: 'Costs & payments',
                      papers: 'Photos & papers', log: 'Log' };
  const sid = s => String(s || '').replace(/[^A-Za-z0-9_-]/g, '');
  const seesJobs = () => can('jobs', 'see');
  const jobOf = id => { try { return JSON.parse((typeof readJobBlob === 'function' && readJobBlob(id)) || 'null'); } catch (e) { return null; } };
  // On this device and not in Recently deleted (loadJob won't open one of those).
  const jobHere = id => { const d = jobOf(id); return !!d && !d.deletedAt; };
  function jobName(id, k) {
    if (k && k.jobId === id && k.jobName) return String(k.jobName);
    const d = jobOf(id);
    return d ? String(d.customerName || '').trim() : '';
  }
  async function openJob(id, view) {
    // The office's Job tab, at the part asked for.
    if (seesJobs() && jobHere(id)) {
      if (typeof currentJobId !== 'undefined' && currentJobId === id) tab('job');
      else {
        if (window.ydLeaveUnsavedJob && !(await window.ydLeaveUnsavedJob())) return;
        if (typeof loadJob === 'function') loadJob(id);
      }
      if (view && window.YDJobView) window.YDJobView.show(view);
      return;
    }
    // A crew phone: the crew's page of it.
    if (window.YDCrewJobs && window.YDCrewJobs.canOpen(id)) call('ydOpenShiftJob', id);
  }
  const customers = () => (window.YDCustomers && window.YDCustomers.all && window.YDCustomers.all()) || {};
  const custId = id => (window.YDCustomers && window.YDCustomers.mainOf ? window.YDCustomers.mainOf(id) : id) || id;
  const machines = () => (window.YDEquipment && window.YDEquipment.all && window.YDEquipment.all()) || {};

  // A record place: [icon, words, may, open], or null.
  function record(kind, id, more, k) {
    if (!id) return null;
    if (kind === 'job') {
      const view = JOB_VIEWS[more] ? more : '';
      const name = jobName(id, k);
      const ok = (seesJobs() && jobHere(id)) || !!(window.YDCrewJobs && window.YDCrewJobs.canOpen(id));
      return ['📋', (name ? name + '’s job' : 'The job') + (view ? ' → ' + JOB_VIEWS[view] : ''), ok, () => openJob(id, view)];
    }
    if (kind === 'customer') {
      const all = customers(), c = all[custId(id)];
      const name = String((c && c.name) || (k && k.jobName) || '').trim();
      // While the list is still on its way, offered anyway: it opens
      // Customers, and their page once it has come.
      const waiting = !Object.keys(all).length;
      return ['👤', name ? name + '’s page' : 'Their page', tabShown('contacts') && (!!c || waiting),
        () => { tab('contacts'); call('openCustomer', custId(id)); }];
    }
    if (kind === 'equipment') {
      const g = machines()[id];
      return ['🚜', String((g && g.name) || 'The machine'), tabShown('equipment') && !!g,
        () => { tab('equipment'); call('openEquipment', id); }];
    }
    if (kind === 'board') {
      // Bids and Jobs are views of the jobs, never stored boards.
      if (id === 'bids' || id === 'jobs') {
        return ['📌', 'Boards → ' + (id === 'bids' ? 'Bids' : 'Jobs'), tabShown('boards') && seesJobs(),
          () => { tab('boards'); if (id === 'bids' && window.YDBoards && window.YDBoards.openBids) window.YDBoards.openBids(); else call('showBoard', id); }];
      }
      const b = window.YDBoards && window.YDBoards.boards ? window.YDBoards.boards()[id] : null;
      return ['📌', 'Boards → ' + String((b && b.name) || 'the board'), tabShown('boards') && !!b,
        () => { tab('boards'); call('showBoard', id); }];
    }
    return null;
  }

  // A goTo as one place: {to, icon, words, may, open}, or null when it names
  // nothing Job Hub knows.
  function place(to, k) {
    const s = String(to || '').trim();
    if (!s || s === 'none') return null;
    if (isPlace(s)) {
      const fixed = PLACES[s];
      return { to: s, icon: ICONS[s.split(':')[0]] || '➡️', words: fixed[0], may: !!fixed[1](), open: fixed[2] };
    }
    const bits = s.split(':');
    const r = record(bits[0], sid(bits[1]), bits[2], k);
    return r ? { to: s, icon: r[0], words: r[1], may: !!r[2], open: r[3] } : null;
  }

  // ----------------------------------------------------------- from words
  //
  // Only the title, and only things done in one place in Job Hub. A rule
  // that doesn't fit a card is turned off on it with the editor's box.
  // No "meta" (it is also a person's name) and no "sign in to QuickBooks"
  // (his daily work there): those read as something else.
  const SOCIAL = '(facebook|instagram|google (business )?profile|nextdoor|pinterest)';
  const HOOK = '(hook(ed|ing)?[\\s-]*(it |them )?up|re-?connect(ed|ing)?|re-?link(ed|ing)?|re-?authori[sz]e)';
  const QB_HOOK = '(re-?connect(ed|ing)?|hook(ed|ing)?[\\s-]*(it )?up)';
  const notQb = t => !/\bquick ?books\b|\bqbo?\b/i.test(t);
  const TITLE_RULES = [
    [new RegExp('\\b' + HOOK + '\\b.*\\b' + SOCIAL + '\\b|\\b' + SOCIAL + '\\b.*\\b' + HOOK + '\\b|\\bconnect (the )?(business )?' + SOCIAL + '\\b', 'i'), 'media:hookup'],
    [new RegExp('\\b' + QB_HOOK + '\\b.*\\bquick ?books\\b|\\bquick ?books\\b.*\\b(' + QB_HOOK + '|disconnected|signed out)\\b|\\bhook quick ?books (back )?up\\b', 'i'), 'quickbooks'],
    [/\bodometer\b.*\breceipts?\b|\breceipts?\b.*\bodometer\b/i, 'receipts:odometer'],
    [/\bapprove\b.*\b(shifts?|hours|time)\b/i, 'clock:approvals'],
    [/\bpay sheet\b/i, 'money:payroll'],
    [/\bsnow (property |site )?maps?\b|\b(property|site) maps?\b.*\bsnow\b/i, 'snow:route'],
    [/\bprices? to check\b/i, 'supplies:checks'],
    [/\bchange orders?\b.*\b(price|sign)|\b(price|sign)\b.*\bchange orders?\b/i, 'changeorders'],
    // A receipt, unless it's one in QuickBooks.
    [t => /\breceipts?\b/i.test(t) && notQb(t), 'receipts'],
  ];
  const fromTitle = title => {
    const t = String(title || '');
    const hit = TITLE_RULES.find(r => (typeof r[0] === 'function' ? r[0](t) : r[0].test(t)));
    return hit ? hit[1] : '';
  };

  // Job Hub's own cards about one part of a job: that part. [place, main]
  function markedJob(k) {
    if (!k.jobId) return null;
    const id = sid(k.jobId);
    // orderahead.js "Order materials": the job's Materials, where its order list is.
    if (/^oa/.test(String(k.id || ''))) return ['job:' + id + ':materials', true];
    // digging.js and markout.js: their rows are on the job's Details.
    if (k.digTicket || k.markOut) return ['job:' + id + ':details', false];
    return null;
  }
  // What a card is linked to, as places.
  function linksOf(k, boardId) {
    const out = [];
    const m = markedJob(k);
    if (m && !m[1]) out.push(m[0]);
    if (k.jobId) out.push('job:' + sid(k.jobId));
    const who = k.leadId || k.customerId;
    if (who) out.push('customer:' + sid(who));
    // A machine's upkeep card (equipment.js: eq-<machine>, eqi-<machine>-<issue>).
    const g = k.equipmentId || (boardId === 'maintenance' && (String(k.id || '').match(/^eqi?-(eq[a-z0-9]+)/) || [])[1]);
    if (g) out.push('equipment:' + sid(g));
    return out;
  }
  // The place a card is about when it doesn't say: its job's part, or its title's.
  function autoPlace(k) {
    if (!k || k.pinFor) return '';
    const m = markedJob(k);
    return m && m[1] ? m[0] : fromTitle(k.title);
  }

  // Every place a card leads, the one it is about first ("main": its goTo, or
  // worked out), then what it's linked to. goTo 'none': no buttons at all. A
  // pin card has its own buttons (boards.js pinButtonsHtml).
  function forCard(k, boardId) {
    if (!k) return [];
    const said = String(k.goTo || '').trim();
    if (said === 'none') return [];
    const out = [], seen = new Set();
    const add = (to, main) => {
      const p = place(to, k);
      if (!p || !p.may) return;
      // job:<id>:papers and job:<id> are the same job: one button.
      const key = to.split(':').slice(0, 2).join(':');
      if (seen.has(key)) return;
      seen.add(key);
      out.push(Object.assign(p, { main: !!main }));
    };
    const main = said || autoPlace(k);
    if (main) add(main, true);
    linksOf(k, boardId).forEach(to => add(to, false));
    return out;
  }

  // ----------------------------------------------------------------- go
  //
  // Out of whatever window the button was in (a card's, a customer's), then there.
  function closeWindows() {
    if (typeof window.closeBoardModal === 'function' && document.querySelector('#boardModal.active')) window.closeBoardModal();
    if (typeof window.closeCustomer === 'function' && document.querySelector('#custModal.active')) window.closeCustomer();
  }
  window.ydGoTo = function (to, boardId, cardId) {
    const k = boardId && cardId && window.YDBoards && window.YDBoards.card ? window.YDBoards.card(boardId, cardId) : null;
    const p = place(to, k);
    if (!p || !p.may) { if (typeof showToast === 'function') showToast('That isn’t a place you can open here'); return; }
    closeWindows();
    // After the window has gone, so the next one isn't closed with it.
    setTimeout(() => {
      try { Promise.resolve(p.open()).catch(e => console.warn('[goto] ' + to + ':', e)); } catch (e) { console.warn('[goto] ' + to + ':', e); }
    }, 0);
  };

  const buttonWords = p => p.icon + ' Open ' + esc(p.words);
  const onTap = (boardId, k) => 'onclick="ydGoTo(this.dataset.go, \'' + sid(boardId) + '\', \'' + sid(k.id) + '\')"';
  // The buttons, for a card's window: main = the one it's about, filled.
  // which: 'main', 'links' or '' (both).
  function buttonsHtml(k, boardId, which) {
    const list = forCard(k, boardId).filter(p => !which || (which === 'main' ? p.main : !p.main));
    if (!list.length) return '';
    return '<div class="bd-mail bd-go">' + list.map(p =>
      '<button type="button" class="btn btn-sm' + (p.main ? ' btn-filled' : '') + '" data-go="' + esc(p.to) + '" ' + onTap(boardId, k) + '>' +
        buttonWords(p) + '</button>').join('') + '</div>';
  }
  // A line under a to-do on Home: only the place it's about. Its job or
  // customer is in its window, a tap away -- under every to-do it was clutter.
  function lineHtml(k, boardId) {
    const p = forCard(k, boardId).find(x => x.main);
    if (!p) return '';
    return '<div class="hm-cl"><button type="button" class="link-btn" data-go="' + esc(p.to) + '" ' + onTap(boardId, k) + '>' +
      buttonWords(p) + '</button></div>';
  }

  // The editor's box: the places as options, grouped. One it isn't listed
  // under (a job's part, a customer) stays as it is, shown by its words.
  function autoWords(k) {
    const p = place(autoPlace(k), k);
    return 'Job Hub picks it — ' + (p && p.may ? 'now: ' + p.words : 'nothing yet');
  }
  function optionsHtml(k) {
    const now = String((k && k.goTo) || '');
    let html = '<option value=""' + (!now ? ' selected' : '') + '>' + esc(autoWords(k || {})) + '</option>' +
      '<option value="none"' + (now === 'none' ? ' selected' : '') + '>No buttons</option>';
    const listed = new Set([].concat(...GROUPS.map(g => g[1])));
    if (now && now !== 'none' && !listed.has(now)) {
      const p = place(now, k);
      html += '<option value="' + esc(now) + '" selected>' + esc(p ? p.words : now) + '</option>';
    }
    GROUPS.forEach(gr => {
      const opts = gr[1].filter(id => PLACES[id][1]() || id === now);
      if (!opts.length) return;
      html += '<optgroup label="' + esc(gr[0]) + '">' + opts.map(id =>
        '<option value="' + esc(id) + '"' + (id === now ? ' selected' : '') + '>' + esc(PLACES[id][0]) + '</option>').join('') + '</optgroup>';
    });
    return html;
  }

  window.YDGoTo = {
    places: () => Object.keys(PLACES),
    place: place,
    forCard: forCard,
    fromTitle: fromTitle,
    autoWords: autoWords,
    buttonsHtml: buttonsHtml,
    lineHtml: lineHtml,
    optionsHtml: optionsHtml,
  };
})();

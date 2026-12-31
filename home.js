// Home: where Job Hub opens.
//
// Jonah (14 Oct 2026): "make home page for the job hub with overviews of
// things ... jobs booked & jobs in progress - jobs that need to be invoiced -
// calendar schedule for the day for me & separate for the guys - list of my
// tasks to get done for the day", "in addition to whatever you think would
// be good".
//
// NOTHING HERE IS STORED, AND NOTHING IS READ FROM THE DATABASE. Every card
// is drawn from what the other screens already hold: the jobs on this device
// (app.js), the calendars and the cards (calendar.js, boards.js), the clock
// (timeclock.js), receipts, machines, notes from the crew, the storm and the
// weather. Asking the database again would be a second copy of the same
// facts that could disagree with the screen next door. Each of those says
// when it changes (a yd-... event), and Home redraws -- only while it is the
// screen showing, and only when what it would draw is different.
//
// The same rules decide what is on it as decide the screens it points to:
// which bids to chase and which jobs are ready to invoice are the Bids and
// Jobs boards' own (YDBoards), what is "mine" and what is the crew's is My
// day's (YDCalendar, remind.js). A tap goes where that thing lives, and a
// tick does what the same tick on the calendar does.
//
// Each person gets their own. The owner, everything. An admin, only what
// Your Crew → Access gives them. The crew: their clock, their day, the
// crew's tasks and their jobs -- never a price.

(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const safe = s => String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '');
  const colour = c => (/^#[0-9a-fA-F]{3,8}$/.test(String(c || '')) ? c : '#6b7a8f');
  const me = () => (window.YDAuth && window.YDAuth.user) || null;
  const signedIn = () => !!(window.YDAuth && window.YDAuth.mode === 'cloud' && me());
  // No Firebase on this device (it could not be reached at start): the jobs
  // saved here are still this person's to see and change.
  const localOnly = () => !!(window.YDAuth && window.YDAuth.mode === 'local');
  const isOwner = () => !!(window.YDAuth && window.YDAuth.isOwner);
  const can = (area, level) => (localOnly() ? area === 'jobs' : ydCan(area, level));
  const seesJobs = () => can('jobs', 'see');
  const showing = () => { const p = el('panel-home'); return !!(p && p.classList.contains('active')); };

  // How many of a list show before "Show all".
  const SHOW = 6;
  // Calendars and boards can take a few seconds to arrive on a cold start;
  // until then a card says it is loading rather than "nothing today".
  const WARM_UP_MS = 8000;

  let drawn = {};           // key -> the calendar occurrence a row stands for
  let lastHtml = '';        // what was last put on the screen
  const expanded = {};      // list key -> "Show all" pressed
  let soonTimer = 0, ticker = 0;
  let authAt = 0;           // when this person's sign-in was heard

  // ------------------------------------------------------------ the words

  function today() { return localYMD(); }
  function addDays(ymd, n) { const d = new Date(ymd + 'T12:00:00'); d.setDate(d.getDate() + n); return localYMD(d); }
  // "Today", "Tomorrow", "Yesterday", else "Thu, Oct 16".
  function dayWords(ymd) {
    const t = today();
    if (ymd === t) return 'Today';
    if (ymd === addDays(t, 1)) return 'Tomorrow';
    if (ymd === addDays(t, -1)) return 'Yesterday';
    return new Date(ymd + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }
  // Calendar days, not 24-hour blocks: at 2 am a bid sent yesterday
  // morning was sent "yesterday", not "today".
  function daysSince(iso) {
    const t = iso ? new Date(iso) : null;
    if (!t || isNaN(t)) return null;
    const midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return Math.max(0, Math.round((midnight(new Date()) - midnight(t)) / 864e5));
  }
  const ago = d => d == null ? '' : d === 0 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago';
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const dur = ms => (window.YDClock && YDClock.fmtDur ? YDClock.fmtDur(ms) : Math.round(ms / 60000) + 'm');
  // Whole dollars on the tiles, where the cents are only noise.
  const dollars = v => '$' + Math.round(parseFloat(v) || 0).toLocaleString('en-US');

  // The name a person goes by, first name only: "Good morning, Jonah".
  function firstName() {
    const rec = window.YDRemind && YDRemind.me();
    const u = me();
    const n = (rec && rec.name) || (u && u.displayName) || '';
    return String(n).trim().split(/\s+/)[0] || '';
  }

  // ------------------------------------------------------- building blocks

  // One card on the grid: the app's own section look, a count in the head,
  // and a link to the screen it comes from.
  function card(id, title, badge, link, body, badgeAccent) {
    return '<section class="section hm-card" id="hm-' + id + '">' +
      '<div class="section-head"><span class="section-title">' + title + '</span>' +
        '<span class="hm-head-r">' +
          (badge ? '<span class="section-badge' + (badgeAccent ? ' accent' : '') + '">' + badge + '</span>' : '') +
          (link ? '<button class="hm-link" onclick="' + link[1] + '">' + link[0] + ' ›</button>' : '') +
        '</span></div>' +
      '<div class="hm-body">' + body + '</div></section>';
  }
  const sub = (words, n) => '<div class="hm-sub">' + words + (n != null ? ' <span class="hm-n">' + n + '</span>' : '') + '</div>';
  const empty = words => '<p class="hm-empty">' + words + '</p>';
  // The first few of a list, and "Show all N" for the rest.
  function capped(key, rows, max) {
    max = max || SHOW;
    if (rows.length <= max) return rows.join('');
    if (expanded[key]) {
      return rows.join('') + '<button class="hm-more" onclick="homeMore(\'' + safe(key) + '\')">Show fewer</button>';
    }
    return rows.slice(0, max).join('') +
      '<button class="hm-more" onclick="homeMore(\'' + safe(key) + '\')">Show all ' + rows.length + '</button>';
  }
  // A row standing for a calendar occurrence keeps it by a short key, the
  // way the calendar does, so a tap hands back exactly that one.
  function keep(x) { const k = 'h' + Object.keys(drawn).length; drawn[k] = x.o; return k; }

  // Under a to-do: hand it to Claude for the night, with a note (boards.js
  // forClaude, functions/cards.py). The owner's, as Claude's credit is.
  function claudeLine(x, k) {
    if (!isOwner() || x.done || !window.YDBoards || !YDBoards.claudeWord) return '';
    const w = YDBoards.claudeWord(x.o);
    if (!w) return '';
    const said = { done: '🤖 Claude did this — check it', needs_info: '🤖 Claude needs something from you',
                   not_mine: '🤖 Not one Claude can do', working: '🤖 Claude is working on it' }[w.state];
    if (w.state === 'tonight') {
      return '<div class="hm-cl on">🌙 Set for Claude tonight <button class="link-btn" onclick="homeClaudeBack(\'' + k + '\')">Take back</button></div>';
    }
    if (said) return '<div class="hm-cl"><button class="link-btn" onclick="homeClaudeOpen(\'' + k + '\')">' + said + '</button></div>';
    return '<div class="hm-cl"><button class="link-btn" onclick="homeForClaude(\'' + k + '\')">🤖 Have Claude do this</button></div>';
  }

  // An appointment already over today: dimmed. Nothing ticks one off, so it
  // would sit there looking like the next thing. A task stays as it is: not
  // ticked is not done, whatever the clock says.
  function isOver(x) {
    const o = x.o || {}, end = o.endTime || o.time || '';
    if (x.task || !/^\d{2}:\d{2}$/.test(end)) return false;
    const n = new Date();
    return end < String(n.getHours()).padStart(2, '0') + ':' + String(n.getMinutes()).padStart(2, '0');
  }

  // Something at a set time, drawn as My day draws it: a task (not an
  // appointment) has its tick box here too.
  function timedRow(x) {
    const k = keep(x);
    const line = [x.sub, x.who].filter(Boolean).join(' · ');
    return '<div class="md-row hm-row' + (x.done ? ' done' : '') + (isOver(x) ? ' hm-over' : '') + '" style="--c:' + colour(x.color) + '">' +
      (x.task && x.canTick ? '<input type="checkbox"' + (x.done ? ' checked' : '') +
        ' onchange="homeTick(\'' + k + '\', this.checked)" aria-label="Done">' : '') +
      '<button class="md-open" onclick="homeOpen(\'' + k + '\')">' +
        '<span class="md-time">' + esc(x.time) + '</span>' +
        '<span class="md-what"><b>' + esc(x.title) + '</b>' + (line ? '<small>' + esc(line) + '</small>' : '') + '</span>' +
      '</button></div>' + goLine(x) + (x.task ? claudeLine(x, k) : '');
  }
  // Something for any time: a tick box when this person may tick it off,
  // its kind's colour down the side. `late`: it was due on an earlier day.
  function todoRow(x, late) {
    const k = keep(x);
    const due = late ? '<span class="hm-late">Due ' + esc(dayWords(x.day).replace(/^Yesterday$/, 'yesterday')) + '</span>' : '';
    const words = esc([x.sub, x.who].filter(Boolean).join(' · '));
    const line = [due, words].filter(Boolean).join(' · ');
    return '<div class="cal-todo hm-todo' + (x.done ? ' done' : '') + '" style="--c:' + colour(x.color) + '">' +
      (x.canTick ? '<input type="checkbox"' + (x.done ? ' checked' : '') + ' onchange="homeTick(\'' + k + '\', this.checked)" ' +
        'aria-label="Done">' : '<span class="cal-todo-dot"></span>') +
      '<button class="cal-todo-t" onclick="homeOpen(\'' + k + '\')">' + esc(x.title) +
        (line ? '<small>' + line + '</small>' : '') + '</button></div>' + goLine(x) + mailLine(x) + pinLine(x) + (x.task ? claudeLine(x, k) : '');
  }
  // Jonah, 30 Nov 2026: a card like "Hook up Facebook again" takes him to
  // where in Job Hub that's done, a tap (goto.js; only the place it's about,
  // never just its job or customer -- those are in its window).
  function goLine(x) {
    return x && x.o && window.YDBoards && YDBoards.goLine ? YDBoards.goLine(x.o) : '';
  }
  // A to-do to place a map pin (functions/pins.py): the map, or Claude, a tap.
  function pinLine(x) {
    const o = x && x.o;
    const html = o && o.auto === 'card' && window.YDBoards && YDBoards.pinButtons ? YDBoards.pinButtons(o.boardId, o.id) : '';
    return html ? '<div class="hm-cl">' + html + '</div>' : '';
  }
  // A to-do about an email (a lead to answer): straight there, a tap.
  function mailLine(x) {
    const m = window.YDBoards && YDBoards.mailOf ? YDBoards.mailOf(x.o) : null;
    return m ? '<div class="hm-cl"><a class="link-btn" href="' + esc(m.url) + '" target="_blank" rel="noopener">' + esc(m.words) + '</a></div>' : '';
  }
  // A plain line that goes somewhere: an icon, the words, something on the right.
  function line(icon, main, small, right, call, cls) {
    return '<button class="hm-line' + (cls ? ' ' + cls : '') + '" onclick="' + call + '">' +
      (icon ? '<span class="hm-line-i">' + icon + '</span>' : '') +
      '<span class="hm-line-m">' + main + (small ? '<small>' + small + '</small>' : '') + '</span>' +
      (right ? '<span class="hm-line-r">' + right + '</span>' : '') + '</button>';
  }

  // ------------------------------------------------------------------ jobs

  function jobs() {
    return (typeof loadAllJobs === 'function' ? loadAllJobs() : []).filter(j => j && j._id);
  }
  const statusOf = j => (typeof normStatus === 'function' ? normStatus(j.jobStatus, j) : j.jobStatus || 'quoting');
  const nameOf = j => String(j.customerName || '').trim() || 'Untitled job';
  const numOf = j => String(j.estimateNumber || '').trim();
  const priceOf = j => parseMoney(j.jobPrice || '');
  const whereOf = j => [j.address, j.city].filter(Boolean).join(', ');
  const servicesOf = j => (j.serviceTypes || []).join(', ');
  const B = () => window.YDBoards || null;
  // The invoice made from the job's estimate. One made in the other
  // QuickBooks company (the test one, before the switch to the real books)
  // is not this job's -- the Job tab ignores it the same way (estimate.js).
  function invoiceOf(j) {
    const inv = j.qbInvoiceRef, q = j.qbEstimate;
    if (!inv || !inv.id) return null;
    return inv.env && q && q.env && inv.env !== q.env ? null : inv;
  }
  // The job's one stage (app.js jobStage), the same answer the Job tab, the
  // boards and All Jobs give.
  const stageOf = j => (typeof jobStage === 'function' ? jobStage(j).id : '');
  // Finished, not invoiced yet: no QuickBooks invoice, not marked Invoiced
  // or Paid by hand.
  function needsInvoice(j) {
    return stageOf(j) === 'finished' && !invoiceOf(j);
  }
  function owed(j) {
    const inv = invoiceOf(j);
    const bal = inv ? parseFloat(inv.balance) : NaN;
    if (!(bal > 0.004)) return 0;
    return stageOf(j) === 'paid' ? 0 : bal;
  }
  // What the Invoices list says of a job's invoice -- the same rule
  // (invoices.js stateOf), so Home never calls "owed" what that list calls
  // "waiting": office testing, 16 Oct 2026, found a job in progress with its
  // deposit paid listed here as money owed while the list said the rest is
  // due when the job is done. Its own record when the list has one (fresher:
  // the hourly look at QuickBooks writes it); else the job's copy of the
  // invoice, which is enough for that first answer. null: no answer here.
  function invState(j) {
    const inv = invoiceOf(j), I = window.YDInvoices;
    if (!inv || !I || typeof I.stateOf !== 'function') return null;
    const rec = ((I.all && I.all()) || {})[inv.id];
    const src = rec ? Object.assign({}, rec, { jobId: rec.jobId || j._id })
      : { id: inv.id, open: true, balance: inv.balance, total: inv.total, jobId: j._id,
          emails: inv.sentAt ? [inv.sentAt] : [], emailStatus: inv.sentAt ? 'EmailSent' : '' };
    try {
      const st = I.stateOf(src);
      const bal = rec ? Number(rec.balance) || 0 : owed(j);
      const deposit = st.deposit && I.depositOf ? I.depositOf(src, st.job) : 0;
      return { st: st, bal: stageOf(j) === 'paid' ? 0 : bal, deposit: deposit };
    } catch (e) { return null; }
  }

  // ---------------------------------------------------------- the sections

  function greetingHtml() {
    const h = new Date().getHours();
    const hello = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    const name = firstName();
    const date = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    // The crew get the weather as one line: on a phone the full box pushed
    // their clock and their day down past the fold.
    const crewish = signedIn() && !seesJobs();
    return '<div class="hm-top">' +
      '<div class="hm-hello"><div class="hm-hi">' + esc(hello + (name ? ', ' + name : '')) + '</div>' +
        '<div class="hm-date">' + esc(date) + '</div></div>' +
      jotHtml() +
      (crewish ? '' : weatherHtml()) +
    '</div>' + (crewish ? weatherLineHtml() : '');
  }

  // The same weather, in one line (the crew's Home).
  function weatherLineHtml() {
    const w = window.YDForecast && YDForecast.today();
    if (!w) return '';
    const bits = [w.hi && w.lo ? 'H ' + w.hi + ' · L ' + w.lo : '', w.pop >= 10 ? '💧 ' + w.pop + '%' : '',
      w.snow ? '❄️ ' + w.snow : w.rain ? w.rain + ' rain' : '', w.wind ? 'wind ' + w.wind : ''].filter(Boolean);
    return '<button class="hm-wx-line" onclick="homeWeather()" title="The week’s weather">' +
      '<span class="hm-wx-i">' + esc(w.icon) + '</span>' +
      '<span class="hm-wx-one"><b>' + esc(w.temp) + '</b> ' + esc(w.words) +
        (bits.length ? ' · ' + esc(bits.join(' · ')) : '') + (w.stale ? ' · from ' + esc(w.age) : '') + '</span>' +
      ((w.alerts || []).length ? '<span class="hm-wx-warn" title="' + esc(w.alerts.join(' · ')) + '">⚠️ ' + esc(w.alerts[0]) + '</span>' : '') +
      fallingHtml(w) +
    '</button>';
  }

  // What is expected to fall, hour by hour, over the next 24 hours: only the
  // hours with something in them, wrapped rather than scrolled sideways, and
  // nothing at all when it should stay dry.
  function fallingHtml(w) {
    const f = w.falling;
    if (!f) return '';
    const sum = f.total ? '<small class="hm-wx-sum">' + esc(f.total.charAt(0).toUpperCase() + f.total.slice(1)) + ' over the next 24 hours</small>' : '';
    return '<span class="hm-wx-fall"><span class="hm-wx-hrs">' + f.cells.map(c =>
      '<span class="hm-wx-hr"><i>' + esc(c.at) + '</i>' + c.says.map(s => '<span>' + esc(s) + '</span>').join('') + '</span>').join('') +
      (f.more ? '<span class="hm-wx-hr hm-wx-more">+' + f.more + ' more hours</span>' : '') + '</span>' + sum + '</span>';
  }

  // Today's weather from the header button's copy (forecast.js); a tap
  // opens the full week.
  function weatherHtml() {
    const w = window.YDForecast && YDForecast.today();
    if (!w) return '';
    const bits = [w.hi && w.lo ? 'H ' + w.hi + ' · L ' + w.lo : '', w.pop >= 10 ? '💧 ' + w.pop + '%' : '',
      w.snow ? '❄️ ' + w.snow : w.rain ? w.rain + ' rain' : '', w.wind ? 'wind ' + w.wind : ''].filter(Boolean);
    return '<button class="hm-wx" onclick="homeWeather()" title="The week’s weather">' +
      '<span class="hm-wx-i">' + esc(w.icon) + '</span>' +
      '<span class="hm-wx-t"><b>' + esc(w.temp) + '</b> ' + esc(w.words) +
        '<small>' + esc(bits.join(' · ')) + (w.stale ? ' · from ' + esc(w.age) : '') + '</small>' +
        (w.alerts.length ? '<small class="hm-wx-alert">⚠️ ' + esc(w.alerts.join(' · ')) + '</small>' : '') +
        fallingHtml(w) +
      '</span></button>';
  }

  // A few one-tap starts, by what this person may do. Shorter words on a
  // phone, so they fit one row and today is not pushed down the screen.
  function actionsHtml() {
    const out = [];
    if (can('jobs', 'change') && signedIn() && typeof addJobCard === 'function') {
      out.push('<button class="btn btn-sm btn-filled" onclick="addJobCard(\'bids\', \'siteVisit\')">＋ <span class="hide-phone">New </span>bid</button>');
    }
    if (signedIn() && window.YDCalendar && YDCalendar.adds && YDCalendar.adds()) {
      out.push('<button class="btn btn-sm" onclick="homeAddEntry()">＋ Calendar<span class="hide-phone"> entry</span></button>');
    }
    // Not when the note box at the top already has "For Jonah" (jotHtml).
    const jotsToJonah = window.YDBoards && YDBoards.jots && YDBoards.jots() && window.YDCrewNotes && YDCrewNotes.send;
    if (signedIn() && !isOwner() && !jotsToJonah && typeof openNoteForJonah === 'function') {
      out.push('<button class="btn btn-sm" onclick="openNoteForJonah()">📝 Note for Jonah</button>');
    }
    if (signedIn() && typeof rcPhoto === 'function') {
      out.push('<button class="btn btn-sm" onclick="rcPhoto()">📷 <span class="hide-phone">Add a </span>receipt</button>');
    }
    if (signedIn() && isOwner()) out.push('<button class="btn btn-sm" onclick="ydLookAs()">👁 See it as…</button>');
    return out.length ? '<div class="hm-actions">' + out.join('') + '</div>' : '';
  }

  // The figures at a glance, each a tap to its card. Only for whoever sees
  // jobs -- these are money.
  function statsHtml(all) {
    if (!seesJobs()) return '';
    const onGo = all.filter(j => ['booked', 'inprogress'].indexOf(statusOf(j)) !== -1);
    const inProg = onGo.filter(j => statusOf(j) === 'inprogress').length;
    const toInv = all.filter(needsInvoice);
    // Every unpaid QuickBooks invoice when the Invoices list is here (storms'
    // and ones made in QuickBooks too); else the jobs' own.
    const invList = can('billing', 'see') && window.YDInvoices
      ? Object.values(YDInvoices.all() || {}).filter(i => i.open && Number(i.balance) > 0) : [];
    const owing = invList.length ? invList.map(i => Number(i.balance)) : all.map(owed).filter(v => v > 0);
    const g = bidGroups(all);
    const bidsOut = g ? g.chase.map(x => x.j).concat(g.waiting) : [];
    const chase = g ? g.chase.length : 0;
    const sum = list => list.reduce((s, j) => s + priceOf(j), 0);
    const tile = (go, color, n, label, small) => '<button class="hm-stat" style="--c:' + color + '" onclick="homeGo(\'' + go + '\')">' +
      '<span class="hm-stat-n">' + n + '</span><span class="hm-stat-l">' + label + '</span>' +
      (small ? '<small>' + small + '</small>' : '') + '</button>';
    return '<div class="hm-stats">' +
      tile('jobs', '#2f8f5b', onGo.length, 'Jobs on the go',
        (onGo.length ? dollars(sum(onGo)) + ' · ' : '') + inProg + ' in progress') +
      tile('invoice', '#c9922f', toInv.length, 'To invoice', toInv.length ? dollars(sum(toInv)) : 'all caught up') +
      (owing.length ? tile(invList.length ? 'invoices' : 'invoice', '#c8492b', dollars(owing.reduce((s, v) => s + v, 0)), 'Owed to you',
        'on ' + plural(owing.length, 'invoice')) : '') +
      tile('bids', '#2f6fd6', bidsOut.length, 'Bids out',
        (bidsOut.length ? dollars(sum(bidsOut)) : 'none waiting') + (chase ? ' · ' + chase + ' to chase' : '')) +
    '</div>';
  }

  // A storm being worked: right at the top, for anybody it is news to --
  // and for the crew, the one thing to do next: the property they are on
  // (Depart) or the next one on the route (Arrive), a tap away on the Snow
  // tab. Not on the storm's clock yet: one tap for that too.
  function stormHtml() {
    const s = window.YDStorm && YDStorm.current();
    if (!window.YDStages.stormOpen(s)) return '';
    const stops = Object.values((YDStorm.stops && YDStorm.stops()) || {})
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const done = stops.filter(x => x.departedAt || x.skipped).length;
    const at = s.startedAt ? new Date(s.startedAt) : null;
    // "9:19pm", the way the calendar writes a time.
    const since = at && !isNaN(at) ? at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      .replace(/\s*([AP])M$/i, (m, ap) => ap.toLowerCase() + 'm') : '';
    const accounts = (window.YDSnow && YDSnow.accounts && YDSnow.accounts()) || {};
    const placeOf = x => (accounts[x.accountId] || {}).name || 'the next property';
    // The Snow tab's own answer when it has one (storm.js currentStop: this
    // person's stop on site, else the next to do); else worked out here.
    let cur = YDStorm.currentStop ? YDStorm.currentStop() : undefined;
    // Its id, should the answer come without one (the id is what Depart
    // and Arrive are found by).
    if (cur && !cur.id) cur = stops.find(x => x === cur || (x.accountId === cur.accountId && (x.pass || 1) === (cur.pass || 1))) || null;
    const here = cur !== undefined ? (cur && cur.id && cur.arrivedAt && !cur.departedAt ? cur : null)
      : stops.find(x => x.arrivedAt && !x.departedAt && !x.skipped);
    const next = here ? null : cur !== undefined ? (cur && cur.id ? cur : null) : stops.find(x => !x.arrivedAt && !x.skipped);
    const go = here ? { words: 'On site: ' + placeOf(here), act: 'Depart ›', id: here.id, icon: '📍' }
      : next ? { words: 'Next: ' + placeOf(next), act: 'Arrive ›', id: next.id, icon: '➡️' }
      : { words: stops.length ? 'Every stop done' : 'Route starting', act: 'Snow ›', id: '', icon: '✅' };
    const m = signedIn() && window.YDClock && YDClock.mine ? YDClock.mine() : null;
    const onStorm = !!(m && m.shift && m.shift.kind === 'storm' && m.shift.targetId === s.id);
    // Every stop done: the storm's shifts have ended at the last departure,
    // and one started now would run on with nothing to stop it -- so no
    // "Clock in to tonight's storm" until there is a stop to do again.
    const allDone = stops.length > 0 && done === stops.length;
    return '<div class="hm-storm">' +
      '<button class="hm-alert" onclick="homeStop(\'' + safe(go.id) + '\')">' +
        '<span class="hm-storm-l1">❄️ <b>Storm under way</b>' + (s.label ? ' — ' + esc(s.label) : '') +
          ' <span>' + (stops.length ? done + ' of ' + stops.length + ' stops done' : 'route starting') +
          (since ? ' · since ' + esc(since) : '') + '</span></span>' +
        '<span class="hm-storm-l2"><span class="hm-storm-what">' + go.icon + ' ' + esc(go.words) + '</span>' +
          '<span class="hm-alert-go">' + go.act + '</span></span>' +
      '</button>' +
      (m && !onStorm && !allDone && !(m.shift && m.shift.leaving) && typeof window.clockInTo === 'function'
        ? '<button class="btn btn-filled hm-storm-in" onclick="homeStormIn()">⏱ ' +
            (m.shift ? 'Switch to ' : 'Clock in to ') + esc(stormName()) + '</button>' : '') +
    '</div>';
  }
  // "today's storm" by day, "tonight's storm" by night (timeclock.js).
  const stormName = () => (YDClock.stormWords ? YDClock.stormWords() : 'The storm').replace(/^T/, 't');
  // Whether the storm's card above offers to clock in (stormHtml).
  function stormOffersClock() {
    const s = window.YDStorm && YDStorm.current();
    if (!window.YDStages.stormOpen(s) || typeof window.clockInTo !== 'function') return false;
    const stops = Object.values((YDStorm.stops && YDStorm.stops()) || {});
    return !(stops.length && stops.every(x => x.departedAt || x.skipped));
  }

  // Plowable snow (or freezing rain) on the way, from the storm watch
  // (stormwatch.js, functions/stormwatch.py): when, how much, how many
  // accounts take it, the Weather Service's warnings, and the machines to
  // fix before it -- with Start storm for whoever may start one. Gone once
  // a storm is open (stormHtml takes over) or the snow has passed.
  function hourWords(t) {
    const h = t.getHours();
    return (h % 12 || 12) + (h < 12 ? ' am' : ' pm');
  }
  function dayWord(t) {
    const d = Math.round((new Date(localYMD(t) + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 864e5);
    if (d === 0) return t.getHours() >= 18 ? 'tonight' : 'today';
    if (d === 1) return t.getHours() >= 18 ? 'tomorrow night' : 'tomorrow';
    return t.toLocaleDateString('en-US', { weekday: 'short' });
  }
  function whenWords(a, b) {
    const s = a ? new Date(a) : null, e = b ? new Date(b) : null;
    if (!s || isNaN(s)) return '';
    const head = dayWord(s) + ' ' + hourWords(s);
    if (!e || isNaN(e)) return head;
    return head + ' to ' + (localYMD(e) === localYMD(s) ? '' : dayWord(e) + ' ') + hourWords(e);
  }
  function inchWords(lo, hi) {
    if (lo == null) return '';
    const n = x => { const v = Math.round(x * 2) / 2; return v === Math.floor(v) ? String(v) : v.toFixed(1); };
    return n(lo) === n(hi) ? 'about ' + n(lo) + ' in' : n(lo) + ' to ' + n(hi) + ' in';
  }
  function stormWatchHtml() {
    const o = window.YDStormWatch && YDStormWatch.outlook();
    if (!o) return '';
    if (window.YDStages.stormOpen(window.YDStorm && YDStorm.current())) return '';
    const snow = o.inPlay > 0;
    const head = snow ? '❄️ <b>Plowable snow likely</b>' + (o.ice ? ' + 🧊 freezing rain' : '')
      : '🧊 <b>Freezing rain likely</b> — salt run';
    const when = snow ? whenWords(o.start, o.end) : whenWords(o.iceStart, o.iceEnd);
    const bits = snow ? [inchWords(o.inchesLo, o.inchesHi), o.inPlay + ' of ' + o.accounts + ' accounts in play',
      o.pop ? o.pop + '% chance' : ''].filter(Boolean) : [];
    const alerts = (o.alerts || []).map(x => '⚠️ ' + esc(x.event) + ' (' + esc(x.county) + ')');
    const fix = (o.machines || []).map(m => '🔧 <b>' + esc(m.name) + '</b>' +
      (m.what ? ' — ' + esc(m.what) : '') + ' <span>(' + (m.urgency === 'down' ? 'out of service' : 'fix before it goes out') + ')</span>');
    const checked = o.at ? new Date(o.at) : null;
    const a = window.YDAuth || {};
    const starts = typeof window.startStorm === 'function' &&
      (ydCan('snow', 'change') || (signedIn() && (a.isAdmin || a.role === 'admin')));
    return '<div class="hm-storm hm-watch">' +
      '<button class="hm-alert" onclick="switchTab(\'snow\')">' +
        '<span class="hm-storm-l1">' + head + (when ? ' — ' + esc(when) : '') + '</span>' +
        (bits.length ? '<span class="hm-watch-l2">' + esc(bits.join(' · ')) + '</span>' : '') +
        alerts.map(x => '<span class="hm-watch-warn">' + x + '</span>').join('') +
        (fix.length ? '<span class="hm-watch-fix">Before it starts:</span>' +
          fix.map(x => '<span class="hm-watch-row">' + x + '</span>').join('') : '') +
        '<span class="hm-watch-small">From the forecast at each account' +
          (checked && !isNaN(checked) ? ', checked ' + esc(checked.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
            .replace(/\s*([AP])M$/i, (m, ap) => ap.toLowerCase() + 'm')) : '') + ' · Snow ›</span>' +
      '</button>' +
      (starts ? '<button class="btn btn-filled hm-storm-in" onclick="homeWatchStart()">❄ Start storm</button>' : '') +
    '</div>';
  }

  // This person's own clock (not the owner's: his is on the Clock tab, and
  // the crew's are under the crew's day).
  function clockHtml() {
    if (!signedIn() || isOwner() || !window.YDClock || !YDClock.mine) return '';
    const m = YDClock.mine();
    let body, badge = '';
    if (m.shift && m.shift.leaving) {
      // Clock out or Break just tapped: a few seconds to take it back
      // (timeclock.js), the same here as on the Clock tab.
      const brk = m.shift.leaving === 'break';
      badge = brk ? 'Going on break…' : 'Clocking out…';
      body = '<div class="hm-clock leaving">' +
          '<div class="hm-clock-where">' + esc(m.shift.where || 'Working') + '</div>' +
          '<div class="hm-clock-sub">' + (brk ? '🍔 Going on break' : 'Clocking out') + ' · <b>' + esc(dur(m.shift.ms)) + '</b></div></div>' +
        '<div class="hm-actions"><button class="btn btn-filled hm-big" onclick="homeClock(\'undoClockOut\', \'' + safe(m.shift.id) + '\')">' +
          '↩ Undo — stay on the clock</button></div>';
    } else if (m.shift) {
      badge = m.shift.paused ? 'Paused' : 'On the clock';
      // On a job: a tap to that job, its name too. It used to say "Go to the
      // clock", one tab away, and the job itself meant finding it on Jobs.
      const jobId = m.shift.kind === 'job' && window.YDCrewJobs && YDCrewJobs.canOpen(m.shift.targetId) ? safe(m.shift.targetId) : '';
      const open = 'ydOpenShiftJob(\'' + jobId + '\')';
      body = '<div class="hm-clock on">' +
          '<div class="hm-clock-where">' + (jobId ? '<button class="hm-clock-job" onclick="' + open + '">' + esc(m.shift.where || 'Working') + ' ›</button>'
            : esc(m.shift.where || 'Working')) + '</div>' +
          '<div class="hm-clock-sub">' + esc(m.shift.inWords || 'in at ' + m.shift.since) + ' · <b>' + esc(dur(m.shift.ms)) + '</b>' +
            (m.shift.paused ? ' · paused for ' + esc(m.shift.paused) : '') + '</div>' +
          (m.shift.note ? '<div class="hm-clock-note">⏱ ' + esc(m.shift.note) + '</div>' : '') + '</div>' +
        '<div class="hm-actions">' +
          (jobId ? '<button class="btn btn-filled" onclick="' + open + '">📋 Open the job</button>'
            : '<button class="btn btn-filled" onclick="switchTab(\'clock\')">Go to the clock</button>') +
          '<button class="btn" onclick="homeClock(\'takeBreak\', \'' + safe(m.shift.id) + '\')">🍔 Break</button></div>' +
        // On a line of its own and marked as the one that ends the day.
        '<div class="hm-actions hm-out-row"><button class="btn hm-out" onclick="homeClock(\'clockOut\', \'' + safe(m.shift.id) + '\')">' +
          '⏹ Clock out</button></div>';
    } else if (m.onBreak) {
      badge = 'On break';
      body = '<div class="hm-clock">' +
          '<div class="hm-clock-where">🍔 On break</div>' +
          '<div class="hm-clock-sub">since ' + esc(m.onBreak.since) + ' · <b>' + esc(dur(m.onBreak.ms)) + '</b> · off the clock</div></div>' +
        '<div class="hm-actions">' +
          '<button class="btn btn-filled" onclick="homeClock(\'backFromBreak\', \'' + safe(m.onBreak.id) + '\')">Clock back in — ' +
            esc(m.onBreak.where || 'where you were') + '</button>' +
          '<button class="btn" onclick="switchTab(\'clock\')">Go to the clock</button></div>';
    } else {
      // With a storm on, its card has the big button: one main way to clock
      // in, and this one for anything else.
      const storm = stormOffersClock();
      body = '<div class="hm-clock"><div class="hm-clock-where">Not on the clock</div></div>' +
        '<div class="hm-actions"><button class="btn' + (storm ? '' : ' btn-filled hm-big') + '" onclick="homeClockIn()">' +
          (storm ? 'Clock in to something else' : 'Clock in') + '</button></div>';
    }
    return card('clock', '🕒 Your clock', badge, ['Clock', "switchTab('clock')"], body, true);
  }

  // The end-of-day list (eod.js), for whoever gets it: from mid-afternoon on
  // a day they worked -- or once they are off the clock -- until it is sent;
  // then that it went. Yesterday's too, if it never did.
  function eodHtml() {
    const E = window.YDEndOfDay;
    const rows = signedIn() && E && E.forMe ? E.forMe() : [];
    if (!rows.length) return '';
    const items = E.items ? E.items() : [];
    const what = items.slice(0, 4).map(it => (it.kind === 'photos' ? '📷 Photos' : it.label)).join(' · ') + (items.length > 4 ? ' …' : '');
    const todo = rows.find(r => r.state === 'todo'), late = rows.find(r => r.state === 'late'), sent = rows.find(r => r.state === 'sent');
    const body =
      (todo ? '<div class="hm-eod-what">Before you go: ' + esc(what) + '</div>' +
        '<div class="hm-actions"><button class="btn btn-filled hm-big" onclick="openEndOfDay(\'' + safe(todo.day) + '\')">📋 Fill in today’s end of day</button></div>' : '') +
      (sent ? '<div class="hm-eod-sent">✓ ' + (sent.pending ? 'Saved — it goes to Jonah when this phone has signal'
          : 'Sent to Jonah at ' + esc(new Date(sent.sentAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))) +
        ' <button class="link-btn" onclick="openEndOfDay(\'' + safe(sent.day) + '\')">Change it</button></div>' : '') +
      (late ? '<div class="hm-eod-late"><span class="hm-late">Yesterday’s end of day wasn’t sent.</span> ' +
        '<button class="btn btn-sm" onclick="openEndOfDay(\'' + safe(late.day) + '\')">Send yesterday’s</button></div>' : '');
    return card('eod', '📋 End of day', todo || late ? 'To do' : 'Sent', null, body, !!(todo || late));
  }

  // The day: what is mine (at set times, then for any time today and what
  // is late), and the crew's that is not mine.
  function dayData() {
    if (!signedIn() || !window.YDCalendar || !YDCalendar.day) return null;
    if (!YDCalendar.ready() && Date.now() - authAt < WARM_UP_MS) return 'loading';
    return YDCalendar.day(today()) || 'loading';
  }

  // A crew task nobody has been put on: every crew member's to pick up
  // (remind.js isMine), so it is in each of their days -- said as such, or
  // it reads as though it were theirs alone.
  const openCrew = x => !!(x && x.crewTask && x.open);

  // A day's count in the calendar's words (calendar.js countWords).
  const countWords = c => (window.YDCalendar && YDCalendar.countWords ? YDCalendar.countWords(c) : '');

  function myDayHtml(d) {
    if (!signedIn()) return '';
    const title = isOwner() ? '📅 My day' : '📅 Your day';
    const link = ['Calendar', "switchTab('calendar')"];
    if (d === 'loading' || !d) return card('day', title, '', link, empty('Loading…'));
    // Ticked off, a thing leaves Home (Jonah, 4 Nov 2026: "chdecked off pickups
    // can leave my home screen"): Home is what is left to do. The calendar
    // keeps it, and the tick offers Undo (homeTick).
    const lateOnes = d.mineLate.filter(x => !x.done), anyOnes = d.mineAny.filter(x => !x.done);
    d = Object.assign({}, d, { mineTimed: d.mineTimed.filter(x => !x.done) });
    const ownLate = lateOnes.filter(x => !openCrew(x)), ownAny = anyOnes.filter(x => !openCrew(x));
    const crewLate = lateOnes.filter(openCrew), crewAny = anyOnes.filter(openCrew);
    // The day's one count, worked out by the calendar (calendar.js tally) and
    // said in its words -- "3 to do today · 2 from earlier" -- so Home, My day
    // and the calendar's day list give the same figure (crew testing, 16 Oct
    // 2026: they said 4, 2 + 2, and 5). The lists below carry no figures of
    // their own: a count for each part read as yet another number.
    const c = d.count || null;
    const left = c ? c.today + c.earlier : 0;
    // Reminders reach only a phone that has said yes to them (calendar.js,
    // the same note My day shows).
    const nudge = window.YDCalendar && YDCalendar.nudge ? YDCalendar.nudge() : '';
    const body = nudge +
      sub('🕑 Schedule') +
      (d.mineTimed.length ? capped('mineT', d.mineTimed.map(timedRow), 8)
        : empty('Nothing at a set time today.')) +
      // What is late first: it was wanted sooner than today's, and a long
      // list must not fold it away under "Show all".
      sub('✅ To do today') +
      (ownLate.length || ownAny.length ? capped('mineA', ownLate.map(x => todoRow(x, true)).concat(ownAny.map(x => todoRow(x, false))))
        : empty('Nothing else to get done today.')) +
      (crewLate.length || crewAny.length
        ? sub('👷 Crew tasks — anyone can do these') +
          capped('mineC', crewLate.map(x => todoRow(x, true)).concat(crewAny.map(x => todoRow(x, false))))
        : '');
    return card('day', title, countWords(c), link, body, left > 0);
  }

  // The owner's day, the whole of it, at the top of Home: three columns --
  // what is at a set time, what to do while out, what to do in the office.
  //
  // How it came to be: the set times had a card of their own up here (Jonah,
  // 5 Nov 2026: "Separate my any time tasks from my ones scheduled for a time
  // I missed my tsa appointment today because it was at the bottom of"), and
  // his to-dos stayed in My day further down, split by where they get done
  // (22 Oct: "side by side for the to do list of stuff to do in the office and
  // stuff to do while im out"). Then (10 Nov): "i want the at set times today
  // thing on my home page split so the other half shows what i need to do
  // today thats not at set times. Also i want it split by in or out items. So
  // 3 columns. 1 thats my schedule stuff. 1 thats my out of home stuff. and 1
  // thats my in office items." So they are one card, in his order, and the My
  // day card below is gone: a to-do is listed once.
  //
  // Set times: real times first, then a day on a job (forHome's "All day").
  // Out and office: a thing's place (remind.js placeOf: picked on it, else its
  // tag's usual place), the late ones first in each, as the one list had them
  // -- it was wanted sooner than today's, and "Show all" must not fold it away.
  // What could be done in either place (no place picked, a tag with no usual
  // one) is not guessed into a column: a small list under the out and office
  // ones says so. The crew tasks anyone may pick up, under all of it. The one
  // count in the head is the calendar's (calendar.js tally), as My day's was.
  // The card is there every day, a day with nothing at a set time included.
  // Only his: everyone else's day is Your day (myDayHtml), unchanged.
  const PLACE_HEADS = { out: '🚗 To do while I’m out', office: '💻 To do in the office', either: 'Either place' };
  function ownerDayHtml(d) {
    if (!signedIn()) return '';
    const title = '📅 My day', link = ['Calendar', "switchTab('calendar')"];
    if (d === 'loading' || !d) return card('day', title, '', link, empty('Loading…'));
    // Ticked off, a thing leaves Home (4 Nov 2026): the calendar keeps it.
    const timedLeft = d.mineTimed.filter(x => !x.done);
    const timed = timedLeft.filter(x => x.o && x.o.time).concat(timedLeft.filter(x => !(x.o && x.o.time)));
    const lateOnes = d.mineLate.filter(x => !x.done), anyOnes = d.mineAny.filter(x => !x.done);
    const rows = lateOnes.filter(x => !openCrew(x)).map(x => [x, true])
      .concat(anyOnes.filter(x => !openCrew(x)).map(x => [x, false]));
    const crew = lateOnes.filter(openCrew).map(x => todoRow(x, true))
      .concat(anyOnes.filter(openCrew).map(x => todoRow(x, false)));
    const placeOf = x => (x.place === 'out' || x.place === 'office' ? x.place : 'either');
    const of = id => rows.filter(r => placeOf(r[0]) === id).map(r => todoRow(r[0], r[1]));
    const out = of('out'), office = of('office'), either = of('either');
    const head = id => {
      const p = window.YDRemind && YDRemind.place ? YDRemind.place(id) : null;
      return p ? (p.icon ? p.icon + ' ' : '') + p.list : PLACE_HEADS[id];
    };
    const c = d.count || null;
    const left = c ? c.today + c.earlier : 0;
    // Reminders reach only a phone that has said yes to them (calendar.js).
    const nudge = window.YDCalendar && YDCalendar.nudge ? YDCalendar.nudge() : '';
    const body = nudge +
      '<div class="hm-places"><div class="hm-day-grid">' +
        '<div class="hm-day-sched">' + sub('🕑 At set times') +
          (timed.length ? capped('mineT', timed.map(timedRow), 8) : empty('Nothing at a set time today.')) + '</div>' +
        '<div class="hm-day-todo"><div class="hm-day-pair">' +
          '<div class="hm-day-out">' + sub(head('out')) +
            (out.length ? capped('mineOut', out) : empty('Nothing to get done out today.')) + '</div>' +
          '<div class="hm-day-office">' + sub(head('office')) +
            (office.length ? capped('mineO', office) : empty('Nothing for the office today.')) + '</div>' +
        '</div>' +
        (either.length ? '<div class="hm-day-either">' + sub(head('either')) + capped('mineE', either) + '</div>' : '') +
        '</div>' +
      '</div></div>' +
      (crew.length ? sub('👷 Crew tasks — anyone can do these') + capped('mineC', crew) : '');
    return card('day', title, countWords(c), link, body, left > 0);
  }

  // Notes to sort later (Jonah, 22 Oct 2026: "notes list on dashboard that
  // i can then sort when i get home so i dont have to select the proper
  // board whenever im out and about"): a box to type in, and the notes on
  // the Inbox board (boards.js), newest first -- each sorted onto a board
  // with a tap ("Sort" shows a button a board), or deleted. The owner's.
  let sortOpen = '';         // the note whose board buttons are showing

  // The box to jot one in is the first thing under his name, not in the
  // card (Jonah, 23 Oct 2026: "add a note should be on the top easily
  // accesible right when opening the app on mobile") -- Home is what the
  // app opens on, and on a phone the card sat under the figures and
  // Waiting on you, off the first screen. On a wide screen it comes after
  // the greeting and the weather, beside them where there is room
  // (styles.css .hm-jot). How many wait is a tap down to them.
  //
  // Anyone else who may change boards (Cesar, 23 Oct 2026) has the same box
  // for notes of their own, and a second button that sends it to Jonah as a
  // note for him (crewnotes.js: on his Home under Waiting on you, and a
  // buzz on his phone) -- "make it so cesar can make notes ... for me to do".
  function jotHtml() {
    if (!signedIn() || !window.YDBoards || !YDBoards.inbox || !YDBoards.jots || !YDBoards.jots()) return '';
    const n = YDBoards.inbox().length;
    const toJonah = !isOwner() && window.YDCrewNotes && YDCrewNotes.send;
    const who = window.YDJot && YDJot.example ? YDJot.example() : '';
    return '<div class="hm-jot">' +
      '<div class="hm-note-add' + (toJonah ? ' two' : '') + '"><input id="hmNoteBox" maxlength="500" placeholder="' +
        esc(who ? '📝 Jot a note — or “have ' + who + ' pick up …”' : '📝 Jot a note — sort it later') + '" ' +
        'enterkeyhint="done" onkeydown="if(event.key===\'Enter\'){event.preventDefault();homeNoteAdd()}" ' +
        'oninput="homeJotTyped(this.value)" autocomplete="off">' +
        '<button type="button" class="btn btn-filled" onclick="homeNoteAdd()">' + (toJonah ? 'Add for me' : 'Add') + '</button>' +
        (toJonah ? '<button type="button" class="btn" onclick="homeNoteJonah()">📨 For Jonah</button>' : '') + '</div>' +
      '<div id="hmJotAct" class="hm-jot-act">' + jotActHtml() + '</div>' +
      (n ?'<button type="button" class="hm-jot-n" onclick="homeGo(\'notes\')">' + n + (n === 1 ? ' note' : ' notes') + ' to sort ↓</button>' : '') +
    '</div>';
  }

  // What the note in the box will do, said under it as it is typed (jot.js;
  // Jonah, 2 Nov 2026: "if i write have cesar pickup blank itll auto add to
  // calendar", and "actively learn ... so that eventually it is capable of
  // auto doing most things i jot into it"). A note for someone: "Add puts
  // it on Cesar’s day · today", with the day and the people a tap to
  // change. One like notes that always went one place: "Add puts it on
  // Pickups". Either way "Just a note" keeps it a note to sort. Short of
  // that, where it most likely goes is a button to put it there now -- and
  // "👤 For someone" puts a note that names nobody on a crew member's day.
  let jotText = '';                                   // the box's words, as typed
  let jotPick = { who: null, day: null, open: false }; // tapped under the box
  let jotPlain = false;                               // "Just a note" tapped
  function jotRead() {
    return window.YDJot && jotText.trim() ? YDJot.read(jotText, { pick: jotPick, plain: jotPlain }) : null;
  }
  function jotClear() { jotText = ''; jotPick = { who: null, day: null, open: false }; jotPlain = false; }
  const chip = (on, words, call) => '<button type="button" class="hm-jot-chip' + (on ? ' on' : '') + '" onclick="' + call + '">' +
    (on ? '✓ ' : '') + esc(words) + '</button>';
  function jotActHtml() {
    const r = jotRead();
    if (!r) return '';
    const plan = r.auto, rows = [];
    if (plan) {
      rows.push('<div class="hm-jot-says">Add puts it on <b>' + esc(YDJot.says(plan)) + '</b>' +
        (plan.why === 'learned' ? ' <small>— where ' + plan.times + ' notes like it went</small>' : '') + '</div>');
    } else if (r.offer) {
      rows.push('<button type="button" class="btn btn-sm hm-jot-go" onclick="homeJotGo()">→ ' + esc(YDJot.says(r.offer)) + '</button>');
    }
    const chips = [];
    if (plan && plan.how === 'cal') {
      const t = today();
      for (let i = 0; i < 7; i++) {
        const d = addDays(t, i);
        chips.push(chip(plan.date === d, i === 0 ? 'Today' : i === 1 ? 'Tomorrow' :
          new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short' }), 'homeJotDay(\'' + d + '\')'));
      }
    }
    if (r.forCan && (jotPick.open || (plan && plan.how === 'cal'))) {
      const on = plan && plan.how === 'cal' ? plan.crew.map(p => p.uid) : [];
      if (chips.length) chips.push('<span class="hm-jot-gap"></span>');
      r.people.forEach(p => chips.push(chip(on.indexOf(p.uid) !== -1, '👤 ' + p.name.split(' ')[0], 'homeJotWho(\'' + safe(p.uid) + '\')')));
    } else if (r.forCan) {
      chips.push('<button type="button" class="hm-jot-chip" onclick="homeJotFor()">👤 For someone…</button>');
    }
    if (plan) chips.push('<button type="button" class="hm-jot-chip hm-jot-plain" onclick="homeJotPlain()">📝 Just a note</button>');
    if (chips.length) rows.push('<div class="hm-jot-chips">' + chips.join('') + '</div>');
    return rows.join('');
  }
  function jotRedraw() {
    const a = el('hmJotAct');
    if (a) a.innerHTML = jotActHtml();
  }
  window.homeJotTyped = function (v) {
    jotText = String(v || '');
    // A new note: what was tapped for the last one goes with it.
    if (!jotText.trim()) jotClear();
    jotRedraw();
  };
  window.homeJotFor = function () { jotPick.open = true; jotPlain = false; jotRedraw(); };
  window.homeJotPlain = function () { jotPlain = true; jotPick.open = false; jotRedraw(); };
  window.homeJotDay = function (d) { jotPick.day = d; jotRedraw(); };
  // On or off the entry. Taking off everybody leaves it a note.
  window.homeJotWho = function (uid) {
    const r = jotRead();
    const on = r && r.auto && r.auto.how === 'cal' ? r.auto.crew.map(p => p.uid) : [];
    const at = on.indexOf(uid);
    if (at === -1) on.push(uid); else on.splice(at, 1);
    jotPick.who = on;
    jotPick.open = true;
    jotPlain = false;
    jotRedraw();
  };
  // Done straight away: what the box would have done, or what it offered.
  // Undo puts it back as a note to sort.
  function jotDone(done) {
    const box = el('hmNoteBox');
    if (box) box.value = '';
    jotClear();
    if (typeof showUndo === 'function' && done.undo) {
      showUndo(done.said, () => { done.undo(); showToast('Kept as a note to sort'); render(); }, 9000);
    } else showToast(done.said);
    render();
    const again = el('hmNoteBox');
    if (again) again.focus();
  }
  window.homeJotGo = function () {
    const box = el('hmNoteBox');
    const text = box ? box.value.trim() : '';
    if (!text || !window.YDJot) return;
    jotText = text;
    const r = jotRead();
    const done = r && r.offer ? YDJot.act(text, r.offer, '', 'took') : null;
    if (done) jotDone(done); else showToast('Couldn’t put it there — add it as a note');
  };
  // The notes waiting, and the ones Claude sorted lately -- only when there
  // are some.
  function notesHtml() {
    if (!signedIn() || !window.YDBoards || !YDBoards.inbox || !YDBoards.jots || !YDBoards.jots()) return '';
    const list = YDBoards.inbox();
    const byClaude = window.YDJot && YDJot.recentClaude ? YDJot.recentClaude().filter(r => !r.gone && !r.moved) : [];
    if (!list.length && !byClaude.length) return '';
    const targets = sortOpen ? YDBoards.sortTargets() : [];
    const rows = list.map(k => {
      const open = k.id === sortOpen;
      // Where it most likely goes (jot.js: someone's day when it says who
      // it is for, Claude's pick when it wasn't sure, where notes like it
      // went, else boards.js noteSuggest by its words), a tap to put it
      // there -- "Somewhere else" is every board.
      // While Claude reads it, it says so instead of the old guess (and the
      // guess can't be tapped while Claude is filing it).
      const reading = !!(YDJot.claudeReading && YDJot.claudeReading(k));
      const failed = !reading && YDJot.claudeFailed && YDJot.claudeFailed(k);
      const s = reading ? null : notePlan(k);
      const said = s ? esc(YDJot.says(s)) : '';
      return '<div class="hm-note' + (open ? ' open' : '') + '">' +
        '<div class="hm-note-top"><span class="hm-note-t">' + esc(k.title || '') +
          (k.notes ? '<small>' + esc(String(k.notes).slice(0, 140)) + '</small>' : '') + '</span>' +
          '<button type="button" class="btn btn-sm hm-note-sort" onclick="homeNoteSort(\'' + safe(k.id) + '\')">' +
            (open ? 'Close' : s ? 'Somewhere else ▸' : 'Sort ▸') + '</button>' +
          '<button type="button" class="hm-note-x" onclick="homeNoteDrop(\'' + safe(k.id) + '\')" aria-label="Delete this note">✕</button></div>' +
        (s && !open ? '<button type="button" class="btn btn-filled hm-note-go" onclick="homeNoteGo(\'' + safe(k.id) + '\')">→ ' + said + '</button>' +
          (s.why === 'claude' ? '<div class="hm-note-why">🤖 ' + (s.claudeSure ? 'Claude thinks it goes here' : 'Claude’s best guess') +
            (s.claudeWhy ? ': ' + esc(s.claudeWhy) : '') + '</div>' : '') : '') +
        (reading && !open ? '<div class="hm-note-why">🤖 Claude is reading it…</div>' : '') +
        (failed && !open ? '<div class="hm-note-why">🤖 Claude couldn’t read it just now ' +
          '<button type="button" class="btn btn-sm hm-note-again" onclick="homeNoteAskAgain(\'' + safe(k.id) + '\')">Try again</button></div>' : '') +
        (open ? '<div class="hm-note-to">' + targets.map(b => '<button type="button" class="hm-note-b" style="--c:' + colour(b.color) + '"' +
            ' onclick="homeNoteTo(\'' + safe(k.id) + '\', \'' + safe(b.id) + '\')">' + esc(b.name || 'Board') + '</button>').join('') + '</div>' : '') +
        '</div>';
    });
    // Until Claude files notes by itself (jot.js TRUST_AFTER), it says how
    // many more of his sorts that takes -- so he knows it is learning.
    // His switch (15 Dec 2026, "Turn off Claude learned to do sorting"):
    // off, it only suggests; on, it says so with a way to turn it off.
    const asks = !!(YDJot.canAsk && YDJot.canAsk());
    const selfOn = !(YDJot.byThemselves && !YDJot.byThemselves());
    const left = rows.length && asks && selfOn && YDJot.trustLeft ? YDJot.trustLeft() : 0;
    const flip = on => ' <button type="button" class="btn btn-sm hm-note-auto" onclick="homeNotesAuto(' + on + ')">' +
      (on ? 'Let it file the ones it’s sure of' : 'Turn that off') + '</button>';
    const learning = !rows.length && !byClaude.length ? '' :
      !selfOn ? '<div class="hm-note-why hm-note-learn">🤖 Sorting by itself is off: Claude only suggests where a note goes, and nothing moves until you tap.' + flip(true) + '</div>'
      : left ? '<div class="hm-note-why hm-note-learn">🤖 Claude learns from each note you put somewhere. Sort ' + left +
        ' more and it files the ones it’s sure of by itself.' + flip(false) + '</div>'
      : asks ? '<div class="hm-note-why hm-note-learn">🤖 Claude files the notes it’s sure of by itself.' + flip(false) + '</div>' : '';
    return card('notes', '📝 Notes to sort', list.length || '', ['Board', "homeBoard('inbox')"],
      (rows.length ? capped('notes', rows, 6) : '') + learning + claudeSortedHtml(byClaude));
  }
  // What Claude filed by itself these two days (jot.js recentClaude): the
  // note, where it went and why, Wrong place (back to Notes to sort with
  // its boards open to pick from -- a lesson both ways) and Right place
  // (off the list, a sure lesson). One he has moved himself drops off: the
  // move was his answer.
  function claudeSortedHtml(list) {
    if (!list.length) return '';
    const rows = list.map(r => '<div class="hm-csort">' +
      '<div class="hm-csort-t"><b>' + esc(String(r.t || '').split('\n')[0].slice(0, 90)) + '</b>' +
        '<small>→ ' + esc(r.where) + (r.why ? ' — ' + esc(r.why) : '') + '</small></div>' +
      '<div class="hm-csort-b">' +
        '<button type="button" class="btn btn-sm" onclick="homeClaudeUndo(\'' + safe(r.card) + '\')">Wrong place</button>' +
        '<button type="button" class="btn btn-sm" onclick="homeClaudeRight(\'' + safe(r.card) + '\')">👍 Right place</button></div></div>');
    return '<div class="hm-csorted"><div class="hm-sub">🤖 Sorted by Claude <span class="hm-n">' + list.length + '</span></div>' +
      capped('csorted', rows, 4) + '</div>';
  }
  // The switch under the notes: Claude (and notes like ones sorted before)
  // filed by themselves, or only suggested.
  window.homeNotesAuto = function (on) {
    if (!window.YDBoards || !YDBoards.setNotesSortThemselves || !YDBoards.setNotesSortThemselves(!!on)) {
      showToast('Couldn’t change that just now');
      return;
    }
    showToast(on ? '🤖 Claude files the notes it’s sure of by itself again' : '🤖 Sorting by itself is off — Claude only suggests now');
    render();
  };
  // Back in Notes to sort with every board to pick from (the pick teaches).
  window.homeNotePickFor = function (id) {
    sortOpen = typeof id === 'string' && id !== 'yes' ? id : '';
    showToast('Back in Notes to sort — tap where it goes');
    render();
  };
  window.homeClaudeUndo = function (card) {
    const back = window.YDJot ? YDJot.undoClaude(card) : '';
    if (back) { window.homeNotePickFor(back); return; }
    render();
  };
  window.homeNoteAskAgain = function (id) {
    if (window.YDJot && YDJot.askAgain) YDJot.askAgain(id).then(render, render);
  };
  window.homeClaudeRight = function (card) {
    if (window.YDJot) YDJot.rightClaude(card);
    render();
  };
  // A note on the inbox: its words, and where it goes, read from the day it
  // was written ("tomorrow" in yesterday's note is today). The rules' own
  // place for it (someone's day, notes like it always went one place) wins;
  // then Claude's pick; then the rules' guess.
  const noteText = k => [String(k.title || ''), String(k.notes || '')].filter(Boolean).join('\n');
  function notePlan(k) {
    if (!window.YDJot) return null;
    const r = YDJot.read(noteText(k), { base: k.createdAt ? localYMD(new Date(k.createdAt)) : '' });
    if (r && r.auto) return r.auto;
    const c = YDJot.claudePlan ? YDJot.claudePlan(k) : null;
    return c || (r ? r.offer : null);
  }
  window.homeNoteAdd = function () {
    const box = el('hmNoteBox');
    const text = box ? box.value.trim() : '';
    if (!text) { if (box) box.focus(); return; }
    // What the line under the box said Add would do (jotActHtml) -- done.
    jotText = text;
    const r = jotRead();
    const done = r && r.auto ? YDJot.act(text, r.auto, '', 'auto') : null;
    if (done) { jotDone(done); return; }
    // "Just a note": kept a note, Claude leaves it for him.
    const kept = jotPlain && YDJot.noteMark ? YDJot.noteMark('kept', text) : null;
    if (!YDBoards.inboxAdd(text, kept)) { showToast('Notes can’t be saved just yet — still loading'); return; }
    const toClaude = !kept && YDJot.canAsk && YDJot.canAsk();
    jotClear();
    box.value = '';
    // On a phone the list is screens below the box: say it went in.
    showToast(toClaude ? 'Note saved — Claude is sorting it' : 'Note saved — sort it later');
    render();
    const again = el('hmNoteBox');
    if (again) again.focus();
  };
  // The note in the box, sent to Jonah instead (crewnotes.js).
  window.homeNoteJonah = function () {
    const box = el('hmNoteBox');
    const text = box ? box.value.trim() : '';
    if (!text) { if (box) box.focus(); return; }
    if (!window.YDCrewNotes || !YDCrewNotes.send || !YDCrewNotes.send(text)) { showToast('Not sent — try again in a moment'); return; }
    jotClear();
    box.value = '';
    render();
  };
  window.homeNoteSort = function (id) { sortOpen = sortOpen === id ? '' : id; render(); };
  // Each sort is an example for the notes after it (jot.js).
  window.homeNoteTo = function (id, boardId) {
    sortOpen = '';
    const k = (YDBoards.inbox() || []).find(x => x.id === id);
    const made = YDBoards.inboxSort(id, boardId);
    if (made && k && window.YDJot) YDJot.sorted(noteText(k), boardId, made);
    render();
  };
  // The note to where it most likely goes (notePlan), with its kind, job,
  // crew member and day.
  window.homeNoteGo = function (id) {
    const k = (YDBoards.inbox() || []).find(x => x.id === id);
    const plan = k && notePlan(k);
    if (!plan) return;
    sortOpen = '';
    const done = YDJot.act(noteText(k), plan, id, 'took');
    if (done && done.undo && typeof showUndo === 'function') showUndo(done.said, () => { done.undo(); render(); }, 9000);
    else if (!done) showToast('Couldn’t put it there');
    render();
  };
  window.homeNoteDrop = async function (id) { await YDBoards.inboxDrop(id); render(); };

  function crewDayHtml(d) {
    if (!signedIn()) return '';
    const crewView = !seesJobs() && !isOwner();
    const title = crewView ? '👷 The rest of the crew' : '👷 The crew’s day';
    // No link of its own: the calendar is one card up (My day's), and a
    // phone's narrow head has no room for both.
    const link = null;
    if (d === 'loading' || !d) return card('crew', title, '', link, empty('Loading…'));
    d = Object.assign({}, d, { crewAny: d.crewAny.filter(x => !x.done), crewLate: d.crewLate.filter(x => !x.done),
      crewTimed: d.crewTimed.filter(x => !x.done) });
    const tasks = d.crewAny.concat(d.crewLate);
    // Nobody on it (anyone's to do) apart from someone's already: the rows
    // of the second say who.
    const openLate = d.crewLate.filter(openCrew), openAny = d.crewAny.filter(openCrew);
    const takenLate = d.crewLate.filter(x => !openCrew(x)), takenAny = d.crewAny.filter(x => !openCrew(x));
    // Who is working right now: for whoever sees everyone's hours. A shift
    // on a long time (a clock-out forgotten, most likely) is marked.
    const now = window.YDClock && YDClock.onNow && can('hours', 'see') ? YDClock.onNow() : null;
    const onClock = now ? now.live.map(e => line(e.paused ? '⏸️' : e.long ? '⏱️' : '🟢', '<b>' + esc(e.who) + '</b> — ' + esc(e.where || 'on the clock'),
        [e.paused ? 'paused for ' + esc(e.paused) : '', e.long ? '<span class="hm-late">Long shift — still on?</span>' : '',
          e.since ? esc(e.since) : ''].filter(Boolean).join(' · '),
        esc(dur(e.ms)), "switchTab('clock')", (e.paused ? 'paused' : '') + (e.long ? ' hm-long' : '')))
      .concat(now.breaks.map(b => line('🍔', '<b>' + esc(b.who) + '</b> — on a break', esc(b.where), esc(dur(b.ms)),
        "switchTab('clock')", 'paused'))) : [];
    const body =
      sub('🕑 Schedule') +
      (d.crewTimed.length ? capped('crewT', d.crewTimed.map(timedRow), 8)
        : empty('Nothing on the crew’s calendar at a set time.')) +
      (!tasks.length ? sub('✅ Crew tasks') + empty('No crew tasks for today.') :
        (openLate.length || openAny.length ? sub('👷 Crew tasks — anyone can do these') +
          capped('crewA', openLate.map(x => todoRow(x, true)).concat(openAny.map(x => todoRow(x, false)))) : '') +
        (takenLate.length || takenAny.length ? sub('👤 Crew tasks someone is on') +
          capped('crewB', takenLate.map(x => todoRow(x, true)).concat(takenAny.map(x => todoRow(x, false)))) : '')) +
      (now ? sub('🕒 On the clock now', now.live.length || null) +
        (onClock.length ? capped('onNow', onClock) : empty('Nobody is on the clock.')) : '') +
      tickedTodayHtml() +
      eodCrewHtml();
    // The crew's count by the same rule and words as My day's (calendar.js
    // tally): their tasks, at a set time or not, and the ones from earlier.
    const badge = now && now.live.length ? now.live.length + ' working' : countWords(d.crewCount || null);
    return card('crew', title, badge, link, body);
  }

  // The work the crew ticked off today (workdone.js), newest first: who,
  // what, on which job. For whoever sees the jobs (a tap opens the job).
  function tickedTodayHtml() {
    if (!seesJobs() || !window.YDWorkDone || !YDWorkDone.tickedOn) return '';
    const list = YDWorkDone.tickedOn(today());
    if (!list.length) return '';
    const names = {};
    jobs().forEach(j => { names[j._id] = nameOf(j); });
    return sub('✅ Work ticked off today', list.length) + capped('ticked', list.map(t => line('✅',
      '<b>' + esc(String(t.by || 'Someone').split(/\s+/)[0]) + '</b> — ' + esc(t.title),
      esc(names[t.jobId] || 'A job'), esc(YDWorkDone.whenWords(t.at)), "homeOpenJob('" + safe(t.jobId) + "')")), 4);
  }

  // The owner's: whose end of day is in today, of those on the list who
  // worked (eod.js). A tap opens theirs, or the list of them.
  function eodCrewHtml() {
    const list = isOwner() && window.YDEndOfDay && YDEndOfDay.crewToday ? YDEndOfDay.crewToday() : [];
    if (!list.length) return '';
    return sub('📋 End of day') + list.map(x => line(x.sent ? '✅' : '⏳',
      '<b>' + esc(x.who) + '</b> — ' + (x.sent ? 'sent' + (x.read ? '' : ', not read yet') : 'not in yet'),
      '', x.sent ? esc(new Date(x.sentAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })) : '',
      "openEodReports('" + (x.sent ? safe(x.id) : '') + "')", x.sent ? '' : 'paused')).join('');
  }

  // Booked and in progress, with the next day each is on the calendar.
  // top: the owner's copy at the top of Home, under the bids he's working on
  // (Jonah, 9 Nov 2026: "bids im working on tab is good for top of home page
  // i want another one for jobs were working on that lists our current job
  // and the next ones in order"). The same list, the ones under way first,
  // then the booked ones in line; nothing at all when there are none, like
  // the bids above it. It then leaves the cards further down, so a job is
  // listed once.
  function jobsHtml(all, top) {
    if (!seesJobs()) return '';
    const next = signedIn() && window.YDCalendar && YDCalendar.nextForJobs ? YDCalendar.nextForJobs(60) : {};
    const list = all.filter(j => ['booked', 'inprogress'].indexOf(statusOf(j)) !== -1).map(j => ({ j: j, n: next[j._id] || null }))
      .sort((a, b) => (statusOf(a.j) === 'inprogress' ? 0 : 1) - (statusOf(b.j) === 'inprogress' ? 0 : 1) ||
        String(a.n ? a.n.day : '9999').localeCompare(b.n ? b.n.day : '9999') || nameOf(a.j).localeCompare(nameOf(b.j)));
    // Booked ones in line (jobline.js): the first to say yes first, or where
    // Jonah put them -- each with its place and when the yes came.
    const spot = {};
    if (window.YDJobLine) YDJobLine.line().forEach(r => { spot[r.id] = r; });
    // A booked job with no day on the calendar is one to schedule; one under
    // way may simply have had its days already.
    // A booked job with no day says nothing on its own row: one line above
    // the list counts them ("Not on the calendar yet" on every row was most
    // of the card).
    const row = ({ j, n }) => {
      const when = n ? '<small class="hm-when">📅 ' + esc(dayWords(n.day)) + (n.time ? ' · ' + esc(n.time) : '') + '</small>'
        : !signedIn() || statusOf(j) === 'booked' ? ''
        : '<small class="hm-when none">No more days on the calendar</small>';
      const about = [whereOf(j), servicesOf(j)].filter(Boolean).join(' · ');
      // How far the crew have ticked the work off (workdone.js).
      const p = window.YDWorkDone ? YDWorkDone.ofJob(j) : null;
      const s = statusOf(j) === 'booked' ? spot[j._id] : null;
      return '<button class="hm-job" onclick="homeOpenJob(\'' + safe(j._id) + '\')">' +
        '<span class="hm-job-m">' + (s ? '<span class="bd-place">' + YDJobLine.nth(s.place) + '</span> ' : '') + jobNameHtml(nameOf(j), numOf(j)) +
          (about ? '<small>' + esc(about) + '</small>' : '') +
          (s ? '<small class="hm-line">' + esc(YDJobLine.words(s.acc)) + (s.hand ? ' · ✋ your order' : '') + '</small>' : '') +
          when + (p ? YDWorkDone.barHtml(p, 'wd-row') : '') + '</span>' +
        '<span class="hm-job-r">' +
          (priceOf(j) ? '<span class="hm-money">' + fmtMoney(priceOf(j)) + '</span>' : '') + '</span></button>';
    };
    const inProg = list.filter(x => statusOf(x.j) === 'inprogress');
    const placeOf = x => (spot[x.j._id] ? spot[x.j._id].place : Infinity);
    const booked = list.filter(x => statusOf(x.j) === 'booked').sort((a, b) => (placeOf(a) - placeOf(b)) || 0);
    const unplanned = signedIn() ? booked.filter(x => !x.n).length : 0;
    // A few of each, then "Show all": on a wide screen the cards sit side by
    // side, and one long list left the cards beside it with a tall gap.
    if (top && !list.length) return '';
    const shown = top ? 6 : 4;
    const body = !list.length ? empty('Nothing booked yet.') :
      (inProg.length ? sub(top ? '🔨 Working on now' : '🔨 In progress', inProg.length) + capped('jobsP', inProg.map(row), shown) : '') +
      (booked.length ? sub('📌 Booked — up next, in line', booked.length) +
        (unplanned ? '<div class="hm-note">📅 ' + unplanned + ' not scheduled yet</div>' : '') +
        capped('jobsB', booked.map(row), shown) : '');
    if (top) return '<div class="hm-bidsnow hm-jobsnow">' +
      card('jobs', '🔨 Jobs we’re working on', list.length, ['Jobs board', "homeBoard('jobs')"], body) + '</div>';
    return card('jobs', '🔨 Booked & in progress', list.length || '', ['Jobs board', "homeBoard('jobs')"], body);
  }

  // Finished and not invoiced yet; then invoices still owed on.
  function invoiceHtml(all) {
    if (!seesJobs()) return '';
    const toInv = all.filter(needsInvoice)
      .sort((a, b) => String(a.workStageAt || a.lastModified || '').localeCompare(String(b.workStageAt || b.lastModified || '')));
    // Each job's invoice by the Invoices list's rule: paid there is off
    // here; a deposit paid on a job not finished yet is waiting for the job,
    // not on the customer, so it is listed apart and not as money owed.
    const unpaid = all.map(j => {
      const s = invState(j);
      return { j: j, bal: s ? s.bal : owed(j), st: s ? s.st : null, deposit: s ? s.deposit : 0 };
    }).filter(x => x.bal > 0.004 && !(x.st && x.st.kind === 'paid'))
      .sort((a, b) => String((invoiceOf(a.j) || {}).sentAt || '').localeCompare(String((invoiceOf(b.j) || {}).sentAt || '')));
    const owing = unpaid.filter(x => !(x.st && x.st.kind === 'waiting'));
    const waiting = unpaid.filter(x => x.st && x.st.kind === 'waiting');
    const total = toInv.reduce((s, j) => s + priceOf(j), 0);
    const invRow = j => {
      // How long it has waited: only when the board says when it was finished.
      const waited = j.workStage === 'toInvoice' ? daysSince(j.workStageAt) : null;
      const about = [whereOf(j), servicesOf(j)].filter(Boolean).join(' · ');
      return '<button class="hm-job" onclick="homeOpenJob(\'' + safe(j._id) + '\')">' +
        '<span class="hm-job-m">' + jobNameHtml(nameOf(j), numOf(j)) +
          (about ? '<small>' + esc(about) + '</small>' : '') +
          (waited != null ? '<small class="hm-when' + (waited >= 7 ? ' late' : '') + '">Finished ' + esc(ago(waited)) + '</small>' : '') +
        '</span><span class="hm-job-r"><span class="hm-money">' + (priceOf(j) ? fmtMoney(priceOf(j)) : '—') + '</span></span></button>';
    };
    // A deposit not paid yet on a job not finished is what is due now (the
    // Invoices list says "Deposit $X not paid"): its figure, not the whole
    // invoice's. `wait`: the deposit is in and the rest waits for the job.
    const owedRow = ({ j, bal, st, deposit }, wait) => {
      const inv = invoiceOf(j);
      const whole = parseFloat(inv.total);
      const dep = !wait && st && st.deposit && deposit > 0 && deposit < bal ? deposit : 0;
      return '<button class="hm-job" onclick="homeOpenJob(\'' + safe(j._id) + '\')">' +
        '<span class="hm-job-m">' + jobNameHtml(nameOf(j), numOf(j)) +
          '<small>Invoice' + (inv.docNumber ? ' #' + esc(inv.docNumber) : '') +
            (wait ? ' · deposit paid — the rest is due when the job is done'
              : (whole > 0 ? ' · ' + fmtMoney(whole) + ' in all' : '') +
                (inv.sentAt ? ' · sent ' + esc(ago(daysSince(inv.sentAt))) : '')) + '</small></span>' +
        (wait ? '<span class="hm-job-r"><span class="hm-money">' + fmtMoney(bal) + '</span><small>when done</small></span>'
          : '<span class="hm-job-r"><span class="hm-money owed">' + fmtMoney(dep || bal) + '</span><small>' +
            (dep ? 'deposit' : 'owed') + '</small></span>') + '</button>';
    };
    const body =
      (toInv.length ? capped('inv', toInv.map(invRow)) : empty('Nothing waiting to be invoiced.')) +
      (owing.length ? sub('💵 Waiting on payment', owing.length) + capped('owed', owing.map(x => owedRow(x, false))) : '') +
      (waiting.length ? sub('🔨 Deposit paid, job not done yet', waiting.length) +
        capped('owedWait', waiting.map(x => owedRow(x, true)), 3) : '');
    return card('invoice', '💰 Needs invoicing', toInv.length ? toInv.length + ' · ' + dollars(total) : '',
      ['Jobs board', "homeBoard('jobs')"], body, toInv.length > 0);
  }

  // The open bids by what each wants next, each in one group only: a yes
  // to book, a draft to check and send, a chase (the Bids board's own
  // follow-up rule), the wait, or the site visit and the writing up.
  function bidGroups(all) {
    const b = B();
    if (!b || !b.bidColumn || !b.acceptedToBook || !b.hasDraft || !b.toChase) return null;
    const open = all.filter(j => { const c = b.bidColumn(j); return c && c !== 'won'; });
    const taken = {};
    const take = list => {
      const mine = list.filter(j => !taken[j._id]);
      mine.forEach(j => { taken[j._id] = true; });
      return mine;
    };
    const yes = take(open.filter(j => b.acceptedToBook(j)));
    // Turned down in QuickBooks: never chased or "waiting" (boards.js
    // turnedDown); `no` lists them for a "mark lost?" line.
    const no = take(open.filter(j => b.turnedDown && b.turnedDown(j)));
    const drafted = take(open.filter(j => b.hasDraft(j)));
    const chase = b.toChase().filter(x => !taken[x.j._id]);
    chase.forEach(x => { taken[x.j._id] = true; });
    const waiting = take(open.filter(j => b.bidColumn(j) === 'sent'));
    // Jonah, 2 Nov 2026: "my home page should show bids i actively need to be
    // sending and the ones i need to be chasing" -- the To send column is
    // its own group, counted as needing him, apart from the site visits.
    const toSend = take(open.filter(j => b.bidColumn(j) === 'toSend'));
    const toDo = take(open.filter(j => b.bidColumn(j) === 'siteVisit'));
    return { open, yes, no, drafted, chase, waiting, toSend, toDo };
  }

  const bidRow = (j, words, late) => '<button class="hm-job" onclick="homeOpenJob(\'' + safe(j._id) + '\')">' +
    '<span class="hm-job-m">' + jobNameHtml(nameOf(j), numOf(j)) +
      (words ? '<small class="hm-when' + (late ? ' late' : '') + '">' + esc(words) + '</small>' : '') + '</span>' +
    '<span class="hm-job-r">' + (priceOf(j) ? '<span class="hm-money">' + fmtMoney(priceOf(j)) + '</span>' : '') + '</span></button>';

  // The bids still being worked up, at the very top of his Home (Jonah, 5 Nov
  // 2026: "bids im working on need to be visible at the top of my home page"):
  // what hasn't gone to the customer yet, the one closest to going first. They
  // leave the Bids card further down, so a bid is listed once.
  function bidsNowHtml(all) {
    const g = seesJobs() ? bidGroups(all) : null;
    if (!g) return '';
    const rows = g.drafted.map(j => bidRow(j, 'Estimate ready — check it & send'))
      .concat((g.toSend || []).map(j => bidRow(j, servicesOf(j) || 'Bid to send')))
      .concat(g.toDo.map(j => bidRow(j, servicesOf(j) || 'Site visit')));
    return rows.length ? '<div class="hm-bidsnow">' + card('bidsnow', '✏️ Bids you’re working on', rows.length,
      ['Bids', "homeBoard('bids')"], capped('bidNow', rows, 6), true) + '</div>' : '';
  }

  // shownAbove: bidsNowHtml has the ones not sent yet.
  function bidsHtml(all, shownAbove) {
    const g = seesJobs() ? bidGroups(all) : null;
    if (!g) return '';
    const { open, yes, chase, waiting } = g;
    const drafted = shownAbove ? [] : g.drafted, toDo = shownAbove ? [] : g.toDo;
    const toSend = shownAbove ? [] : g.toSend || [];
    const bc = j => B().bidColumn(j);
    const row = bidRow;
    const sentWords = j => { const d = daysSince(j.bidStageAt || j.lastModified); return d == null ? '' : 'Sent ' + ago(d); };
    // Bids the customer turned down in QuickBooks, when the Bids board
    // sorts them out (boards.js: `no`, not in any group below) -- listed so
    // they do not simply vanish from Home before they are marked lost.
    // (Each a job, or { j } like the chase list.)
    const no = (Array.isArray(g.no) ? g.no : []).map(x => (x && x.j ? x.j : x)).filter(j => j && j._id);
    const body = !open.length && !no.length ? empty('No bids open right now.') :
      (yes.length ? sub('✅ Said yes in QuickBooks — book it', yes.length) + capped('bidY', yes.map(j => row(j, 'Open it and press Make it a job'))) : '') +
      (drafted.length ? sub('📝 Estimate ready — check it & send', drafted.length) + capped('bidD', drafted.map(j => row(j, servicesOf(j)))) : '') +
      (toSend.length ? sub('📤 Bids to send', toSend.length) + capped('bidS', toSend.map(j => row(j, servicesOf(j) || 'Bid to send'))) : '') +
      (chase.length ? sub('📨 Due a follow-up', chase.length) + capped('bidC', chase.map(x =>
        row(x.j, (x.col === 'followUp' ? 'In Follow up · ' : '') + sentWords(x.j), x.days >= 14))) : '') +
      (waiting.length ? sub('🕑 Waiting on the customer', waiting.length) + capped('bidW', waiting.map(j => row(j, sentWords(j)))) : '') +
      (toDo.length ? sub('📍 Site visits', toDo.length) + capped('bidT', toDo.map(j => row(j, 'Site visit'))) : '') +
      (no.length ? sub('✖ Turned down in QuickBooks', no.length) +
        capped('bidN', no.map(j => row(j, 'Open it to mark it lost, or follow up'))) : '');
    const needs = yes.length + drafted.length + toSend.length + chase.length;
    return card('bids', '📋 Bids', needs ? needs + ' need you' : open.length || '', ['Bids', "homeBoard('bids')"], body, needs > 0);
  }

  // What is waiting on this person: notes from the crew, hours to look at,
  // changes the crew asked for, receipts to sort, subcontractor bills to
  // put with a client.
  function waitingHtml() {
    if (!signedIn()) return '';
    const rows = [];
    let any = false;
    if (isOwner() && window.YDCrewNotes && YDCrewNotes.unreadList) {
      any = true;
      // A job issue (jobissues.js) opens its job, where it is handled.
      YDCrewNotes.unreadList().forEach(n => rows.push(line(n.kind === 'issue' ? '⚠️' : '📝', '<b>' + esc(n.by) + '</b>' + (n.jobName ? ' · ' + esc(n.jobName) : ''),
        esc(String(n.text).slice(0, 140)) + (String(n.text).length > 140 ? '…' : ''),
        esc(n.at ? dayWords(localYMD(new Date(n.at))) : ''),
        n.kind === 'issue' && n.jobId && typeof jiOpenJob === 'function' ? "jiOpenJob('" + ordId(n.jobId) + "')" : 'openCrewNotes()')));
    }
    // Customers writing in about a booked or under-way job (inboxdesk.js):
    // a tap opens the email, drafts a reply when asked, or takes it off.
    if (isOwner() && window.YDInboxDesk) {
      any = true;
      YDInboxDesk.list().forEach(n => rows.push(line('📬', '<b>' + esc(n.jobName || 'A customer') + ' wrote</b>' +
          (n.draft ? ' · <span class="muted">reply drafted</span>' : ''),
        esc(n.subject || '') + (n.snippet ? ' — ' + esc(String(n.snippet).slice(0, 110)) : ''),
        esc(n.at ? dayWords(localYMD(new Date(n.at))) : ''), "ibOpen('" + safe(n.id) + "')")));
    }
    // The follow-up plan's calls for today (boards.js); its emails send themselves.
    const calls = window.YDBoards && YDBoards.chaseToDo && can('jobs', 'change') ? YDBoards.chaseToDo() : 0;
    if (calls) {
      any = true;
      rows.push(line('📞', '<b>' + calls + ' follow-up call' + (calls === 1 ? '' : 's') + '</b>',
        'Bids with no answer yet — the call is one tap on the Bids board', '', "homeBoard('bids')"));
    }
    // A pay day (paysheet.js): the sheet, from noon.
    if (window.YDPaySheet && YDPaySheet.dueToday()) {
      any = true;
      rows.push(line('📄', '<b>Pay day: the pay sheet</b>', 'Hours, wages and what is still owed', '', 'openPaySheet()'));
    }
    // Tax and filing dates coming up in the next 14 days (deadlines.js). One
    // due today, or late, is on My day already (a task on the calendar) --
    // until it is too late for My day to carry (remind.js CARRY_DAYS), when
    // it comes here, so a missed filing is never out of sight.
    if (isOwner() && window.YDDeadlines) {
      const carried = window.YDRemind && YDRemind.CARRY_DAYS ? YDRemind.CARRY_DAYS : 14;
      const longAgo = localYMD(new Date(Date.now() - carried * 86400000));
      YDDeadlines.soon().filter(x => x.due > today() || x.due < longAgo).forEach(x => {
        any = true;
        const late = x.due < today();
        rows.push(line(late ? '⚠️' : '📅', '<b>' + esc(x.name) + '</b>' + (late ? ' — not ticked off' : ''), esc(x.needs || ''),
          esc(late ? YDDeadlines.whenWords(x.due) : YDDeadlines.whenWords(x.due).replace(/^.* — in /, 'in ')), 'openDeadlines()'));
      });
    }
    // Posts that need him (socialposts.js): one held for his OK, one that
    // didn't go up. One line; a tap opens the Media tab. One ready for
    // Nextdoor isn't here at all: it waits at the top of Media, with a count
    // on the tab (Jonah, 9 Nov 2026: "not smack dab on my home page").
    if (isOwner() && window.YDPosts && YDPosts.needs) {
      const ps = YDPosts.needs().filter(p => p.status !== 'ready');
      if (ps.length) {
        any = true;
        const held = ps.filter(p => p.status === 'held').length;
        const bits = [held ? held + ' waiting for your OK' : '', ps.length - held ? (ps.length - held) + ' didn’t go up' : ''].filter(Boolean);
        rows.push(line('📣', '<b>' + ps.length + ' post' + (ps.length === 1 ? '' : 's') + ' need' + (ps.length === 1 ? 's' : '') +
          ' you</b>', esc(bits.join(' · ')), '', 'openPosts()'));
      }
    }
    // Neighbors asking for work (neighborasks.js, the post finder): one
    // line; a tap opens the list at the top of Media, a reply written for each.
    if (isOwner() && window.YDAsks && YDAsks.fresh) {
      const na = YDAsks.fresh();
      if (na.length) {
        any = true;
        const where = Object.keys(YDAsks.sites).filter(k => na.some(a => a.site === k)).map(k => YDAsks.sites[k].name).join(' · ');
        rows.push(line('🙋', '<b>' + na.length + ' neighbor' + (na.length === 1 ? '' : 's') + ' asking for work</b>',
          esc(where + ' — a reply is written for ' + (na.length === 1 ? 'it' : 'each')), '', 'openAsks()'));
      }
      // The finder stopped, or can't read a site: he'd never know otherwise.
      const trouble = YDAsks.trouble ? YDAsks.trouble() : '';
      if (trouble) {
        any = true;
        rows.push(line('⚠️', '<b>The post finder needs you</b>', esc(trouble), '', 'openAsks()'));
      }
    }
    // Snow requests waiting on a quote (snowlook.js): the properties to view,
    // in driving order, and the ones viewed but not quoted yet. A tap opens
    // the list on the Snow tab.
    if (window.YDSnowLook && YDSnowLook.counts) {
      const sl = YDSnowLook.counts();
      if (sl.look || sl.noAddress) {
        any = true;
        rows.push(line('📍', '<b>' + (sl.look ? sl.look + ' snow propert' + (sl.look === 1 ? 'y' : 'ies') + ' to view' : sl.noAddress + ' snow request' + (sl.noAddress === 1 ? '' : 's') + ' with no address') + '</b>',
          esc((sl.towns.length ? sl.towns.slice(0, 4).join(' · ') + ' — ' : '') + (sl.look ? 'in driving order' : 'add it once they say') +
            (sl.look && sl.noAddress ? ' · ' + sl.noAddress + ' with no address yet' : '')), '', 'openSnowLook()'));
      }
      if (sl.looked) {
        any = true;
        rows.push(line('🧾', '<b>' + sl.looked + ' snow propert' + (sl.looked === 1 ? 'y' : 'ies') + ' viewed — quote not sent</b>',
          'They come off once the quote is in QuickBooks', '', 'openSnowLook()'));
      }
    }
    // Google reviews with a reply written for them (reviews.js): one line,
    // a tap opens the list on Media.
    if (isOwner() && window.YDReviews && YDReviews.ready) {
      const rv = YDReviews.ready();
      if (rv.length) {
        any = true;
        const low = rv.filter(r => (r.stars || 0) <= 3).length;
        rows.push(line('⭐', '<b>' + rv.length + ' Google review' + (rv.length === 1 ? '' : 's') + ' to answer</b>',
          esc((low ? low + ' with 3 stars or fewer · ' : '') + 'a reply is written for ' + (rv.length === 1 ? 'it' : 'each')), '', 'openReviews()'));
      }
    }
    // A digging job starting within a week with no Diggers ticket yet
    // (digging.js): one tap opens the job.
    if (isOwner() && window.YDDigging && YDDigging.toFile) {
      YDDigging.toFile().forEach(x => {
        any = true;
        rows.push(line('🚧', '<b>File the Diggers ticket</b> · ' + esc(x.j.name || 'A job'),
          'First day ' + esc(dayWords(x.first)) + ' — Wisconsin wants it 3 working days ahead', '',
          typeof loadJob === 'function' ? "homeOpenJob('" + safe(x.j.id) + "')" : ''));
      });
    }
    // End-of-day reports in and not read yet (eod.js): a tap opens that one.
    if (isOwner() && window.YDEndOfDay && YDEndOfDay.unread) {
      any = true;
      YDEndOfDay.unread().forEach(r => rows.push(line('📋', '<b>' + esc(r.who) + '’s end of day</b>' +
          (r.day !== today() ? ' · ' + esc(dayWords(r.day)) : ''),
        esc(String(r.words).slice(0, 140)) + (String(r.words).length > 140 ? '…' : ''),
        esc(r.at ? new Date(r.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : ''),
        "openEodReports('" + safe(r.id) + "')")));
    }
    // A job whose every piece of work is ticked off (workdone.js): mark it
    // finished? Never done for him -- the Jobs board's card has the button
    // (which asks for the photos first).
    if (can('jobs', 'change') && window.YDWorkDone && YDWorkDone.allDone) {
      any = true;
      YDWorkDone.allDone().forEach(x => rows.push(line('✅', '<b>Everything on ' + esc(nameOf(x.j)) + ' is ticked</b>',
        'All ' + x.p.total + ' pieces of work done — mark it finished?', '', "homeBoard('jobs')")));
    }
    if (can('hours', 'change') && window.YDClock && YDClock.toDecide) {
      any = true;
      const t = YDClock.toDecide();
      if (t.shifts) rows.push(line('⏱️', '<b>' + plural(t.shifts, 'shift') + ' to look at</b>', 'Typed in by hand, or a very long day',
        '', "switchTab('clock')"));
      if (t.asks) rows.push(line('🙋', '<b>' + plural(t.asks, 'change') + ' the crew asked for</b>', 'Clock times or storm figures', '', "switchTab('clock')"));
    }
    // Receipts are sorted by whoever may change jobs (receipts.js): only
    // they are waited on.
    const rcTab = el('tabReceipts');
    if (can('jobs', 'change') && window.YDReceipts && rcTab && !rcTab.hidden) {
      any = true;
      const waiting = Object.values(YDReceipts.all() || {}).filter(r => r && window.YDStages.receipt(r).id === 'tosort');
      // The year's email pull (receipts.js `pulled`) on a quieter line of its
      // own: a year of old receipts is not this week's to-do.
      const open = waiting.filter(r => !r.pulled).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      const old = waiting.length - open.length;
      if (open.length) {
        const top = open.slice(0, 3).map(r => esc(r.vendor || 'Receipt') +
          (r.totalCents != null ? ' ' + fmtMoney((Number(r.totalCents) || 0) / 100) : '')).join(' · ');
        // Photos that could not go on their job by themselves say so first.
        const stuck = YDReceipts.needsYou ? open.filter(YDReceipts.needsYou).length : 0;
        rows.push(line('🧾', '<b>' + plural(open.length, 'receipt') + ' to sort</b>',
          (stuck ? '<b>' + stuck + ' need' + (stuck === 1 ? 's' : '') + ' you</b> · ' : '') + top + (open.length > 3 ? ' …' : ''), '',
          "switchTab('receipts')"));
      }
      if (old) rows.push(line('📥', '<b>' + plural(old, 'receipt') + ' from earlier this year</b>', 'From the email pull — put each on its job', '',
        "switchTab('receipts')"));
      // Vehicle receipts still without the odometer (receipts.js; Jonah,
      // 10 Nov 2026: "odometer needs to be entered").
      // Receipt photos that didn't reach QuickBooks after their tries, or
      // Claude turned away (Jonah, 15 Dec 2026: "100% of the receipts i
      // upload make it to quickbooks").
      const nq = YDReceipts.notInQb ? YDReceipts.notInQb() : 0;
      if (nq) rows.push(line('⚠️', '<b>' + plural(nq, 'receipt photo') + ' not in QuickBooks yet</b>',
        'Tap to see why and fix them', '', 'rcOpenNotInQb()'));
      // The books check's items not ticked off yet (booksaudit.js).
      const ba = window.YDBooksAudit ? YDBooksAudit.left() : 0;
      if (ba) rows.push(line('🔎', '<b>' + plural(ba, 'big thing') + ' from the books check to go over</b>',
        'Fix what you can; the rest are questions for your accountant', '', 'openBooksAudit()'));
      const odo = YDReceipts.odometerNeeded ? YDReceipts.odometerNeeded() : 0;
      if (odo) rows.push(line('🚚', '<b>' + plural(odo, 'vehicle receipt') + ' need' + (odo === 1 ? 's' : '') + ' the odometer</b>',
        'Type what the odometer said — at the top of Receipts', '', "switchTab('receipts')"));
      // Bills the email reader found not paid yet (receipts.js payHtml) --
      // not the year's pull, most of which were paid long ago. Late first.
      const bills = (YDReceipts.toPay ? YDReceipts.toPay() : []).filter(r => r && !r.pulled);
      if (bills.length) {
        const st = r => window.YDStages.receipt(r);
        const late = bills.filter(r => st(r).late).length;
        const top = bills.slice().sort((a, b) => (st(b).late - st(a).late) || String(st(a).due || '9').localeCompare(String(st(b).due || '9')))
          .slice(0, 3).map(r => esc(r.vendor || 'Bill') + ' ' + fmtMoney((Number(r.totalCents) || 0) / 100) +
            (st(r).due ? ' due ' + esc(fmtDateMD(st(r).due)) : '')).join(' · ');
        rows.push(line('💸', '<b>' + plural(bills.length, 'invoice') + ' to pay</b>',
          (late ? '<b>' + late + ' late</b> · ' : '') + top + (bills.length > 3 ? ' …' : ''), '', "YDMoney.show('pay')"));
      }
    }
    // Prices a receipt said differently (supplies.js Prices to check): only
    // whoever may change the price list is waited on.
    if (can('supplies', 'change') && window.YDSupplies && YDSupplies.catalog) {
      const checks = Object.values(YDSupplies.catalog().prices || {}).filter(p => p && p.check).length;
      if (checks) {
        any = true;
        rows.push(line('💲', '<b>' + plural(checks, 'price') + ' to check</b>', 'A receipt or a store’s site said a different price than the price list', '',
          'homePrices()'));
      }
    }
    // Subcontractor bills no client could be told from (subs.js) -- the
    // owner's, who alone has the subcontractors.
    if (isOwner() && window.YDSubs && YDSubs.toMatch) {
      any = true;
      const subs = YDSubs.toMatch(), n = subs.reduce((t, x) => t + x.n, 0);
      if (n) rows.push(line('🤝', '<b>' + plural(n, 'subcontractor bill') + ' to match to a client</b>',
        subs.map(x => esc(x.name) + ' · ' + x.n).join(' · '), '', "openSubBills('" + safe(subs[0].id) + "')"));
    }
    // Thank-yous for jobs paid off that are held (thanks.js): his review
    // link to add, or a job with no email to send it to -- the owner's.
    if (isOwner() && window.YDThanks && YDThanks.homeRows) {
      any = true;
      YDThanks.homeRows(jobs()).forEach(r => rows.push(line(r.icon, r.main, r.small, '', r.call)));
    }
    // Invoices to chase (invoices.js): a reminder due, one never emailed,
    // or past its reminders -- for whoever may send them.
    // His own bills due within a few days or late (monthlybills.js).
    const bills = window.YDMonthlyBills ? YDMonthlyBills.due() : [];
    if (bills.length) {
      any = true;
      rows.push(line('📅', '<b>' + plural(bills.length, 'bill') + ' due</b> · ' +
        fmtMoney(bills.reduce((t, b) => t + (b.cents || 0), 0) / 100),
        bills.slice(0, 3).map(b => esc(b.name)).join(' · ') + (bills.length > 3 ? ' …' : ''), '', 'openMonthlyBills()'));
    }
    // Bill day (snowbills.js): every other week, one bill per snow customer.
    const snowDue = window.YDSnowBills && YDSnowBills.due ? YDSnowBills.due() : null;
    if (snowDue) {
      any = true;
      if (snowDue.n || snowDue.waiting) {
        rows.push(line('🧾', snowDue.n ? '<b>' + plural(snowDue.n, 'snow bill') + ' to send</b> · ' + fmtMoney(snowDue.cents / 100)
            : '<b>Snow bills waiting</b>',
          'Visits through ' + esc(snowDue.throughWords) + (snowDue.n ? ' — one tap sends them, emailed from QuickBooks' : '') +
            (snowDue.waiting ? ' · ' + plural(snowDue.waiting, 'customer') + ' not matched to QuickBooks yet' : ''), '', 'openSnowBills()'));
      }
      snowDue.site.forEach(x => rows.push(line('🧾', '<b>' + esc(x.name) + '</b> · ' + plural(x.n, 'visit') + ' to bill',
        'On ' + esc(x.where || 'their own website') + ' — not QuickBooks', '', 'openSnowBills()')));
    }
    if (can('billing', 'change') && window.YDInvoices && YDInvoices.toDo) {
      any = true;
      const due = YDInvoices.toDo();
      if (due.length) {
        const owed = due.reduce((t, x) => t + (Number(x.inv.balance) || 0), 0);
        const top = due.slice(0, 3).map(x => esc(x.inv.customerName || 'A customer') + ' ' + fmtMoney(x.inv.balance)).join(' · ');
        rows.push(line('💵', '<b>' + plural(due.length, 'invoice') + ' to chase</b> · ' + fmtMoney(owed),
          top + (due.length > 3 ? ' …' : ''), '', 'openInvoices()'));
      }
      // 120 days since the last work and still owed: decide about a lien,
      // with the lawyer (invoices.js, functions/lienclock.py).
      (YDInvoices.lienToDecide ? YDInvoices.lienToDecide() : []).forEach(x => rows.push(line('⚖️',
        '<b>Decide about a lien</b> · ' + esc(x.inv.customerName || 'A customer') + ' ' + fmtMoney(x.inv.balance),
        x.l.days + ' days since the last work — notice by ' + esc(new Date(x.l.noticeBy + 'T12:00:00')
          .toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) + '. Talk to your lawyer first.', '', 'openInvoices()')));
    }
    if (!any) return '';
    return card('waiting', '📥 Waiting on you', rows.length || '', null,
      rows.length ? capped('wait', rows) : empty('Nothing waiting on you.'), rows.length > 0);
  }

  // Machines that want a look, for whoever sees Equipment.
  function equipmentHtml() {
    if (!signedIn() || !can('equipment', 'see') || !window.YDEquipment || !YDEquipment.needs) return '';
    const list = YDEquipment.needs();
    const down = list.filter(x => x.issue && x.issue.urgency === 'down').length;
    const rows = list.map(x => line(x.issue ? '🔧' : '🛢️', '<b>' + esc(x.name) + '</b>' +
        (x.issue ? ' <span class="hm-chip" style="' + '--c:' + colour(x.issue.color) + (typeof inkOn === 'function' ? ';color:' + inkOn(colour(x.issue.color)) : '') + '">' + esc(x.issue.label) + '</span>' : ''),
      (x.issue ? esc(x.issue.what) + (x.issue.more > 0 ? ' · +' + x.issue.more + ' more' : '') : '') +
        (x.due.state === 'overdue' || x.due.state === 'soon'
          ? (x.issue ? ' · ' : '') + '<span class="hm-due ' + x.due.state + '">Service ' + esc(x.due.text) + '</span>' : ''),
      '', "homeMachine('" + safe(x.id) + "')"));
    return card('equipment', '🚜 Equipment', down ? down + ' out of service' : list.length || '', ['Equipment', "switchTab('equipment')"],
      rows.length ? capped('eq', rows) : empty('Every machine is good to go.'), down > 0);
  }

  // The crew's own jobs (their Jobs tab's list), with the next day each is
  // on and whether they are on it today.
  function crewJobsHtml(d) {
    if (!signedIn() || (seesJobs() && !isCrewLead()) || !window.YDCrewJobs || !YDCrewJobs.list) return '';
    const list = YDCrewJobs.list();
    const next = window.YDCalendar && YDCalendar.nextForJobs ? YDCalendar.nextForJobs(60) : {};
    const mineToday = {};
    // On it by name -- not a crew day nobody is on yet (anyone's: openCrew).
    if (d && d !== 'loading') d.mineTimed.concat(d.mineAny).forEach(x => { if (x.o && x.o.ev && x.o.ev.jobId && !openCrew(x)) mineToday[x.o.ev.jobId] = 1; });
    const rows = list.map(j => {
      const n = next[j.id];
      // Booked ones in line, as Jonah has them (crewjobs.js): "2nd".
      const place = j.status !== 'inprogress' && j.line && j.line.place > 0 && window.YDJobLine
        ? '<span class="bd-place" title="Place in line">' + YDJobLine.nth(j.line.place) + '</span> ' : '';
      return '<button class="hm-job" onclick="openCrewJob(\'' + safe(j.id) + '\')">' +
        '<span class="hm-job-m">' + place + '<b>' + esc(j.name || 'Job') + '</b>' + (j.est ? ' <span class="job-num">#' + esc(j.est) + '</span>' : '') +
          (j.what ? '<small class="hm-job-what">' + esc(j.what) + '</small>' : '') +
          '<small>' + esc([j.address, j.city].filter(Boolean).join(', ')) + '</small>' +
          (j.today === 'clock' ? '<small class="hm-when you">⏱ You’re on the clock here</small>'
            : mineToday[j.id] || j.today === 'mine' ? '<small class="hm-when you">👷 You’re on it today</small>'
            : n ? '<small class="hm-when">📅 ' + esc(dayWords(n.day)) + (n.time ? ' · ' + esc(n.time) : '') + '</small>' : '') +
          (YDCrewJobs.progressHtml ? YDCrewJobs.progressHtml(j) : '') +
        '</span><span class="hm-job-r"><span class="cj-status">' + (j.status === 'inprogress' ? 'In progress' : 'Booked') + '</span></span></button>';
    });
    return card('cjobs', '🧰 Jobs', list.length || '', ['Jobs', "switchTab('crewjobs')"],
      rows.length ? capped('cjobs', rows) : empty('No booked jobs right now.'));
  }

  // ------------------------------------------------------------ drawing

  function html() {
    const a = window.YDAuth;
    if (!a || (a.mode === 'cloud' && !a.user)) return '<p class="empty-msg">Loading…</p>';
    drawn = {};
    const all = seesJobs() ? jobs() : [];
    const d = dayData();
    const crewish = signedIn() && !seesJobs();
    // What is waiting on the owner first, under the figures -- notes from
    // the crew, hours to look at, receipts -- then his day, the crew's, and
    // the work and the money. The crew: their clock, their day, the rest of
    // the crew, their jobs.
    const top = greetingHtml() + actionsHtml() + stormHtml() + stormWatchHtml() + statsHtml(all);
    // The owner's day is the whole width, near the top (ownerDayHtml: his set
    // times, out and office lists in three columns, 10 Nov 2026). Under the
    // figures, the rest flow in columns: Waiting on you first, then his clock
    // and end of day, then the notes -- four notes are a whole screen on a
    // phone, and they are for sorting later, when he's home (review of 4 Nov
    // 2026) -- then the crew's day, the money and the machines.
    if (!crewish && isOwner()) {
      // First of all when the calendar has something for today (Jonah, 31 Dec
      // 2026: "schedule things on calendar appear at top of homepage if
      // theyre for the current day"); with nothing but what is left from
      // earlier days, below the bids and jobs as before.
      const day = ownerDayHtml(d);
      const isToday = !!d && d !== 'loading' && [d.mineTimed, d.mineAny].some(l => l.some(x => !x.done));
      return greetingHtml() + actionsHtml() + (isToday ? day : '') + stormHtml() + stormWatchHtml() + bidsNowHtml(all) + jobsHtml(all, true) +
        (isToday ? '' : day) + statsHtml(all) +
        '<div class="hm-grid">' + [waitingHtml(), clockHtml(), eodHtml(), notesHtml(), crewDayHtml(d), invoiceHtml(all), bidsHtml(all, true), equipmentHtml()]
          .filter(Boolean).join('') + '</div>';
    }
    const cards = crewish
      ? [clockHtml(), eodHtml(), myDayHtml(d), crewDayHtml(d), crewJobsHtml(d), waitingHtml(), equipmentHtml()]
      : [waitingHtml(), clockHtml(), eodHtml(), myDayHtml(d), notesHtml(), crewDayHtml(d), jobsHtml(all), invoiceHtml(all), bidsHtml(all), equipmentHtml()];
    // A crew lead clocks in every day: the clock above the office's figures,
    // not under them. Their jobs are the crew's list (the office's until
    // that has come in).
    if (isCrewLead()) {
      const crewJobs = window.YDCrewJobs && YDCrewJobs.list().length ? crewJobsHtml(d) : jobsHtml(all);
      return greetingHtml() + actionsHtml() + stormHtml() + stormWatchHtml() +
        '<div class="hm-grid hm-lead-clock">' + [clockHtml(), eodHtml()].filter(Boolean).join('') + '</div>' + statsHtml(all) +
        '<div class="hm-grid">' + [waitingHtml(), myDayHtml(d), notesHtml(), crewDayHtml(d), crewJobs, invoiceHtml(all), bidsHtml(all), equipmentHtml()]
          .filter(Boolean).join('') + '</div>';
    }
    return top + '<div class="hm-grid">' + cards.filter(Boolean).join('') + '</div>';
  }

  function render() {
    const wrap = el('homeWrap');
    if (!wrap) return;
    clearTimeout(soonTimer); soonTimer = 0;
    let out;
    try { out = html(); } catch (e) {
      // One module not ready (or a bad record) must not leave Home blank:
      // say so -- and the fault is thrown again on its own, outside the
      // draw, so the Problems screen (problems.js) still hears of it.
      console.error('[home] could not draw', e);
      setTimeout(() => { throw e; }, 0);
      out = '<p class="empty-msg">Home could not be drawn just now — the tabs below still work.</p>';
    }
    // Drawn again only when something on it changed: the clock and every
    // other screen tell Home of changes it does not show, and replacing the
    // page under a thumb loses the tap.
    if (out !== lastHtml || !wrap.firstChild) {
      // A note half typed (notesHtml) is kept through the redraw, with the
      // cursor where it was.
      const nb = el('hmNoteBox');
      const typed = nb ? { v: nb.value, focus: document.activeElement === nb, at: nb.selectionStart } : null;
      wrap.innerHTML = out; lastHtml = out;
      const again = typed && el('hmNoteBox');
      if (again && typed.v) again.value = typed.v;
      if (again && typed.focus) { again.focus(); try { again.setSelectionRange(typed.at, typed.at); } catch (e) {} }
    }
    manageTicker();
    // Notes Claude hasn't read yet are sent to it (jot.js; Jonah, 30 Nov
    // 2026: "claude ... learning from the tasks i quick write ... so it can
    // be sorting them"). It does nothing when there are none.
    if (window.YDJot && YDJot.askClaude) YDJot.askClaude(sortOpen).then(() => {}, e => console.warn('[home] notes not sent to Claude', e));
  }
  // Many changes arrive together (a whole calendar, every card on a board):
  // one draw for the lot, and none at all while Home is not on screen --
  // switchTab draws it on arrival.
  function soon() {
    if (!showing() || soonTimer) return;
    soonTimer = setTimeout(() => { soonTimer = 0; if (showing()) render(); }, 80);
  }
  // Running times and "today" move on by themselves: once a minute while
  // Home is in front.
  function manageTicker() {
    const want = showing() && !document.hidden;
    if (want && !ticker) ticker = setInterval(() => { if (showing() && !document.hidden) render(); else manageTicker(); }, 60000);
    if (!want && ticker) { clearInterval(ticker); ticker = 0; }
  }

  // ------------------------------------------------------------- taps

  window.homeOpen = function (k) {
    const o = drawn[k];
    if (o && window.YDCalendar && YDCalendar.open) YDCalendar.open(o);
  };
  window.homeTick = function (k, on) {
    const o = drawn[k];
    const ok = !!(o && window.YDCalendar && YDCalendar.tick && YDCalendar.tick(o, on));
    // It leaves Home, so it has to be easy to bring back. A card's Undo is the
    // board's own, to the column it came from (YDBoards.setDone).
    if (ok && on && o.auto !== 'card' && o.auto !== 'recurring' && typeof showUndo === 'function') {
      const t = String(o.title || 'That').trim();
      showUndo('“' + (t.length > 40 ? t.slice(0, 38) + '…' : t) + '” done', () => {
        YDCalendar.tick(o, false);
        lastHtml = '';
        render();
      }, 9000);
    }
    // Drawn again even when nothing changed: a tick that was refused must
    // not stay looking ticked.
    lastHtml = '';
    render();
  };
  window.homeForClaude = async function (k) {
    const o = drawn[k];
    if (!o || !window.YDBoards || !YDBoards.forClaude) return;
    const got = await ydForm(YDBoards.tonightAsk(), [{ id: 'note', label: 'Your note to Claude', value: '', multiline: true, rows: 4 }],
      { title: String(o.title || 'For Claude'), ok: 'Set for Claude' });
    if (!got) return;
    showToast(YDBoards.forClaude(o, got.note) ? 'Set \u2014 Claude does it tonight' : 'Claude can\u2019t take this one');
    lastHtml = '';
    render();
  };
  // The card, where Claude's answer is (a calendar to-do's own window has none).
  window.homeClaudeOpen = function (k) {
    const o = drawn[k];
    if (o && window.YDBoards && YDBoards.openClaudeCard) YDBoards.openClaudeCard(o);
  };
  window.homeClaudeBack = function (k) {
    const o = drawn[k];
    if (o && window.YDBoards && YDBoards.takeBackFromClaude(o)) showToast('Taken back \u2014 Claude leaves it');
    lastHtml = '';
    render();
  };
  window.homeMore = function (key) { expanded[key] = !expanded[key]; render(); };
  window.homeGo = function (id) {
    if (id === 'invoices' && window.openInvoices) { openInvoices(); return; }
    // A crew lead's jobs are the crew's list (html).
    const c = el('hm-' + id) || (id === 'jobs' ? el('hm-cjobs') : null);
    if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  // The list itself, not the top of Supplies (Jonah, 4 Nov 2026: it "just
  // takes me to the supplies that need to be orderd for jobs page"): Orders
  // to place sit above it, and it is folded.
  window.homePrices = function () {
    switchTab('supplies');
    if (window.YDSupplies && YDSupplies.showChecks) YDSupplies.showChecks();
  };
  window.homeBoard = function (id) {
    switchTab('boards');
    if (id === 'bids' && window.YDBoards && YDBoards.openBids) YDBoards.openBids();
    else if (window.showBoard) showBoard(id);
  };
  // A job, on the Job tab -- the same way the calendar and the boards open
  // one: the job already in the form is just shown (loading it again would
  // throw away what is typed and not yet saved).
  window.homeOpenJob = async function (id) {
    if (typeof currentJobId !== 'undefined' && currentJobId === id) { switchTab('job'); return; }
    if (!(await ydLeaveUnsavedJob())) return;
    if (typeof loadJob === 'function') loadJob(id);
  };
  window.homeMachine = function (id) {
    switchTab('equipment');
    if (window.openEquipment) openEquipment(id);
  };
  window.homeClockIn = function () {
    switchTab('clock');
    if (window.openJobPicker) openJobPicker();
  };
  // Clock out, or back in from a break, by the clock's own buttons
  // (timeclock.js) -- then Home at once: the clock only tells the other
  // screens when the database answers, which with no signal is later.
  window.homeClock = function (what, id) {
    if (['clockOut', 'backFromBreak', 'takeBreak', 'undoClockOut'].indexOf(what) === -1 || typeof window[what] !== 'function') return;
    window[what](id);
    // Back from a break to a storm that has finished or a job that has gone:
    // the clock asks what instead, on its own tab.
    if (what === 'backFromBreak' && window.YDClock && YDClock.mine && !YDClock.mine().shift) { switchTab('clock'); return; }
    if (showing()) render();
  };
  // The storm's stop to see to next, on the Snow tab: scrolled to and
  // lit up for a moment. The Snow tab does it itself where it can
  // (storm.js focusStop: it also opens a folded stop); otherwise it is
  // found by the id storm.js gives each stop (stop-<its id>) -- looked for
  // a few times, as the Snow tab may still be drawing it.
  window.homeStop = function (id) {
    if (id && window.YDStorm && YDStorm.focusStop && YDStorm.focusStop(id) !== false) return;
    if (typeof switchTab === 'function') switchTab('snow');
    if (!id) return;
    const find = tries => {
      const n = document.getElementById('stop-' + safe(id));
      if (n) {
        if (n.scrollIntoView) n.scrollIntoView({ block: 'center', behavior: 'smooth' });
        n.classList.add('hm-flash');
        setTimeout(() => n.classList.remove('hm-flash'), 1800);
      } else if (tries > 0) setTimeout(() => find(tries - 1), 150);
    };
    setTimeout(() => find(8), 60);
  };
  // On the storm's clock in one tap (the clock's own clock-in, so it is
  // the same shift the Clock tab would start).
  window.homeStormIn = function () {
    const s = window.YDStorm && YDStorm.current();
    if (!window.YDStages.stormOpen(s) || typeof window.clockInTo !== 'function') return;
    window.clockInTo('storm', s.id);
    if (showing()) render();
  };
  // Start storm from the storm watch card: on the Snow tab, the storm's own
  // start form (storm.js startStorm checks who may).
  window.homeWatchStart = function () {
    if (typeof switchTab === 'function') switchTab('snow');
    if (typeof window.startStorm === 'function') window.startStorm();
  };
  window.homeAddEntry = function () {
    if (window.calAdd) calAdd(today());
  };
  // The week's weather drops down under the header, which is at the top of
  // the page: scrolled there, so it is not opened out of sight.
  window.homeWeather = function () {
    const p = el('wxPanel');
    if (p && p.hidden && window.toggleWeek) toggleWeek();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  window.YDHome = { render: render };

  // ------------------------------------------------------------ wiring

  // Looked at again a few times while everything is first arriving. Each
  // screen says when it changes, but at start-up a calendar's entries can
  // land in the same moment as the draw that was waiting for them (My day
  // here showed fewer than the Calendar until the next minute's redraw);
  // drawn again only if something on it is different.
  let warmTimers = [];
  function warmUp() {
    warmTimers.forEach(clearTimeout);
    warmTimers = [1500, 4000, 9000, 15000].map(ms => setTimeout(() => { if (showing()) render(); }, ms));
  }

  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    if (a.user && !authAt) { authAt = Date.now(); warmUp(); }
    if (!a.user) authAt = 0;
    lastHtml = '';
    if (showing()) render();
  });
  ['yd-jobs-changed', 'yd-jobs-restored', 'yd-calendar-changed', 'yd-cards-changed', 'yd-boards-changed', 'yd-boards-ready',
   'yd-clock-changed', 'yd-requests', 'yd-receipts', 'yd-remind-me', 'yd-equipment-changed', 'yd-crew-notes',
   'yd-crew-jobs', 'yd-storm-changed', 'yd-forecast', 'yd-paysheet', 'yd-outreach', 'yd-invoices', 'yd-subs', 'yd-eod', 'yd-workdone', 'yd-thanks', 'yd-inbox', 'yd-stormwatch', 'yd-deadlines', 'yd-dig-tickets', 'yd-social', 'yd-bills', 'yd-asks', 'yd-reviews', 'yd-snow-look'].forEach(name => document.addEventListener(name, soon));
  // Back to the app after a while: the day may have turned over.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && showing()) render(); else manageTicker(); });

  function boot() { if (showing()) render(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

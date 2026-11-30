/* The website's weekly report, in Media → Website (owner only).

   Jonah, 9 Nov 2026: "i want you tracking analytics for the website and using
   them for us to continually increase the website. I want weekly reports on
   keywords and stuff so we can constantly be improving SEO."

   The server works the report out every Monday after 7 am
   (functions/seoweekly.py) and keeps it in seoReports/{last day of the week};
   settings/seoWeekly lists the weeks and what was sent to Claude. This file
   only reads and draws them: the week's numbers, what to change next with
   Have Claude do it on each, the searches, kinds of work, towns and pages,
   Google Analytics once it is hooked up, and where each website form came
   from. socialposts.js draws the Media tab and calls html() for the view. */
(function () {
  'use strict';
  const isOwner = () => !!(window.YDAuth && window.YDAuth.isOwner && window.YDAuth.user);
  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  let state = null;          // settings/seoWeekly
  const reports = {};        // week's last day -> report
  let pick = '';             // the week shown ('' = the newest)
  let busy = '';
  let asked = 0;             // when the server was last read (READ_AGAIN_MS)
  const READ_AGAIN_MS = 10 * 60000;
  const ROWS_FIRST = 10;     // searches shown before "Show all"
  let allSearches = false;

  function changed() { document.dispatchEvent(new CustomEvent('yd-site-report')); }

  async function load(force) {
    if (!isOwner() || !window.YDDb) return;
    if (!force && state && Date.now() - asked < READ_AGAIN_MS) return;
    asked = Date.now();
    try { state = (await window.YDDb.get('settings', 'seoWeekly')) || {}; }
    catch (err) { if (!state) state = {}; }
    const week = shownWeek();
    if (week && (force || !reports[week])) {
      try { reports[week] = (await window.YDDb.get('seoReports', week)) || null; } catch (err) { /* drawn as not read */ }
    }
    changed();
  }
  const weeks = () => (state && Array.isArray(state.weeks) ? state.weeks : []);
  const shownWeek = () => (pick && weeks().indexOf(pick) !== -1 ? pick : weeks()[0] || '');
  const report = () => reports[shownWeek()] || null;

  // ------------------------------------------------------------ words

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const place = p => (p == null ? '—' : '#' + Math.round(p));
  function was(now, before, lowerBetter) {
    if (before == null || now == null || now === before) return '';
    const up = now > before;
    const good = lowerBetter ? !up : up;
    return ' <span class="sr-move ' + (good ? 'good' : 'bad') + '" title="Last week ' + e(String(before)) + '">' +
      (up ? '▲' : '▼') + '</span>';
  }
  function shortDay(day) {
    const d = new Date(day + 'T12:00:00');
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  // The view button's small line.
  function words() {
    load();      // the button reads the report on a phone before the view is ever opened
    const r = report();
    if (!r) return state && state.error ? 'Couldn’t be worked out' : 'Comes Mondays';
    const t = r.total || {};
    return plural(t.clicks || 0, 'click') + ' · ' + (r.words || '');
  }

  // ------------------------------------------------------------ drawing

  function tile(label, value, before, lowerBetter, show) {
    return '<div class="sr-tile"><small>' + e(label) + '</small><b>' + (show || e(String(value))) +
      was(value, before, lowerBetter) + '</b><span>' +
      (before == null ? '&nbsp;' : 'Last week ' + e(lowerBetter ? place(before) : String(before))) + '</span></div>';
  }

  function ideaHtml(i, week) {
    const sent = ((state && state.sent) || {})[i.id];
    return '<div class="sr-idea"><b>' + e(i.title) + '</b><p>' + e(i.why) + '</p>' +
      (sent ? '<span class="sr-sent">✓ On the wish board for Claude' + (sent.at ? ', ' + e(shortDay(sent.at.slice(0, 10))) : '') + '</span>'
        : '<button type="button" class="btn btn-secondary sr-claude" onclick="srIdea(\'' + e(week) + '\',\'' + e(i.id) +
          '\')">🤖 Have Claude do it</button>') + '</div>';
  }

  function rows(list, line) {
    return '<div class="sr-rows">' + list.map(line).join('') + '</div>';
  }
  const stat = (x, posOnly) => plural(x.clicks || 0, 'click') + was(x.clicks, x.lastClicks) + ' · shown ' +
    (x.impressions || 0) + was(x.impressions, x.lastImpressions) + (posOnly === false ? '' : ' · ' + place(x.position) +
    was(x.position, x.lastPosition, true));

  function searchesHtml(r) {
    const q = r.queries || [];
    if (!q.length) return '<p class="empty-msg">Google showed no searches for the site this week.</p>';
    const shown = allSearches ? q : q.slice(0, ROWS_FIRST);
    return rows(shown, x => '<div class="sr-row"><b>' + e(x.q) +
      (x.new ? ' <span class="sr-tag new">New</span>' : '') + (x.ours ? ' <span class="sr-tag">Our name</span>' : '') +
      '</b><span>' + stat(x) + '</span></div>') +
      (q.length > ROWS_FIRST && !allSearches ? '<button type="button" class="link-btn" onclick="srAllSearches()">Show all ' +
        q.length + '</button>' : '');
  }

  function groupHtml(list) {
    return rows(list, x => '<div class="sr-row"><b>' + e(x.name) + '</b><span>' + stat(x) + '</span></div>');
  }

  function analyticsHtml(a) {
    if (!a) return '';
    if (a.error) {
      return '<p class="sr-note">' + (a.off
        ? 'Not hooked up yet. Two switches in Google turn it on; they’re on your to-do list. Until then the rest of the report still comes.'
        : 'Couldn’t be read this week. It tries again next Monday.') + '</p>';
    }
    const acts = (a.actions || []).map(x => '<div class="sr-row"><b>' + e(x.words.charAt(0).toUpperCase() + x.words.slice(1)) +
      '</b><span>' + x.count + (x.pages && x.pages.length ? ' · ' + x.pages.map(p => e(p.page) + ' ' + p.count).join(', ') : '') +
      '</span></div>').join('');
    return '<div class="sr-tiles">' +
      tile('People', a.visitors || 0, a.lastVisitors) + tile('Visits', a.visits || 0, a.lastVisits) +
      tile('Pages viewed', a.views || 0, a.lastViews) + '</div>' +
      (acts ? '<h4 class="sr-h">What they did</h4><div class="sr-rows">' + acts + '</div>' : '') +
      (a.channels && a.channels.length ? '<h4 class="sr-h">How they came</h4>' + rows(a.channels, x =>
        '<div class="sr-row"><b>' + e(x.name || 'Other') + '</b><span>' + plural(x.visits || 0, 'visit') + '</span></div>') : '') +
      (a.landing && a.landing.length ? '<h4 class="sr-h">Pages they landed on</h4>' + rows(a.landing, x =>
        '<div class="sr-row"><b>' + e(x.page) + '</b><span>' + plural(x.visits || 0, 'visit') + '</span></div>') : '');
  }

  function leadsHtml(l) {
    if (!l || l.error) return '<p class="sr-note">Couldn’t be counted this week.</p>';
    const forms = l.forms || [];
    return '<p>' + plural(l.website || 0, 'new lead') + ' from the website form, ' +
      plural(l.google || 0, 'Google Ads request') + '.</p>' +
      (forms.length ? rows(forms, f => '<div class="sr-row"><b>' + e(shortDay(f.day)) + (f.known ? ' · already a customer' : '') +
        '</b><span>' + e(f.source || 'Not known') + (f.landing ? ' → ' + e(f.landing) : '') +
        (f.campaign ? ' · ' + e(f.campaign) : '') + '</span></div>') : '');
  }

  function weekHtml() {
    if (!isOwner()) return '';
    load();
    const r = report();
    const week = shownWeek();
    const top = (busy ? '<div class="sp-busy">⏳ ' + e(busy) + '</div>' : '') +
      (state && state.error && (!r || (state.errorAt || '') > (r.at || ''))
        ? '<p class="sr-note bad">The last try at the report failed: ' + e(state.error) + '</p>' : '');
    if (!state) return top + '<p class="empty-msg">Loading…</p>';
    if (!r) {
      return top + '<p>The first report comes Monday after 7 am, emailed to you and here: the searches that found the ' +
        'website, where it shows on Google, the week’s leads and what to change next.</p>' +
        '<button type="button" class="btn btn-secondary" onclick="srRunNow()">Work it out now</button>';
    }
    const t = r.total || {}, l = r.totalLast || {};
    const picker = weeks().length > 1 ? '<label class="sr-pick">Week <select onchange="srWeek(this.value)">' +
      weeks().map(w => '<option value="' + e(w) + '"' + (w === week ? ' selected' : '') + '>' +
        e(reports[w] ? reports[w].words : shortDay(w).replace(/^\w+, /, 'to ')) + '</option>').join('') +
      '</select></label>' : '';
    const ideas = r.ideas || [];
    const ix = r.index || {};
    const ours = r.ours || {};
    return top +
      '<div class="sr-head"><span>Google search, <b>' + e(r.words || '') + '</b></span>' + picker + '</div>' +
      '<div class="sr-tiles">' +
        tile('Clicks from Google', t.clicks || 0, l.clicks) +
        tile('Times shown', t.impressions || 0, l.impressions) +
        tile('Average place', t.position, l.position, true, e(place(t.position))) +
        tile('New website leads', (r.leads || {}).website || 0, null) +
      '</div>' +
      '<p class="sr-note">' + (ours.clicks ? plural(ours.clicks, 'click') + ' of them came from people searching our name. ' : '') +
        (ix.pages ? ix.on + ' of ' + ix.pages + ' pages are on Google.' : '') + '</p>' +
      '<h4 class="sr-h">What to change next</h4>' +
      (ideas.length ? ideas.map(i => ideaHtml(i, week)).join('') +
        '<p class="sr-note">Claude makes the change on a copy of the site and writes on the card what changed; the next reports show whether it moved.</p>'
        : '<p class="sr-note">Nothing with enough searches behind it this week. Ideas come once a search has been shown a few dozen times.</p>') +
      '<h4 class="sr-h">Searches that found us</h4>' + searchesHtml(r) +
      ((r.services || []).length ? '<h4 class="sr-h">Kinds of work people searched</h4>' + groupHtml(r.services) : '') +
      ((r.towns || []).length ? '<h4 class="sr-h">Towns people searched</h4>' + groupHtml(r.towns) : '') +
      ((r.pages || []).length ? '<h4 class="sr-h">Pages Google sent people to</h4>' + rows(r.pages, x =>
        '<div class="sr-row"><b>' + e(x.page) + '</b><span>' + stat(x) + '</span></div>') : '') +
      '<h4 class="sr-h">Leads this week</h4>' + leadsHtml(r.leads) +
      '<h4 class="sr-h">Visitors (Google Analytics)</h4>' + analyticsHtml(r.analytics) +
      '<p class="sr-foot">Worked out ' + e(new Date(r.at).toLocaleString()) + '. Google counts searches two or three days behind, ' +
        'so a week ends a few days before the report. <button type="button" class="link-btn" onclick="srRunNow()">Work it out again now</button></p>';
  }

  // ------------------------------------------------------------ trends

  // Jonah, 27 Nov 2026: "do our analytics for the site also check for which
  // days of the week and other important trends we can exploit to improve
  // traffic?", then "Yes, build it". The server works them out once a month
  // (functions/seotrends.py) into settings/seoTrends: days of the week, hours,
  // phone or computer and month by month, each with a test of whether the
  // difference is real or within chance. This draws them and says, in words,
  // only what the test bears out.
  let trends = null;         // settings/seoTrends
  let trendsAsked = 0;
  let mode = 'week';         // 'week' | 'trends' | 'ads' (his Google ad, adsreport.js)
  try { const m = localStorage.getItem('ydjobhub_siteMode'); if (m === 'trends' || m === 'ads') mode = m; } catch (err) { /* stays the week */ }
  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const SEASON_FULL = 10;    // months of a kind of work's searches before its busiest month reads as its season

  async function loadTrends(force) {
    if (!isOwner() || !window.YDDb) return;
    if (!force && trends && Date.now() - trendsAsked < READ_AGAIN_MS) return;
    trendsAsked = Date.now();
    try { trends = (await window.YDDb.get('settings', 'seoTrends')) || {}; }
    catch (err) { if (!trends) trends = {}; }
    changed();
  }

  const one = x => (x >= 10 ? Math.round(x).toLocaleString() : (Math.round(x * 10) / 10).toLocaleString());
  const per100 = (hits, tries) => (tries ? one(hits / tries * 100) : '0');
  const clicksPer100 = (hits, tries) => { const p = per100(hits, tries); return p + (p === '1' ? ' click' : ' clicks'); };
  // An average said with the right word: "1 click", "1.4 clicks".
  const avg = (x, unit) => one(x) + ' ' + (one(x) === '1' ? unit : unit + 's');
  const monthWords = (m, withYear) => {
    const d = new Date(m + '-15T12:00:00');
    return isNaN(d) ? m : d.toLocaleDateString(undefined, withYear ? { month: 'short', year: 'numeric' } : { month: 'long' });
  };
  const monthBefore = m => {
    const d = new Date(m + '-15T12:00:00');
    d.setMonth(d.getMonth() - 1);
    return d.toLocaleDateString(undefined, { month: 'long' });
  };
  const roughly = n => (n > 20 ? Math.ceil(n / 10) * 10 : n);
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const folds = {};          // the folded parts he opened, kept through redraws

  // What a test says, in plain words. names: each row's name ("Mondays",
  // "6–9 pm"); say.hi / say.lo turn names into a sentence part; say.what is
  // the thing counted ("clicks"), for "too early".
  function verdictWords(v, names, say) {
    if (!v || !(v.need || v.needDays)) return '';
    const lead = say.label + ': ';
    if (!v.enough) {
      if (v.byDays) return lead + 'too early to tell (' + plural(v.days || 0, 'day') + ' so far; it needs about ' + v.needDays + ').';
      return lead + 'too early to tell (' + (v.total || 0).toLocaleString() + ' so far; it needs roughly ' +
        roughly(v.need).toLocaleString() + ' before it means anything).';
    }
    if (!v.real || v.best == null) return lead + 'nothing stands out yet; the differences look like luck.';
    // Names in their own order (Sunday first, midnight first), "a, b and c".
    const list = ix => {
      const w = ix.slice().sort((a, b) => a - b).map(i => '<b>' + e(names[i]) + '</b>');
      return w.length > 1 ? w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1] : w.join('');
    };
    const hi = v.high || [], lo = v.low || [];
    const rest = names.map((_, i) => i).filter(i => hi.indexOf(i) === -1 && lo.indexOf(i) === -1);
    const sure = ' That looks real, not luck.';
    if (hi.length) return say.hi(list(hi)) + (lo.length ? '; ' + say.lo(list(lo)) + '.' : '. The rest are about the same.') + sure;
    if (lo.length) {
      // Several low ones (the night hours) read better as where the rest are.
      if (lo.length >= rest.length && rest.length) return say.hi(list(rest)) + ', about evenly; ' + say.lo(list(lo)) + '.' + sure;
      return cap(say.lo(list(lo))) + '. The rest are about the same.' + sure;
    }
    // The test says they differ, but no one of them does by itself: naming
    // the highest would claim more than that.
    return lead + 'the ' + (say.group || 'days') + ' differ, but no single one clearly stands out yet.';
  }
  const verdictLine = (v, names, say) => {
    const w = verdictWords(v, names, say);
    return w ? '<p class="sr-verdict' + (v && v.real ? ' real' : '') + '">' + w + '</p>' : '';
  };
  // The bar to draw darker: what stands out high, when it's real.
  const isTop = (v, i) => !!(v && v.real && v.high && v.high.indexOf(i) !== -1);
  const standsHigh = v => (v && v.real && v.high && v.high.length ? v.high[0] : null);
  const standsLow = v => (v && v.real && v.low && v.low.length ? v.low[0] : null);

  const SAY = {
    shown: { label: 'When we show up on Google', what: 'times shown', hi: n => 'We show up most on ' + n, lo: n => 'least on ' + n },
    rate: { label: 'Clicks for each view', what: 'clicks', hi: n => n + ' turn the most views into clicks', lo: n => n + ' the fewest' },
    visits: { label: 'Visits', what: 'visits', hi: n => 'Busiest for visits: ' + n, lo: n => 'quietest: ' + n },
    acts: { label: 'Forms and phone taps', what: 'forms and phone taps', hi: n => 'Most forms and phone taps: ' + n, lo: n => 'fewest: ' + n },
    requests: { label: 'Requests for work', what: 'requests', hi: n => 'Most requests: ' + n, lo: n => 'fewest: ' + n },
    hourVisits: { label: 'Visits', group: 'times of day', what: 'visits', hi: n => 'Busiest time for visits: ' + n, lo: n => 'quietest: ' + n },
    hourActs: { label: 'Forms and phone taps', group: 'times of day', what: 'forms and phone taps', hi: n => 'Most forms and phone taps come ' + n, lo: n => 'fewest ' + n },
    hourRequests: { label: 'Requests for work', group: 'times of day', what: 'requests', hi: n => 'Most requests come in ' + n, lo: n => 'fewest ' + n },
  };

  // A row with a bar: label, bar (longest = full), the numbers in words.
  function barRows(list) {
    const top = Math.max.apply(null, list.map(x => x.value).concat([0]));
    return '<div class="sr-bars">' + list.map(x => '<div class="sr-bar-row' + (x.top ? ' top' : '') + '"><b>' + e(x.label) +
      '</b><span class="sr-bar"><i style="width:' + (top ? Math.max(2, Math.round(x.value / top * 100)) : 0) + '%"></i></span>' +
      '<span class="sr-bar-n">' + x.words + '</span></div>').join('') + '</div>';
  }
  // A part folded away until opened (long lists on a phone).
  function fold(key, title, inner) {
    return '<details class="sr-fold"' + (folds[key] ? ' open' : '') + ' ontoggle="srFold(\'' + key + '\', this.open)"><summary>' +
      title + '</summary>' + inner + '</details>';
  }

  const dayNames = () => DAY_NAMES.map(d => d + 's');
  const shownDevices = (list, key) => {
    const all = list.reduce((n, x) => n + (x[key] || 0), 0);
    return list.filter(x => x.name === 'Phone' || x.name === 'Computer' || (all && (x[key] || 0) / all >= 0.02));
  };

  // The short of it: one line each, real or not yet.
  function summaryHtml(t) {
    const s = t.search || {}, a = (t.analytics && !t.analytics.error) ? t.analytics : null;
    const r = (t.requests && !t.requests.error && t.requests.total) ? t.requests : null;
    const lines = [];
    const dayOf = (v, word) => (standsHigh(v) != null ? word + ' ' + DAY_NAMES[standsHigh(v)] + 's' : null);
    const notYet = v => (v && v.enough ? 'no day stands out' : 'too early to tell');
    lines.push(['Free Google search', dayOf(s.dayRate, 'clicks most on') || dayOf(s.dayViews, 'shows us most on') ||
      notYet(s.dayRate && s.dayRate.enough ? s.dayRate : s.dayViews)]);
    if (a) lines.push(['Visits to the site', dayOf(a.dayVisits, 'busiest on') || notYet(a.dayVisits)]);
    if (r) {
      const h = standsHigh(r.hour), d = standsHigh(r.day);
      lines.push(['Requests for work', h != null ? 'most come in ' + r.hours[h].name : d != null ? 'most come on ' + DAY_NAMES[d] + 's' :
        (r.hour && r.hour.enough) || (r.day && r.day.enough) ? 'no time stands out' : 'too early to tell']);
    } else if (a && standsHigh(a.hourActs) != null) {
      lines.push(['Forms and phone taps', 'most come ' + a.hours[standsHigh(a.hourActs)].name]);
    }
    const dv = s.deviceRate, p = (s.devices || []).find(x => x.name === 'Phone'), c = (s.devices || []).find(x => x.name === 'Computer');
    if (p && c) {
      let words = !dv || !dv.enough ? 'too early to tell' : !dv.real || !dv.better ? 'about the same' : '';
      if (!words) {
        const hi = dv.better === 'a' ? p : c, lo = dv.better === 'a' ? c : p;
        const times = lo.views && lo.clicks ? (hi.clicks / hi.views) / (lo.clicks / lo.views) : 0;
        words = hi.name.toLowerCase() + 's click ' + (times >= 1.5 ? one(times) + ' times as often' : 'more often');
      }
      lines.push(['Phone or computer', words]);
    }
    return '<div class="sr-sum">' + lines.map(x => '<div><small>' + e(x[0]) + '</small><b>' + e(x[1]) + '</b></div>').join('') + '</div>';
  }

  function searchDaysHtml(s) {
    const w = s.week || [];
    if (!w.length) return '';
    const top = s.dayRate && s.dayRate.real ? s.dayRate : s.dayViews;
    return '<h4 class="sr-h">Days of the week on free Google search</h4>' +
      barRows(w.map(x => ({
        label: DAY_SHORT[x.d], value: x.n ? x.views / x.n : 0, top: isTop(top, x.d),
        words: 'A day: ' + avg(x.n ? x.views / x.n : 0, 'view') + ', ' + avg(x.n ? x.clicks / x.n : 0, 'click') + ' · ' +
          clicksPer100(x.clicks, x.views) + ' per 100 views' }))) +
      verdictLine(s.dayViews, dayNames(), SAY.shown) +
      verdictLine(s.dayRate, dayNames(), SAY.rate) +
      '<p class="sr-note">A view is a time we showed in someone’s search. Google counts its days in Pacific time, so a search late on a Sunday evening here can land on Monday.</p>';
  }

  function visitDaysHtml(a, r) {
    const parts = [];
    if (a && !a.error && (a.week || []).length) {
      parts.push(barRows(a.week.map(x => ({
        label: DAY_SHORT[x.d], value: x.n ? x.visits / x.n : 0, top: isTop(a.dayVisits, x.d),
        words: avg(x.n ? x.visits / x.n : 0, 'visit') + ' a day' +
          (x.acts ? ' · ' + plural(x.acts, 'form or tap', 'forms or taps') + ' in all' : '') }))) +
        verdictLine(a.dayVisits, dayNames(), SAY.visits) +
        verdictLine(a.dayActs, dayNames(), SAY.acts) +
        (a.actsFrom && a.actsFrom > ((trends.window || {}).start || '') ? '<p class="sr-note">Forms and phone taps are counted since ' +
          e(shortDay(a.actsFrom)) + ', when the website started counting them.</p>' : ''));
    }
    if (r && !r.error && r.total) {
      parts.push('<p class="sr-sub">Requests for work coming in (website form, Google Ads requests, emails)' +
        (r.from ? ', since ' + e(shortDay(r.from)) : '') + ':</p>' +
        barRows(r.week.map(x => ({ label: DAY_SHORT[x.d], value: x.n ? x.count / x.n : 0, top: isTop(r.day, x.d),
          words: plural(x.count, 'request') + ' in all' }))) +
        verdictLine(r.day, dayNames(), SAY.requests));
    }
    return parts.length ? '<h4 class="sr-h">Days of the week: visits and requests</h4>' + parts.join('') : '';
  }

  function hoursHtml(a, r) {
    const parts = [];
    if (a && !a.error && (a.hours || []).length) {
      parts.push(barRows(a.hours.map((x, i) => ({
        label: x.name, value: x.visits, top: isTop(a.hourVisits, i),
        words: plural(x.visits, 'visit') + (x.acts ? ' · ' + plural(x.acts, 'form or tap', 'forms or taps') : '') }))) +
        verdictLine(a.hourVisits, a.hours.map(h => h.name), SAY.hourVisits) +
        verdictLine(a.hourActs, a.hours.map(h => h.name), SAY.hourActs));
    }
    if (r && !r.error && r.total) {
      parts.push('<p class="sr-sub">Requests for work by the time they came in:</p>' +
        barRows(r.hours.map((x, i) => ({ label: x.name, value: x.count, top: isTop(r.hour, i), words: plural(x.count, 'request') }))) +
        verdictLine(r.hour, r.hours.map(h => h.name), SAY.hourRequests));
    }
    return parts.length ? '<h4 class="sr-h">Time of day <small>(Central time, all ' + ((trends.window || {}).days || 90) +
      ' days together)</small></h4><p class="sr-note">Google search doesn’t say the hour, so these are visits to the site and requests.</p>' +
      parts.join('') : '';
  }

  function devicesHtml(s, a) {
    const parts = [];
    const dev = shownDevices((s && s.devices) || [], 'views');
    if (dev.length) {
      parts.push('<p class="sr-sub">On free Google search:</p><div class="sr-rows">' + dev.map(x => '<div class="sr-row"><b>' +
        e(x.name) + '</b><span>' + plural(x.clicks, 'click') + ' of ' + x.views.toLocaleString() + ' views (' +
        per100(x.clicks, x.views) + ' per 100)' + (x.position ? ' · Google rank ' + place(x.position) : '') + '</span></div>').join('') +
        '</div>' + deviceVerdict(s.deviceRate, dev, 'click', 'searching on'));
    }
    const gd = shownDevices((a && !a.error && a.devices) || [], 'visits');
    if (gd.length) {
      parts.push('<p class="sr-sub">On the website:</p><div class="sr-rows">' + gd.map(x => '<div class="sr-row"><b>' + e(x.name) +
        '</b><span>' + plural(x.visits, 'visit') + ' · ' + plural(x.acts, 'form or tap', 'forms or taps') + '</span></div>').join('') + '</div>' +
        deviceVerdict(a.deviceActs, gd.map(x => ({ name: x.name, clicks: x.acts, views: x.visits })), 'send a form or tap to call', 'visiting on'));
    }
    return parts.length ? '<h4 class="sr-h">Phone or computer</h4>' + parts.join('') : '';
  }
  function deviceVerdict(v, list, doWhat, how) {
    if (!v) return '';
    const p = list.find(x => x.name === 'Phone'), c = list.find(x => x.name === 'Computer');
    if (!p || !c) return '';
    if (!v.enough) return '<p class="sr-verdict">Too early to tell phone from computer.</p>';
    if (!v.real || !v.better) return '<p class="sr-verdict">Phone and computer are about the same: the difference looks like luck.</p>';
    const hi = v.better === 'a' ? p : c, lo = v.better === 'a' ? c : p;
    const rh = hi.views ? hi.clicks / hi.views : 0, rl = lo.views ? lo.clicks / lo.views : 0;
    const times = rl ? rh / rl : 0;
    return '<p class="sr-verdict real">People ' + how + ' a <b>' + e(hi.name.toLowerCase()) + '</b> ' + doWhat + ' ' +
      (times >= 1.5 ? one(times) + ' times as often' : 'more often') + ' as on a ' + e(lo.name.toLowerCase()) +
      '. That looks real, not luck.</p>';
  }

  function monthsHtml(s, a) {
    const m = ((s && s.months) || []).slice().reverse();
    if (!m.length) return '';
    const ga = {};
    ((a && !a.error && a.months) || []).forEach(x => { ga[x.m] = x; });
    const now = ((trends.window || {}).end || '').slice(0, 7);
    const daysIn = mm => new Date(+mm.slice(0, 4), +mm.slice(5, 7), 0).getDate();
    return fold('months', 'Month by month', '<div class="sr-rows">' + m.map(x => {
      const g = ga[x.m];
      const ly = x.lastYear;
      const part = x.m === now ? ' <small>(' + x.days + ' days so far)</small>' : x.days < daysIn(x.m) ? ' <small>(' + x.days + ' days)</small>' : '';
      return '<div class="sr-row"><b>' + e(monthWords(x.m, true)) + part + '</b><span>A day: ' +
        avg(x.days ? x.views / x.days : 0, 'view') + ', ' + avg(x.days ? x.clicks / x.days : 0, 'click') +
        (x.position ? ' · Google rank ' + place(x.position) : '') + (g ? ' · ' + plural(g.visits, 'visit') + ' in the month' : '') +
        (ly ? ' · a year before: ' + avg(ly.days ? ly.views / ly.days : 0, 'view') + ', ' + avg(ly.days ? ly.clicks / ly.days : 0, 'click') + ' a day' : '') +
        '</span></div>';
    }).join('') + '</div>' + (m.some(x => x.lastYear) ? '' : yearBeforeNote(s)));
  }

  // When the first month with a year before to compare comes: a year after
  // the first month Google counted most of (the server's FULL_MONTH_DAYS).
  function yearBeforeNote(s) {
    const full = ((s && s.months) || []).find(x => x.days >= 20);
    if (!full) return '';
    const y = full.m.replace(/^(\d{4})/, d => String(+d + 1));
    return '<p class="sr-note">Google’s numbers start ' + e(shortDay(s.first)) + ', so the first month with a year before to ' +
      'compare with is ' + e(monthWords(y, true)) + '.</p>';
  }

  function seasonsHtml(s) {
    const list = (s && s.seasons) || [];
    if (!list.length) return '';
    return fold('seasons', 'When each kind of work is searched',
      '<p class="sr-note">Each bar is that kind of work’s share of the month’s searches (our own name left out), so the site getting busier overall doesn’t read as a season.</p>' +
      list.map(x => {
        const shares = x.months.map(y => y.share || 0);
        const top = Math.max.apply(null, shares.concat([0]));
        const peak = x.months.find(y => y.m === x.peak);
        return '<div class="sr-season"><div class="sr-season-head"><b>' + e(x.name) + '</b><span>' +
          (peak ? 'Busiest month' + (x.monthsCounted < SEASON_FULL ? ' so far' : '') + ': ' + e(monthWords(peak.m)) + ' (' +
            Math.round(peak.share * 100) + '% of that month’s searches)' : 'Not enough searches a month yet') + '</span></div>' +
          '<div class="sr-spark" style="grid-template-columns:repeat(' + x.months.length + ', minmax(0, 1fr))">' +
          x.months.map(y => '<div class="sr-spark-col' + (y.m === x.peak ? ' top' : '') + (y.share == null ? ' none' : '') +
            '" title="' + e(monthWords(y.m, true) + ': ' + (y.share == null ? 'too few searches that month' :
              Math.round(y.share * 100) + '% of searches, ' + y.views + ' views')) + '"><i style="height:' +
            (top && y.share ? Math.max(4, Math.round(y.share / top * 100)) : 0) + '%"></i><small>' +
            e(monthWords(y.m).charAt(0)) + '</small></div>').join('') + '</div></div>';
      }).join('') +
      (s.seasonCapped ? '<p class="sr-note">Google gave its most searches it gives at once, so the rarest ones aren’t in these shares.</p>' : ''));
  }

  // Only what the tests bear out, as things to do. Google Ads advice comes
  // only from when requests and forms come in (they include the Ads' own),
  // never from free search, which is a different crowd.
  function tipsHtml(t) {
    const s = t.search || {}, a = (t.analytics && !t.analytics.error) ? t.analytics : {}, r = (t.requests && !t.requests.error) ? t.requests : {};
    const tips = [];
    const dev = s.devices || [];
    const p = dev.find(x => x.name === 'Phone'), c = dev.find(x => x.name === 'Computer');
    if (s.deviceRate && s.deviceRate.real && p && c) {
      tips.push(s.deviceRate.better === 'a'
        ? 'People searching on a phone click far more often than on a computer' + (p.position && c.position && p.position < c.position
          ? ', and Google ranks us higher there (' + place(p.position) + ' against ' + place(c.position) + ')' : '') +
          '. Check every page change on a phone first, and keep the Call button near the top.'
        : 'People searching on a computer click more often than on a phone: the phone pages are worth a look for what puts people off.');
    }
    if (standsHigh(r.hour) != null) {
      tips.push('Most requests for work come in ' + e(r.hours[standsHigh(r.hour)].name) + ': reply fast when they come in then, ' +
        'and try having Google Ads on at that time.');
    } else if (standsHigh(a.hourActs) != null) {
      tips.push('Most forms and phone taps come ' + e(a.hours[standsHigh(a.hourActs)].name) + ': keep the phone close then, ' +
        'and try having Google Ads on at that time.');
    }
    if (standsLow(r.day) != null) {
      tips.push('Requests for work come least on ' + DAY_NAMES[standsLow(r.day)] + 's: if Google Ads is ever cut back, try cutting ' +
        DAY_NAMES[standsLow(r.day)] + 's first.');
    } else if (standsHigh(r.day) != null) {
      tips.push('Requests for work come most on ' + DAY_NAMES[standsHigh(r.day)] + 's: keep Google Ads on then, whatever else is cut.');
    }
    const sd = standsHigh(s.dayRate) != null ? standsHigh(s.dayRate) : standsHigh(s.dayViews);
    if (sd != null) {
      tips.push('Free Google search does best for us on ' + DAY_NAMES[sd] + 's: have a fresh post on the Google profile by then, ' +
        'since the profile shows beside the search results.');
    }
    (s.seasons || []).filter(x => x.peak && x.monthsCounted >= SEASON_FULL).slice(0, 3).forEach(x => {
      tips.push(e(x.name) + ' searches peak in ' + e(monthWords(x.peak)) + ': have its page up to date by early ' +
        e(monthBefore(x.peak)) + ', since Google takes a few weeks to read a change.');
    });
    if (!tips.length) {
      return '<p class="sr-note">Nothing stands out enough to act on yet: the site is new to Google, and a few dozen clicks a month ' +
        'is too few to tell a real pattern from luck. This says so as soon as something does.</p>';
    }
    return '<ul class="sr-tips">' + tips.slice(0, 5).map(x => '<li>' + x + '</li>').join('') + '</ul>';
  }

  function trendsHtml() {
    loadTrends();
    const top = busy ? '<div class="sp-busy">⏳ ' + e(busy) + '</div>' : '';
    if (!trends) return top + '<p class="empty-msg">Loading…</p>';
    const failed = trends.error && (!trends.at || (trends.errorAt || '') > trends.at)
      ? '<p class="sr-note bad">The last try failed: ' + e(trends.error) + '</p>' : '';
    const again = label => '<button type="button" class="btn btn-secondary sr-again" onclick="srTrendsNow()">' + label + '</button>';
    if (!trends.at) {
      return top + failed + '<p>Trends come by themselves early each month: which days of the week and times of day bring searches, ' +
        'visits and requests for work, phone against computer, and each month against the one a year before.</p>' + again('Work them out now');
    }
    const w = trends.window || {};
    const s = trends.search || {}, a = trends.analytics || {}, r = trends.requests || {};
    return top + failed +
      '<div class="sr-head"><span>The last ' + (w.days || 90) + ' days Google has counted, <b>' + e(shortDay(w.start)) + ' – ' +
        e(shortDay(w.end)) + '</b></span></div>' +
      summaryHtml(trends) +
      '<h4 class="sr-h">Worth acting on</h4>' + tipsHtml(trends) +
      searchDaysHtml(s) + visitDaysHtml(a, r) + hoursHtml(a, r) + devicesHtml(s, a) + monthsHtml(s, a) + seasonsHtml(s) +
      (a.error ? '<p class="sr-note">Google Analytics ' + (a.off ? 'isn’t hooked up, so visits aren’t in these.' : 'couldn’t be read this time, so visits aren’t in these.') + '</p>' : '') +
      (r.error ? '<p class="sr-note">Requests for work couldn’t be counted this time.</p>' : '') +
      (r.unknown ? '<p class="sr-note">' + plural(r.unknown, 'request') + ' left out: couldn’t tell when ' +
        (r.unknown === 1 ? 'it' : 'they') + ' came in.</p>' : '') +
      '<p class="sr-foot">Worked out ' + e(new Date(trends.at).toLocaleString()) + ', and again by itself early next month. ' +
        'A pattern only counts here when it’s unlikely to be luck (less than 1 chance in 20).</p>' + again('Work them out again now');
  }

  function switchHtml() {
    return '<div class="sr-switch" role="group" aria-label="Website report">' +
      '<button type="button" class="sr-sw' + (mode === 'week' ? ' on' : '') + '" aria-pressed="' + (mode === 'week') +
        '" onclick="srMode(\'week\')">📅 This week</button>' +
      '<button type="button" class="sr-sw' + (mode === 'trends' ? ' on' : '') + '" aria-pressed="' + (mode === 'trends') +
        '" onclick="srMode(\'trends\')">📊 Trends · 90 days</button>' +
      (window.YDAdsReport ? '<button type="button" class="sr-sw' + (mode === 'ads' ? ' on' : '') + '" aria-pressed="' + (mode === 'ads') +
        '" onclick="srMode(\'ads\')">📣 Google ad</button>' : '') + '</div>';
  }

  function html() {
    if (!isOwner()) return '';
    return switchHtml() + (mode === 'trends' ? trendsHtml() : mode === 'ads' && window.YDAdsReport ? window.YDAdsReport.html() : weekHtml());
  }

  // ------------------------------------------------------------ taps

  window.srWeek = async w => {
    pick = w;
    allSearches = false;
    if (!reports[w]) {
      busy = 'Reading that week…';
      changed();
      try { reports[w] = (await window.YDDb.get('seoReports', w)) || null; } catch (err) { showToast('That week couldn’t be read'); }
      busy = '';
    }
    changed();
  };
  window.srAllSearches = () => { allSearches = true; changed(); };
  window.srIdea = async (week, id) => {
    if (busy) return;
    busy = 'Putting it on the wish board…';
    changed();
    try {
      const r = await window.YDClaude.post('/digest/seo-idea', { week: week, id: id });
      if (r && r.error) throw new Error(r.error);
      state = state || {};
      state.sent = Object.assign({}, state.sent, { [id]: { at: new Date().toISOString(), card: r && r.card } });
      showToast(r && r.already ? 'It’s already on the wish board' : 'On the wish board — Claude works it at night');
    } catch (err) { showToast(err.message || 'Couldn’t send it'); }
    busy = '';
    changed();
  };
  window.srRunNow = async () => {
    if (busy) return;
    busy = 'Asking Google for the week’s numbers…';
    changed();
    try {
      const r = await window.YDClaude.post('/digest/seo-report', {});
      if (r && r.error) throw new Error(r.error);
      pick = '';
      busy = '';
      await load(true);
      showToast('Report worked out' + (r && r.headline ? ': ' + r.headline : ''));
    } catch (err) { busy = ''; showToast(err.message || 'Couldn’t work it out'); changed(); }
  };
  window.srFold = (key, open) => { folds[key] = !!open; };
  window.srMode = m => {
    mode = m === 'trends' || m === 'ads' ? m : 'week';
    try { localStorage.setItem('ydjobhub_siteMode', mode); } catch (err) { /* this visit only */ }
    changed();
  };
  window.srTrendsNow = async () => {
    if (busy) return;
    busy = 'Asking Google for 90 days of numbers…';
    changed();
    try {
      const r = await window.YDClaude.post('/digest/seo-trends', {});
      if (r && r.error) throw new Error(r.error);
      busy = '';
      await loadTrends(true);
      showToast('Trends worked out');
    } catch (err) { busy = ''; showToast(err.message || 'Couldn’t work them out'); changed(); }
  };
  // The Monday push and the email's link (#website): Media, at Website, on
  // the week (the report they're about), whichever part was open last.
  window.openSiteReport = () => {
    mode = 'week';
    if (window.spView) window.spView('site');
    if (window.openPosts) window.openPosts();
  };
  document.addEventListener('yd-auth', () => {
    if (!isOwner()) { state = null; trends = null; Object.keys(reports).forEach(k => delete reports[k]); pick = ''; }
  });

  window.YDSiteReport = { html: html, words: words, load: load };
})();

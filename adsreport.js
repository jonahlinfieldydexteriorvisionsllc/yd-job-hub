// Media -> Website -> Google ad: his Google ad (the old Local Services ad,
// one pay-per-lead campaign since 8 Sep 2026), read once an hour by the
// server (functions/googleads.py) into settings/googleAdsReport. His words
// (30 Nov 2026): "i also want you viewing my google ads insights reports and
// all other pertinent information so we can consistently be improving my
// ads."
//
// What Google can't tell him and Job Hub can: which leads became jobs, snow
// accounts and bids, so what the ad has really brought in. Plus the leads
// worth "Rate this lead" in Google Ads (the only way left to get money back
// for a bad lead) and tips from plain numbers. Older callers nobody in Job
// Hub knows get an Add to Leads button (new ones become leads by themselves).
// Owner only (settings docs are). Drawn by sitereport.js in its third mode.
(function () {
  'use strict';
  const isOwner = () => !!(window.YDAuth && window.YDAuth.isOwner && window.YDAuth.user);
  const e = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  const READ_AGAIN_MS = 10 * 60000;
  const LEADS_FIRST = 15;
  let rep = null;            // settings/googleAdsReport
  let conf = null;           // settings/googleAds (error, syncedAt)
  let asked = 0;
  let busy = '';
  let allLeads = false;
  const adding = {};         // Google lead id -> true while Add to Leads runs
  const folds = {};

  function changed() { document.dispatchEvent(new CustomEvent('yd-site-report')); }

  async function load(force) {
    if (!isOwner() || !window.YDDb) return;
    if (!force && rep && Date.now() - asked < READ_AGAIN_MS) return;
    asked = Date.now();
    try {
      const got = await Promise.all([window.YDDb.get('settings', 'googleAdsReport'), window.YDDb.get('settings', 'googleAds')]);
      rep = got[0] || {};
      conf = got[1] || {};
    } catch (err) { if (!rep) rep = {}; if (!conf) conf = {}; }
    changed();
  }

  // ------------------------------------------------------------ words

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const dollars = c => '$' + Math.round((c || 0) / 100).toLocaleString();
  const leadsNum = n => (Math.round((n || 0) * 10) / 10).toLocaleString();
  function shortDay(day) {
    const d = new Date(String(day).slice(0, 10) + 'T12:00:00');
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function when(at) {
    const d = new Date(String(at).length > 10 ? at : at + 'T12:00');
    if (isNaN(d)) return '';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) +
      (String(at).length > 10 ? ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '');
  }
  function ago(iso) {
    const m = Math.round((Date.now() - new Date(iso)) / 60000);
    if (!(m >= 0)) return '';
    if (m < 2) return 'just now';
    if (m < 60) return m + ' min ago';
    const h = Math.round(m / 60);
    return h < 24 ? plural(h, 'hour') + ' ago' : new Date(iso).toLocaleString();
  }
  function talk(l) {
    if (l.type === 'message') return 'Message';
    if (l.type === 'booking') return 'Booking';
    if (!l.calls) return 'Call';
    const s = l.talkSecs || 0;
    return s >= 60 ? 'Call · ' + Math.round(s / 60) + ' min' : 'Call · ' + s + ' sec';
  }
  const phoneWords = d => (/^\d{10}$/.test(d || '') ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : '');
  function leadLink(id) {
    const o = (rep && rep.ocid) || '';
    return 'https://ads.google.com/aw/leads/local-services?' + (o ? 'ocid=' + encodeURIComponent(o) + '&' : '') +
      'leadid=' + encodeURIComponent(id);
  }
  const OUTCOME = {
    job: ['k-lead', m => 'Job · ' + (m.stage || '') + (m.cents ? ' · ' + dollars(m.cents) : '')],
    snow: ['k-lead', () => 'New snow account'],
    bid: ['k-team', m => 'Bid' + (m.cents ? ' · ' + dollars(m.cents) : '')],
    lost: ['k-past', () => 'Bid lost'],
    returning: ['k-past', m => (m.stage === 'Snow client before' ? 'Snow client before' : 'Already a customer')],
    known: ['k-past', () => 'In Job Hub'],
    none: ['k-warn', () => 'Not in Job Hub'],
  };
  function matchOf(l) {
    const m = l.match || { kind: 'none' };
    const added = rep && rep.added && rep.added[l.id];
    return m.kind === 'none' && added ? { kind: 'known', id: added } : m;
  }
  function outcomeHtml(l) {
    const m = matchOf(l);
    const o = OUTCOME[m.kind] || OUTCOME.none;
    const label = e(o[1](m));
    const open = m.kind === 'none' ? '' : m.kind === 'snow' ? 'adsOpenSnow()' :
      (m.kind === 'job' || m.kind === 'bid' || m.kind === 'lost' || m.kind === 'returning') && m.id ? 'adsOpenJob(\'' + e(m.id) + '\')' :
        m.id ? 'adsOpenPerson(\'' + e(m.id) + '\')' : '';
    return open ? '<button type="button" class="cu-kind ' + o[0] + ' ads-out" onclick="' + open + '">' + label + '</button>'
      : '<span class="cu-kind ' + o[0] + '">' + label + '</span>';
  }

  // ------------------------------------------------------------ drawing

  function tile(label, big, small) {
    return '<div class="sr-tile"><small>' + e(label) + '</small><b>' + big + '</b><span>' + (small || '&nbsp;') + '</span></div>';
  }

  function leadRow(l, withRate) {
    const who = l.name || phoneWords(l.phone) || (l.relay ? 'Through Google’s relay number' : '—');
    const what = [l.cat, l.service].filter(Boolean).join(' · ');
    const tel = l.phone ? ' <a href="tel:+1' + e(l.phone) + '">📞 ' + e(phoneWords(l.phone)) + '</a>' : '';
    const add = matchOf(l).kind === 'none' && (l.phone || l.name)
      ? '<button type="button" class="btn btn-sm" ' + (adding[l.id] ? 'disabled' : '') + ' onclick="adsAddLead(\'' + e(l.id) +
        '\')">' + (adding[l.id] ? 'Adding…' : '+ Add to Leads') + '</button>' : '';
    return '<div class="ads-lead">' +
      '<div class="ads-lead-top"><b>' + e(who) + '</b>' + outcomeHtml(l) + '</div>' +
      '<div class="ads-lead-sub">' + e(when(l.at)) + ' · ' + e(talk(l)) + (what ? ' · ' + e(what) : '') +
        (l.name && l.phone ? tel : '') +
        (l.charged ? '' : ' · <span class="muted">Google didn’t charge for it</span>') +
        (l.credit ? ' · <span class="muted">rated, money back ' + e(l.credit.toLowerCase()) + '</span>' : '') + '</div>' +
      (l.text ? '<div class="ads-lead-text">“' + e(l.text.length > 220 ? l.text.slice(0, 217) + '…' : l.text) + '”</div>' : '') +
      (withRate && l.rate ? '<div class="ads-lead-rate">⚠️ ' + e(l.rate) + '</div>' : '') +
      '<div class="ads-lead-acts">' + add +
        (!l.name && l.phone ? '<a class="btn btn-sm" href="tel:+1' + e(l.phone) + '">📞 Call</a>' : '') +
        '<a class="btn btn-sm" href="' + e(leadLink(l.id)) + '" target="_blank" rel="noopener">' +
          (withRate && l.rate ? 'Rate it in Google Ads ↗' : 'Open in Google Ads ↗') + '</a></div>' +
    '</div>';
  }

  function fold(key, title, inner) {
    return '<details class="sr-fold"' + (folds[key] ? ' open' : '') + ' ontoggle="adsFold(\'' + key + '\', this.open)"><summary>' +
      title + '</summary>' + inner + '</details>';
  }

  function servicesHtml(leads) {
    const by = {};
    leads.forEach(l => {
      if (!l.charged) return;
      const k = l.cat + (l.service ? ' · ' + l.service : '');
      const cur = by[k] = by[k] || { n: 0, work: 0, bids: 0 };
      cur.n++;
      const kind = matchOf(l).kind;
      if (kind === 'job' || kind === 'snow') cur.work++;
      if (kind === 'bid') cur.bids++;
    });
    const list = Object.keys(by).sort((a, b) => by[b].n - by[a].n);
    if (!list.length) return '';
    return '<div class="sr-rows">' + list.map(k => '<div class="sr-row"><b>' + e(k) + '</b><span>' +
      plural(by[k].n, 'lead') + (by[k].work ? ' · ' + by[k].work + ' became work' : '') +
      (by[k].bids ? ' · ' + plural(by[k].bids, 'bid') + ' open' : '') + '</span></div>').join('') + '</div>' +
      '<p class="sr-note">Paid leads Google still keeps (about 6 months). “Became work” is a job won or a new snow account in Job Hub.</p>';
  }

  function html() {
    if (!isOwner()) return '';
    load();
    const top = busy ? '<div class="sp-busy">⏳ ' + e(busy) + '</div>' : '';
    if (!rep) return top + '<p class="empty-msg">Loading…</p>';
    const again = '<button type="button" class="btn btn-secondary sr-again" onclick="adsSyncNow()">Read it again now</button>';
    const failed = conf && conf.error && (!rep.at || String(conf.errorAt || '') > String(rep.at))
      ? '<p class="sr-note bad">The last read failed: ' + e(conf.error) + '</p>' : '';
    if (!rep.at) {
      return top + failed + '<p>Job Hub reads your Google ad once an hour: what it cost, each lead, and which ones became work. ' +
        'The first read hasn’t come yet.</p>' + again;
    }
    const t = rep.total || {}, l28 = rep.last28 || {};
    const leads = rep.leads || [];
    const cpl = t.leads ? t.cost / t.leads : 0;
    const wins = (t.jobs || 0) + (t.snowAccounts || 0);
    const brought = [t.jobs ? plural(t.jobs, 'job') + ' won' : '', t.snowAccounts ? plural(t.snowAccounts, 'new snow account') : '']
      .filter(Boolean).join(' · ');
    const toRate = leads.filter(x => x.rate && matchOf(x).kind !== 'job' && matchOf(x).kind !== 'snow');
    const weeks = (rep.weeks || []).slice(0, 10);
    const months = rep.months || [];
    const shown = allLeads ? leads : leads.slice(0, LEADS_FIRST);
    const newSince = rep.leadsFrom && rep.leadsFrom < '2090' ? shortDay(rep.leadsFrom) : '';
    const each = (cost, n) => (n >= 3 ? ' · ' + dollars(cost / n) + ' each' : '');
    // The one line that matters most: what it cost against what it brought.
    const headline = dollars(t.cost) + ' spent → ' + (wins ? (t.wonCents ? dollars(t.wonCents) + ' of work won' : '') +
      (t.wonCents && t.snowAccounts ? ' and ' : '') + (t.snowAccounts ? plural(t.snowAccounts, 'new snow account') : '') : 'no won work matched yet') +
      (t.bids ? ', ' + dollars(t.bidCents) + ' still in ' + plural(t.bids, 'open bid') : '') + '.' +
      (wins ? ' About ' + dollars(t.cost / wins) + ' of ads for each job or snow account won.' : '');
    return top + failed +
      '<div class="sr-head"><span>Your Google ad, since <b>' + e(shortDay(rep.from)) + '</b></span>' +
        '<span>Read ' + e(ago(rep.at)) + '</span></div>' +
      '<p class="ads-headline">' + e(headline) + '</p>' +
      '<div class="sr-tiles">' +
        tile('Spent', dollars(t.cost), 'Last 4 weeks ' + dollars(l28.cost)) +
        tile('Brought in', t.wonCents ? dollars(t.wonCents) : (wins ? e(brought) : 'Not matched yet'),
          t.wonCents ? e(brought) : (wins ? '&nbsp;' : 'Counts ad leads that became work')) +
        tile('Paid leads', leadsNum(t.leads), 'Last 4 weeks ' + leadsNum(l28.leads)) +
        tile('Cost per lead', cpl ? dollars(cpl) : '—', l28.leads ? 'Last 4 weeks ' + dollars(l28.cost / l28.leads) : '') +
      '</div>' +
      '<p class="sr-note">“Brought in” counts only ad leads that became a job won or a new snow account in Job Hub, matched by ' +
        'their phone number (or the full name on a message). Past customers aren’t counted.' +
        (rep.budgetCents ? ' Budget $' + (rep.budgetCents / 100).toFixed(2) + ' a day, at most ' + dollars(rep.budgetCents * 30.4) + ' a month.' : '') + '</p>' +
      (toRate.length ? '<h4 class="sr-h">Worth rating for money back <small>(' + toRate.length + ')</small></h4>' +
        '<p class="sr-note">Google doesn’t take disputes any more. Open each one in Google Ads, fill in “Rate this lead” and pick the ' +
        'reason that fits; Google decides any money back by itself. Google keeps a lead only 60 days, so do it before then.</p>' +
        toRate.map(x => leadRow(x, true)).join('') : '') +
      ((rep.tips || []).length ? '<h4 class="sr-h">Worth acting on</h4>' + (rep.tips || []).map(x =>
        '<div class="sr-idea"><b>' + e(x.title) + '</b><p>' + e(x.why) + '</p></div>').join('') : '') +
      '<h4 class="sr-h">Week by week</h4>' +
      '<div class="sr-rows">' + weeks.map(w => '<div class="sr-row"><b>' + e(shortDay(w.start)) + ' – ' + e(shortDay(w.end)) +
        (w.partial ? ' <span class="sr-tag">this week so far</span>' : '') + '</b><span>' + dollars(w.cost) + ' · ' +
        plural(Math.round(w.leads * 10) / 10, 'paid lead') + each(w.cost, w.leads) + '</span></div>').join('') + '</div>' +
      fold('months', 'Month by month', '<div class="sr-rows">' + months.map(m => '<div class="sr-row"><b>' +
        e(new Date(m.month + '-15T12:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' })) + '</b><span>' +
        dollars(m.cost) + ' · ' + plural(Math.round(m.leads * 10) / 10, 'paid lead') + each(m.cost, m.leads) +
        '</span></div>').join('') + '</div>') +
      fold('services', 'By service', servicesHtml(leads)) +
      '<h4 class="sr-h">Every lead <small>(' + (rep.leadCount || leads.length) + ', newest first)</small></h4>' +
      (newSince ? '<p class="sr-note">New callers since ' + e(newSince) + ' go on Customers → Leads by themselves (a missed call ' +
        'also gets a call-back to-do). Older ones not in Job Hub have “+ Add to Leads”.</p>'
        : '<p class="sr-note">Callers not in Job Hub have “+ Add to Leads”.</p>') +
      shown.map(x => leadRow(x, false)).join('') +
      (leads.length > LEADS_FIRST && !allLeads ? '<button type="button" class="link-btn" onclick="adsAllLeads()">Show all ' +
        leads.length + '</button>' : '') +
      '<p class="sr-foot">Read by itself every hour from 6 am to 10 pm. Read only: nothing here changes the ad or spends money.</p>' +
      again;
  }

  function words() {
    load();
    if (!rep || !rep.at) return conf && conf.error ? 'Couldn’t be read' : 'Reads every hour';
    const l28 = rep.last28 || {};
    return dollars(l28.cost) + ' · ' + plural(Math.round((l28.leads || 0) * 10) / 10, 'paid lead') + ' · 4 weeks';
  }

  // ------------------------------------------------------------ taps

  window.adsFold = (key, open) => { folds[key] = !!open; };
  window.adsAllLeads = () => { allLeads = true; changed(); };
  window.adsSyncNow = async () => {
    if (busy) return;
    busy = 'Reading your Google ad…';
    changed();
    try {
      const r = await window.YDClaude.post('/digest/ads-sync', {});
      if (r && r.error) throw new Error(r.error);
      busy = '';
      await load(true);
      showToast('Read: ' + plural((r && r.leads) || 0, 'lead') + ((r && r.added && r.added.length) ? ', ' + r.added.length + ' new on Leads' : ''));
    } catch (err) { busy = ''; showToast(err.message || 'Couldn’t read it'); changed(); }
  };
  window.adsAddLead = async id => {
    if (adding[id]) return;
    adding[id] = true;
    changed();
    try {
      const r = await window.YDClaude.post('/digest/ads-lead', { id: id });
      if (r && r.error) throw new Error(r.error);
      const l = ((rep && rep.leads) || []).find(x => String(x.id) === String(id));
      if (r && r.lead) { rep.added = Object.assign({}, rep.added, { [id]: r.lead }); }
      if (l && r && r.kind && l.match) l.match = { kind: r.kind, id: r.lead || '' };
      showToast(r && r.already ? 'Already in Job Hub' : 'On Customers → Leads');
    } catch (err) { showToast(err.message || 'Couldn’t add it'); }
    delete adding[id];
    changed();
  };
  window.adsOpenJob = id => { if (window.invOpenJob) window.invOpenJob(id); };
  window.adsOpenPerson = id => { if (window.openCustomer) { switchTab('contacts'); window.openCustomer(id); } };
  window.adsOpenSnow = () => switchTab('snow');
  document.addEventListener('yd-auth', () => { if (!isOwner()) { rep = null; conf = null; allLeads = false; } });

  window.YDAdsReport = { html: html, words: words, load: load };
})();

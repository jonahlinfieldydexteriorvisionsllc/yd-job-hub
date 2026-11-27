// Snow numbers: what clearing each property really takes, so next season's
// quotes can be worked out instead of guessed.
//
// Jonah (26 Nov 2026, wish card): "i want to start working on a snow removal
// calculator so we will collect as much statistics about clearing this season
// to make quoting next season more automated. i also want to work on getting
// you setup on the proper websites to map exact square footage and stuff with
// satellite imagery to prevent me from always needing to go view homes in
// person. you can also use imagery from the google maps car to check slope."
//
// What it reads, all of it already kept elsewhere:
//  - every closed storm's bill (billing.js YDBilling.visits): minutes on site,
//    inches, salt, the price, the crew size;
//  - the winters before Job Hub, from his own spreadsheet, read once into
//    settings/snowHistory (owner only: it has prices): each visit's date,
//    depth, pass, what was billed, minutes on site and with the drive;
//  - each property's bird's-eye map (snowmap.js): the square feet to plow and
//    to shovel, worked out from the satellite photo or measured on site;
//  - the ground's height at the map's corners from the USGS (1 m lidar, free,
//    no key), for how steep a drive is -- in place of street photos, which
//    would need a paid Google key.
// From those: by depth, the usual minutes on site and what an hour on site
// earns; per property, the same with its map and its grade; and a calculator
// that turns square feet into minutes and minutes into a price, learning from
// every property that has both a map and timed visits. Nothing here is saved:
// it is worked out each time from what is there, so each storm and each map
// makes it better. Only for whoever sees snow prices (the spreadsheet's
// winters only for the owner, as their record is his alone).
(function () {
  const el = id => document.getElementById(id);
  const sees = () => typeof ydCan === 'function' && (ydCan('snowPrices', 'see') || ydCan('billing', 'see'));
  const BANDS = [['1-3', '1–3"'], ['3-6', '3–6"'], ['6+', 'Over 6"']];
  const bandOf = inches => (inches == null || !isFinite(inches) || inches <= 0 ? null : inches <= 3 ? '1-3' : inches <= 6 ? '3-6' : '6+');
  const ELEV_URL = 'https://epqs.nationalmap.gov/v1/json';
  const ELEV_KEY = 'ydjobhub_elevations';
  const ELEV_WAIT_MS = 8000;         // one height asked for, at most this long
  const ELEV_RETRY_MS = 7 * 86400000; // a corner the USGS couldn't answer is asked again a week later
  const ELEV_PER_RUN = 60;           // new heights asked for in one go; the rest the next time
  const CORNERS_PER_MARK = 8;
  const MIN_RUN_FT = 30;             // a grade over less than this says more about where a corner was put than the ground
  const STEEP = 8;                   // percent: a drive steeper than this is said to be steep
  const FEW = 3;                     // fewer properties learned from than this: the price is a rough guess

  let history = null;                // settings/snowHistory, once read
  let historyTried = false;
  let live = [];                     // this Job Hub's closed storms, flattened
  let liveAt = 0;
  let calc = { plow: '', shovel: '' };
  let grades = {};                   // accountId -> {pct, rise, run, sig} | {sig, none} | {sig, failed}
  let gradesRunning = false;
  let drawing = false, again = false;

  // ------------------------------------------------------------ matching
  // A name on his old sheet to one of today's accounts: "Anne Smith" is
  // "Ann Smith", "J Pat Doe // Lee Robi" (cut off in the sheet) is
  // "J Pat Doe / Lee Robinson". The last names alike and the first names the
  // same or sharing their first three letters, so "Mark Lee" is never "Mike
  // Lee"; a one-word name only its exact self. The one that fits best, and
  // none when two fit as well.
  const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter(w => w && ['and', 'the', 'llc', 'inc'].indexOf(w) === -1);
  const alike = (x, y) => x === y || (x.length >= 4 && y.length >= 4 && (x.indexOf(y) === 0 || y.indexOf(x) === 0));
  const firstAlike = (x, y) => x === y || (x.length >= 3 && y.length >= 3 && x.slice(0, 3) === y.slice(0, 3));
  function matchAccount(name, accts) {
    const h = words(name);
    if (!h.length) return null;
    let best = null, bestScore = 0, tie = false;
    accts.forEach(a => {
      const t = words(String(a.name || '').split(/\s[—–-]\s/)[0]);
      if (!t.length) return;
      let ok, score = 1;
      if (h.length === 1 || t.length === 1) ok = h.length === 1 && t.length === 1 && h[0] === t[0];
      else {
        ok = alike(h[h.length - 1], t[t.length - 1]) && firstAlike(h[0], t[0]);
        score = h.filter(x => t.some(y => alike(x, y))).length;
      }
      if (!ok) return;
      if (score > bestScore) { best = a.id; bestScore = score; tie = false; }
      else if (score === bestScore) tie = true;
    });
    return tie ? null : best;
  }

  // -------------------------------------------------------------- visits
  // One shape for both: {season, date, band, inches, pass, minutes, drive,
  // crew, cents, accountId, name, walks, copied, from}.
  const seasonOfDate = d => {
    const t = new Date(d + 'T12:00:00');
    if (!isFinite(t)) return '';
    const y = t.getMonth() >= 6 ? t.getFullYear() : t.getFullYear() - 1;
    return y + '–' + String(y + 1).slice(2);
  };
  function allVisits() {
    const accts = Object.entries((window.YDSnow && YDSnow.accounts()) || {}).map(([id, a]) => ({ id: id, name: a.name }));
    const out = [];
    const seasons = (history && history.seasons) || {};
    Object.keys(seasons).forEach(key => {
      const s = seasons[key] || {};
      const clients = s.clients || [];
      const matched = clients.map(n => matchAccount(n, accts));
      (s.visits || []).forEach(v => {
        if (!v || !v.d || !(v.cents > 0)) return;
        out.push({
          season: seasonOfDate(v.d), date: v.d, band: v.band || bandOf(v.in), inches: v.in == null ? null : v.in,
          pass: v.pass || 1, minutes: v.min == null ? null : +v.min, drive: v.drive == null ? null : +v.drive,
          crew: v.lab || null, cents: v.cents, accountId: matched[v.c] || null, name: clients[v.c] || '?',
          walks: v.scope === 'walks', copied: !!v.copied, from: 'sheet',
        });
      });
    });
    live.forEach(v => out.push(v));
    return out;
  }
  async function readLive() {
    if (!window.YDBilling || !YDBilling.visits) return;
    try {
      const names = (window.YDSnow && YDSnow.accounts()) || {};
      live = (await YDBilling.visits()).map(v => ({
        season: v.season, date: v.date, band: bandOf(v.inches), inches: v.inches, pass: v.pass || 1,
        minutes: v.minutes, drive: null, crew: v.crew || null, cents: v.cents, accountId: v.accountId,
        name: (names[v.accountId] || {}).name || 'Account', walks: false, copied: false, from: 'storm',
      })).filter(v => v.cents > 0 && v.date);
      liveAt = Date.now();
    } catch (e) { console.warn('[snow numbers] storms not read:', e); }
  }
  async function readHistory() {
    if (historyTried || !window.YDDb) return;
    historyTried = true;
    // The spreadsheet's winters are the owner's record alone (the rules say
    // so): anyone else sees Job Hub's own storms, without asking.
    if (!(window.YDAuth && YDAuth.isOwner)) return;
    try { history = await YDDb.get('settings', 'snowHistory'); }
    catch (e) {
      if (!(e && e.code === 'permission-denied')) historyTried = false;
      console.warn('[snow numbers] history not read:', e);
    }
  }

  // ---------------------------------------------------------------- maths
  const median = list => {
    const a = list.filter(x => x != null && isFinite(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const quart = (list, q) => {
    const a = list.filter(x => x != null && isFinite(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    const i = (a.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return a[lo] + (a[hi] - a[lo]) * (i - lo);
  };
  // Minutes that say how long the work took: timed, not copied from another
  // row of the sheet, and not a walks-only visit (part of the job).
  const timed = v => v.minutes != null && v.minutes > 0 && !v.copied && !v.walks;
  const withDrive = v => timed(v) && v.drive != null && v.drive >= v.minutes;
  const money = c => (typeof fmtMoney === 'function' ? fmtMoney(c / 100) : '$' + (c / 100).toFixed(2));
  const round5 = c => Math.round(c / 500) * 500;

  // The areas on a property's map: plow and shovel, measured on site where
  // typed, and each plow area's corners (for its grade).
  function areasOf(id) {
    const a = window.YDSnow && YDSnow.accounts()[id];
    if (!a || !window.YDSnowMap || !YDSnowMap.marksOf) return null;
    const marks = YDSnowMap.marksOf(a);
    if (!marks.length) return null;
    const size = m => (m.measured > 0 ? m.measured : YDSnowMap.sqFt(m.pts));
    const sum = kind => marks.filter(m => m.kind === kind).reduce((s, m) => s + size(m), 0);
    const plow = sum('plow'), shovel = sum('shovel');
    if (!(plow + shovel > 0)) return null;
    return { plow: plow, shovel: shovel, draft: !!(a.siteMap && a.siteMap.draft),
             plowMarks: marks.filter(m => m.kind === 'plow').map(m => m.pts) };
  }

  // Per depth: minutes on site, the price, and what an hour there earns --
  // on site only, and with the drive where the sheet kept it.
  function byBand(visits) {
    const out = {};
    BANDS.forEach(([b]) => {
      const vs = visits.filter(v => v.band === b);
      const t = vs.filter(timed), dr = vs.filter(withDrive);
      const rate = t.map(v => v.cents / v.minutes * 60);
      out[b] = {
        visits: vs.length, timed: t.length, minutes: median(t.map(v => v.minutes)), cents: median(vs.map(v => v.cents)),
        perHour: median(rate), perHourLo: quart(rate, 0.25), perHourHi: quart(rate, 0.75),
        perHourDrive: dr.length ? median(dr.map(v => v.cents / v.drive * 60)) : null, drives: dr.length,
        sheet: vs.filter(v => v.from === 'sheet').length, storms: vs.filter(v => v.from === 'storm').length,
        crewKnown: t.filter(v => v.crew).length,
      };
    });
    return out;
  }

  // Square feet to minutes, per depth, from the properties that have both a
  // map and timed visits. Four or more: plow and shovel timed apart
  // (minutes = a set time + so long a thousand square feet of each), since a
  // shovel is far slower a square foot than a plow; fewer, or an answer that
  // makes no sense, plow and shovel together (a set time once three have
  // both, else minutes per thousand square feet alone).
  function solve3(A, y) {
    // Least squares for three unknowns: (AᵀA) x = Aᵀy, by Cramer's rule.
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
    A.forEach((row, i) => { for (let j = 0; j < 3; j++) { r[j] += row[j] * y[i]; for (let k = 0; k < 3; k++) M[j][k] += row[j] * row[k]; } });
    const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det(M);
    if (Math.abs(D) < 1e-9) return null;
    return [0, 1, 2].map(c => det(M.map((row, i) => row.map((v, k) => (k === c ? r[i] : v)))) / D);
  }
  function model(props) {
    const out = {};
    BANDS.forEach(([b]) => {
      const pts = props.filter(p => p.area && p.bands[b].minutes != null)
        .map(p => ({ plow: p.area.plow / 1000, shovel: p.area.shovel / 1000, min: p.bands[b].minutes, p: p }));
      if (!pts.length) { out[b] = null; return; }
      const n = pts.length;
      const areas = pts.map(q => (q.plow + q.shovel) * 1000);
      const base = { n: n, drafts: pts.filter(q => q.p.area.draft).length, lo: Math.min.apply(null, areas), hi: Math.max.apply(null, areas) };
      if (n >= 4 && pts.some(q => q.shovel > 0) && pts.some(q => q.plow > 0)) {
        const x = solve3(pts.map(q => [1, q.plow, q.shovel]), pts.map(q => q.min));
        if (x && x.every(v => v >= 0) && (x[1] > 0 || x[2] > 0)) {
          out[b] = Object.assign(base, { how: 'apart', a: x[0], plowK: x[1], shovelK: x[2] });
          return;
        }
      }
      const xs = pts.map(q => q.plow + q.shovel), ys = pts.map(q => q.min);
      const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
      const vx = xs.reduce((s, v) => s + (v - mx) * (v - mx), 0);
      let a = 0, k = ys.reduce((s, v) => s + v, 0) / (xs.reduce((s, v) => s + v, 0) || 1);
      if (n >= 3 && vx > 0) {
        const slope = xs.reduce((s, v, i) => s + (v - mx) * (ys[i] - my), 0) / vx;
        const icpt = my - slope * mx;
        if (slope > 0 && icpt >= 0) { a = icpt; k = slope; }
      }
      out[b] = Object.assign(base, { how: a > 0 ? 'line' : 'ratio', a: a, plowK: k, shovelK: k });
    });
    return out;
  }
  const minutesFor = (f, plow, shovel) => f.a + f.plowK * plow / 1000 + f.shovelK * shovel / 1000;

  // ---------------------------------------------------------------- slope
  // The ground's height at the corners of each plow area, from the USGS (kept
  // on this device; heights don't change, and a corner it couldn't answer is
  // left a week), and the grade between the highest and lowest corner of the
  // steepest area. One look at a time, each height given up after 8 seconds,
  // and at most 60 new heights asked for in one go.
  let heights = null;
  function heightsKept() {
    if (heights) return heights;
    try { heights = JSON.parse(localStorage.getItem(ELEV_KEY) || '{}') || {}; } catch (e) { heights = {}; }
    return heights;
  }
  const keepHeights = () => { try { localStorage.setItem(ELEV_KEY, JSON.stringify(heights)); } catch (e) { /* full: asked again next time */ } };
  const keyOf = p => p[0].toFixed(5) + ',' + p[1].toFixed(5);
  async function heightAt(p, budget) {
    const kept = heightsKept();
    const k = keyOf(p), was = kept[k];
    if (typeof was === 'number') return was;
    if (was && was.fail && Date.now() - was.fail < ELEV_RETRY_MS) throw new Error('no height there');
    if (budget.left <= 0) throw new Error('later');
    budget.left--;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const stop = ctl ? setTimeout(() => ctl.abort(), ELEV_WAIT_MS) : null;
    try {
      const r = await fetch(ELEV_URL + '?x=' + p[1].toFixed(6) + '&y=' + p[0].toFixed(6) + '&units=Feet&wkid=4326', ctl ? { signal: ctl.signal } : {});
      if (!r.ok) throw new Error('elevation ' + r.status);
      const v = Number((await r.json()).value);
      if (!isFinite(v) || v < -1000) { kept[k] = { fail: Date.now() }; keepHeights(); throw new Error('no height there'); }
      kept[k] = Math.round(v * 10) / 10;
      keepHeights();
      return kept[k];
    } finally { if (stop) clearTimeout(stop); }
  }
  const feetBetween = (p, q) => {
    const lat0 = (p[0] + q[0]) / 2 * Math.PI / 180;
    const dx = (q[1] - p[1]) * 111320 * Math.cos(lat0), dy = (q[0] - p[0]) * 110540;
    return Math.hypot(dx, dy) * 3.28084;
  };
  // The steepest of the plow areas: {pct, rise, run}, or {none} when no area
  // runs MIN_RUN_FT between its highest and lowest corners.
  async function gradeOf(marks, budget) {
    budget = budget || { left: ELEV_PER_RUN };
    let best = null;
    for (const pts of marks) {
      const ps = pts.slice(0, CORNERS_PER_MARK);
      if (ps.length < 2) continue;
      const hs = [];
      for (const p of ps) hs.push(await heightAt(p, budget));
      let lo = 0, hi = 0;
      hs.forEach((h, i) => { if (h < hs[lo]) lo = i; if (h > hs[hi]) hi = i; });
      const run = feetBetween(ps[lo], ps[hi]);
      if (run < MIN_RUN_FT) continue;
      const g = { pct: Math.round((hs[hi] - hs[lo]) / run * 1000) / 10, rise: Math.round((hs[hi] - hs[lo]) * 10) / 10, run: Math.round(run) };
      if (!best || g.pct > best.pct) best = g;
    }
    return best || { none: true };
  }
  async function workOutGrades(props) {
    if (gradesRunning) return;
    gradesRunning = true;
    let changed = false;
    const budget = { left: ELEV_PER_RUN };
    try {
      for (const p of props) {
        if (!p.accountId || !p.area || !p.area.plowMarks.length) continue;
        const sig = p.area.plowMarks.map(m => m.map(keyOf).join(',')).join(';');
        const was = grades[p.accountId];
        if (was && was.sig === sig && !was.later) continue;
        try { grades[p.accountId] = Object.assign({ sig: sig }, await gradeOf(p.area.plowMarks, budget)); }
        catch (e) { grades[p.accountId] = { sig: sig, failed: true, later: e && e.message === 'later' }; }
        changed = true;
        if (budget.left <= 0) break;
      }
    } finally { gradesRunning = false; }
    if (changed) render();
  }

  // -------------------------------------------------------------- drawing
  function properties(visits) {
    const accts = (window.YDSnow && YDSnow.accounts()) || {};
    const by = {};
    visits.forEach(v => {
      const key = v.accountId || 'n:' + words(v.name).join(' ');
      (by[key] = by[key] || { key: key, accountId: v.accountId, name: v.accountId ? (accts[v.accountId] || {}).name || v.name : v.name, visits: [] }).visits.push(v);
    });
    // Today's accounts with no visits yet still show, with their map.
    Object.keys(accts).forEach(id => {
      if (accts[id].active === false || by[id]) return;
      by[id] = { key: id, accountId: id, name: accts[id].name || id, visits: [] };
    });
    return Object.values(by).map(p => Object.assign(p, {
      bands: byBand(p.visits), area: p.accountId ? areasOf(p.accountId) : null,
      now: p.accountId && window.YDSnow ? YDSnow.priceVisit(p.accountId, 2, 0, 2, false) : null,
      perHour: median(p.visits.filter(timed).map(v => v.cents / v.minutes * 60)),
      drive: median(p.visits.filter(v => withDrive(v) && v.drive > v.minutes).map(v => v.drive - v.minutes)),
    })).sort((a, b) => (b.accountId ? 1 : 0) - (a.accountId ? 1 : 0) || b.visits.length - a.visits.length || String(a.name).localeCompare(String(b.name)));
  }

  function bandTiles(bb) {
    return '<div class="ss-tiles">' + BANDS.map(([b, label]) => {
      const x = bb[b];
      const from = [x.sheet ? x.sheet + ' from your spreadsheet' : '', x.storms ? x.storms + ' from Job Hub storms' : ''].filter(Boolean).join(' · ');
      return '<div class="ss-tile"><div class="ss-tile-h">' + label + '</div>' +
        (x.visits ? '<div class="ss-big">' + (x.minutes != null ? Math.round(x.minutes) + ' min' : '—') + '</div>' +
          '<div class="ss-sub">on site, usual visit</div>' +
          '<div class="ss-line">' + (x.cents != null ? money(x.cents) + ' usual price' : '') + '</div>' +
          '<div class="ss-line">' + (x.perHour != null ? money(x.perHour) + ' an hour on site' : '') + '</div>' +
          (x.perHourDrive != null ? '<div class="ss-line">' + money(x.perHourDrive) + ' an hour with the drive</div>' : '') +
          '<div class="ss-sub">' + x.visits + ' visit' + (x.visits === 1 ? '' : 's') + (x.timed !== x.visits ? ', ' + x.timed + ' timed' : '') +
            (from ? ' (' + from + ')' : '') + '</div>'
          : '<div class="ss-sub">No visits yet</div>') + '</div>';
    }).join('') + '</div>' +
      '<p class="ss-note">An hour is the whole crew’s, as it came (one or two people); the drive is counted only where your sheet kept the time with the drive.</p>';
  }

  function calcHtml(bb, m, props) {
    const plow = Math.max(0, Number(calc.plow) || 0), shovel = Math.max(0, Number(calc.shovel) || 0), area = plow + shovel;
    const noMap = props.filter(p => p.accountId && !p.area && p.visits.some(timed)).map(p => p.name);
    let out = '';
    if (!BANDS.some(([b]) => m[b])) {
      out = '<p class="ss-note">It learns how long a square foot takes from properties that have both a property map and timed visits. ' +
        (noMap.length ? 'Accounts with timed visits but no map yet: ' + noMap.map(esc).join(', ') + '. ' : '') +
        'Draw their maps on the Route part (each account’s “Draw its map”), or let Claude draft them all there.</p>';
    } else if (!area) {
      out = '<p class="ss-note">Type the square feet from a property map (or measured) to see minutes and a price.</p>';
    } else {
      // His own properties near that size first: real prices to check against.
      const near = props.filter(p => p.area && p.now && p.now.totalCents && Math.abs(p.area.plow + p.area.shovel - area) <= area * 0.35)
        .sort((x, y) => Math.abs(x.area.plow + x.area.shovel - area) - Math.abs(y.area.plow + y.area.shovel - area)).slice(0, 4);
      if (near.length) out += '<p class="ss-near">Your accounts near that size: ' + near.map(p => esc(p.name) + ' (' +
        Math.round(p.area.plow + p.area.shovel).toLocaleString() + ' sq ft, ' + money(p.now.totalCents) + ' for 2")').join(' · ') + '</p>';
      out += '<div class="ss-calc-out">' + BANDS.map(([b, label]) => {
        const f = m[b], rate = bb[b].perHour;
        if (!f || rate == null) return '<div class="ss-calc-row"><b>' + label + '</b><span>Not enough visits yet</span></div>';
        const mins = minutesFor(f, plow, shovel);
        const cents = round5(mins / 60 * rate);
        const lo = bb[b].perHourLo != null ? round5(mins / 60 * bb[b].perHourLo) : null, hi = bb[b].perHourHi != null ? round5(mins / 60 * bb[b].perHourHi) : null;
        const rough = f.n < FEW;
        const outside = area < f.lo * 0.7 ? ' · smaller than any property it learned from' : area > f.hi * 1.3 ? ' · bigger than any property it learned from' : '';
        return '<div class="ss-calc-row' + (rough ? ' ss-rough' : '') + '"><b>' + label + '</b><span>about ' + Math.max(1, Math.round(mins)) + ' min on site · ' +
          (rough ? 'rough guess ' : '') + '<strong>' + money(cents) + '</strong> a push' +
          (lo != null && hi != null && hi > lo ? ' (your usual rates give ' + money(lo) + '–' + money(hi) + ')' : '') +
          '<span class="ss-sub"> · learned from ' + f.n + ' propert' + (f.n === 1 ? 'y' : 'ies') + (f.drafts ? ', ' + f.drafts + ' of them Claude’s map drafts not checked yet' : '') + outside + '</span></span></div>';
      }).join('') + '</div>';
      const used = BANDS.map(([b]) => m[b]).find(Boolean);
      if (used) out += '<p class="ss-note">' + (used.how === 'apart' ? 'Plow and shovel are timed apart. ' :
        'Plow and shovel square feet are added together until four properties with both a map and visits let them be timed apart' +
        (used.how === 'line' ? '' : ', and a set time to get going shows once three have both') + '. ') +
        'The price is minutes at your usual rate an hour on site for that depth; salt, a steep drive and the inch rates over 3" aren’t in it.</p>';
    }
    return '<div class="ss-calc">' +
      '<div class="ss-calc-h">🧮 Price a property</div>' +
      '<div class="ss-calc-in">' +
        '<label>Plow (sq ft)<input type="number" inputmode="numeric" min="0" step="10" id="ssPlow" value="' + esc(calc.plow) + '" oninput="ssCalc()"></label>' +
        '<label>Shovel (sq ft)<input type="number" inputmode="numeric" min="0" step="10" id="ssShovel" value="' + esc(calc.shovel) + '" oninput="ssCalc()"></label>' +
      '</div><div id="ssCalcOut">' + out + '</div></div>';
  }

  function gradeWords(g) {
    if (!g || g.failed) return '';
    if (g.none) return ' · too short to read a grade';
    return ' · ' + (g.pct >= STEEP ? '⚠️ steep, ' : '') + 'about ' + g.pct + '% grade (' + g.rise + ' ft over ' + g.run + ' ft)';
  }
  function propHtml(p) {
    const lines = BANDS.map(([b, label]) => {
      const x = p.bands[b];
      if (!x.visits) return '';
      return '<div class="ss-pline"><span>' + label + '</span><span>' + x.visits + '× · ' + (x.minutes != null ? Math.round(x.minutes) + ' min' : 'no times') +
        (x.cents != null ? ' · ' + money(x.cents) : '') + '</span></div>';
    }).join('');
    const map = p.area ? '🗺️ ' + Math.round(p.area.plow).toLocaleString() + ' sq ft plow' + (p.area.shovel ? ' · ' + Math.round(p.area.shovel).toLocaleString() + ' shovel' : '') +
      (p.area.draft ? ' (Claude’s draft)' : '') + gradeWords(p.accountId ? grades[p.accountId] : null) : (p.accountId ? 'No property map yet' : '');
    return '<div class="ss-prop">' +
      '<div class="ss-prop-h"><b>' + esc(p.name) + '</b>' + (p.now && p.now.totalCents ? '<span>' + money(p.now.totalCents) + ' for 2" now</span>' : p.accountId ? '' : '<span class="ss-old">not on the route now</span>') + '</div>' +
      (lines || '<div class="ss-sub">No visits yet</div>') +
      (p.perHour != null ? '<div class="ss-pline"><span>An hour on site</span><span>' + money(p.perHour) + '</span></div>' : '') +
      (p.drive != null ? '<div class="ss-pline"><span>Drive to it</span><span>about ' + Math.round(p.drive) + ' min</span></div>' : '') +
      (map ? '<div class="ss-sub">' + map + '</div>' : '') + '</div>';
  }

  async function render() {
    const wrap = el('snowStatsWrap');
    const section = el('snowStatsSection');
    if (!wrap || !section) return;
    if (!sees() || !(window.YDAuth && YDAuth.user)) { section.hidden = true; wrap.innerHTML = ''; return; }
    if (drawing) { again = true; return; }
    drawing = true;
    try {
      await readHistory();
      if (Date.now() - liveAt > 10 * 60000) await readLive();
      const visits = allVisits();
      section.hidden = false;
      const seasons = Array.from(new Set(visits.map(v => v.season))).filter(Boolean).sort();
      const badge = el('snowStatsBadge');
      if (badge) badge.textContent = visits.length ? visits.length + ' visits' : '';
      const bb = byBand(visits);
      const props = properties(visits);
      const m = model(props);
      const typing = document.activeElement && /^ss(Plow|Shovel)$/.test(document.activeElement.id) ? document.activeElement.id : null;
      const sheet = visits.filter(v => v.from === 'sheet').length, storms = visits.length - sheet;
      wrap.innerHTML =
        '<p class="ss-note">' + (visits.length
          ? 'From ' + seasons.join(', ') + ': ' + [sheet ? sheet + ' visits from your snow spreadsheet' : '', storms ? storms + ' from storms closed in Job Hub' : ''].filter(Boolean).join(' and ') +
            '. Every storm closed from now on adds to it by itself.'
          : 'Nothing yet. Every storm closed in Job Hub adds to this by itself.') +
          (visits.some(v => v.copied) ? ' Minutes on days the sheet repeats an earlier day’s word for word are left out of the times.' : '') + '</p>' +
        bandTiles(bb) +
        calcHtml(bb, m, props) +
        '<div class="ss-h">By property</div>' +
        '<div class="ss-props">' + props.map(propHtml).join('') + '</div>';
      if (typing) { const box = el(typing); if (box) { box.focus(); const n = box.value.length; try { box.setSelectionRange(n, n); } catch (e) { /* number boxes */ } } }
      workOutGrades(props);
    } finally {
      drawing = false;
      if (again) { again = false; setTimeout(render, 0); }
    }
  }

  // Typing in the calculator redraws only its answer, so the box keeps its place.
  window.ssCalc = function () {
    calc.plow = (el('ssPlow') || {}).value || '';
    calc.shovel = (el('ssShovel') || {}).value || '';
    const out = el('ssCalcOut');
    if (!out) return;
    const visits = allVisits(), bb = byBand(visits), props = properties(visits);
    const tmp = document.createElement('div');
    tmp.innerHTML = calcHtml(bb, model(props), props);
    const fresh = tmp.querySelector('#ssCalcOut');
    if (fresh) out.innerHTML = fresh.innerHTML;
  };

  let timer = null;
  const soon = () => { clearTimeout(timer); timer = setTimeout(render, 600); };
  document.addEventListener('yd-auth', () => {
    // A sign-out forgets everything read for whoever was signed in.
    if (!(window.YDAuth && YDAuth.user)) { history = null; historyTried = false; live = []; liveAt = 0; grades = {}; calc = { plow: '', shovel: '' }; }
    soon();
  });
  document.addEventListener('yd-snow-accounts', soon);
  document.addEventListener('yd-billing-changed', () => { liveAt = 0; soon(); });

  window.YDSnowStats = { render: render, matchAccount: matchAccount, model: model, byBand: byBand, gradeOf: gradeOf, minutesFor: minutesFor, _visits: allVisits };
})();

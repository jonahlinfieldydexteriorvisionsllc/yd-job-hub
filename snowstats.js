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
// makes it better. Only for whoever sees snow prices.
(function () {
  const el = id => document.getElementById(id);
  const sees = () => typeof ydCan === 'function' && (ydCan('snowPrices', 'see') || ydCan('billing', 'see'));
  const BANDS = [['1-3', '1–3"'], ['3-6', '3–6"'], ['6+', 'Over 6"']];
  const bandOf = inches => (inches == null || !isFinite(inches) ? null : inches <= 3 ? '1-3' : inches <= 6 ? '3-6' : '6+');
  const ELEV_URL = 'https://epqs.nationalmap.gov/v1/json';
  const ELEV_KEY = 'ydjobhub_elevations';
  const MOST_CORNERS = 12;           // heights asked for one property's plow areas, at most
  const STEEP = 8;                   // percent: a drive steeper than this is said to be steep

  let history = null;                // settings/snowHistory, once read
  let historyTried = false;
  let live = [];                     // this Job Hub's closed storms, flattened
  let liveAt = 0;
  let calc = { plow: '', shovel: '' };
  let grades = {};                   // accountId -> {pct, from, to} | null (none to work out)
  let drawing = false, again = false;

  // ------------------------------------------------------------ matching
  // A name on his old sheet to one of today's accounts: "Anne Smith" is
  // "Ann Smith", "J Pat Doe // Lee Robi" (cut off in the sheet) is
  // "J Pat Doe / Lee Robinson". Two words alike, or the same last name with
  // the same first letter; the only one that fits, or none.
  const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter(w => w && ['and', 'the', 'llc', 'inc'].indexOf(w) === -1);
  const alike = (x, y) => x === y || (x.length >= 4 && y.length >= 4 && (x.indexOf(y) === 0 || y.indexOf(x) === 0));
  function matchAccount(name, accts) {
    const h = words(name);
    if (!h.length) return null;
    let best = null, bestScore = 0, tie = false;
    accts.forEach(a => {
      const t = words(String(a.name || '').split(/\s[—–-]\s/)[0]);
      if (!t.length) return;
      const score = h.filter(x => t.some(y => alike(x, y))).length;
      const sameLast = h.length > 1 && t.length > 1 && h[h.length - 1] === t[t.length - 1] && h[0][0] === t[0][0];
      const ok = score >= 2 || (h.length === 1 && t.length === 1 && score === 1) || sameLast;
      if (!ok) return;
      const s = Math.max(score, sameLast ? 2 : 0);
      if (s > bestScore) { best = a.id; bestScore = s; tie = false; }
      else if (s === bestScore) tie = true;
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
    try { history = await YDDb.get('settings', 'snowHistory'); }
    catch (e) { historyTried = false; console.warn('[snow numbers] history not read:', e); }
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
  const money = c => (typeof fmtMoney === 'function' ? fmtMoney(c / 100) : '$' + (c / 100).toFixed(2));
  const round5 = c => Math.round(c / 500) * 500;

  // The areas on a property's map: plow and shovel, measured on site where typed.
  function areasOf(id) {
    const a = window.YDSnow && YDSnow.accounts()[id];
    if (!a || !window.YDSnowMap || !YDSnowMap.marksOf) return null;
    const marks = YDSnowMap.marksOf(a);
    if (!marks.length) return null;
    const size = m => (m.measured > 0 ? m.measured : YDSnowMap.sqFt(m.pts));
    const sum = kind => marks.filter(m => m.kind === kind).reduce((s, m) => s + size(m), 0);
    const plow = sum('plow'), shovel = sum('shovel');
    if (!(plow + shovel > 0)) return null;
    return { plow: plow, shovel: shovel, draft: !!(a.siteMap && a.siteMap.draft), corners: marks.filter(m => m.kind === 'plow').reduce((l, m) => l.concat(m.pts), []) };
  }

  // Per depth: minutes on site, the price, and what an hour on site earns.
  function byBand(visits) {
    const out = {};
    BANDS.forEach(([b]) => {
      const vs = visits.filter(v => v.band === b);
      const t = vs.filter(timed);
      out[b] = {
        visits: vs.length, timed: t.length, minutes: median(t.map(v => v.minutes)), cents: median(vs.map(v => v.cents)),
        perHour: median(t.map(v => v.cents / v.minutes * 60)),
        perHourLo: quart(t.map(v => v.cents / v.minutes * 60), 0.25), perHourHi: quart(t.map(v => v.cents / v.minutes * 60), 0.75),
      };
    });
    return out;
  }

  // Square feet to minutes, per depth: a straight line through the
  // properties that have both a map and timed visits (minutes = a set time to
  // get going + so long a thousand square feet); with fewer than three, or a
  // line that makes no sense, minutes for each thousand square feet alone.
  function model(props) {
    const out = {};
    BANDS.forEach(([b]) => {
      const pts = props.filter(p => p.area && p.bands[b].minutes != null).map(p => [(p.area.plow + p.area.shovel) / 1000, p.bands[b].minutes, p]);
      if (!pts.length) { out[b] = null; return; }
      const n = pts.length;
      const mx = pts.reduce((s, p) => s + p[0], 0) / n, my = pts.reduce((s, p) => s + p[1], 0) / n;
      const vx = pts.reduce((s, p) => s + (p[0] - mx) * (p[0] - mx), 0);
      let a = 0, k = pts.reduce((s, p) => s + p[1], 0) / pts.reduce((s, p) => s + p[0], 0);
      if (n >= 3 && vx > 0) {
        const slope = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / vx;
        const icpt = my - slope * mx;
        if (slope > 0 && icpt >= 0) { a = icpt; k = slope; }
      }
      out[b] = { a: a, k: k, n: n, line: a > 0, names: pts.map(p => p[2].name) };
    });
    return out;
  }

  // ---------------------------------------------------------------- slope
  // The ground's height at each corner of the plow areas, from the USGS
  // (kept on this device; heights don't change), and the grade between the
  // highest and the lowest corner.
  let heights = null;
  function heightsKept() {
    if (heights) return heights;
    try { heights = JSON.parse(localStorage.getItem(ELEV_KEY) || '{}') || {}; } catch (e) { heights = {}; }
    return heights;
  }
  const keyOf = p => p[0].toFixed(5) + ',' + p[1].toFixed(5);
  async function heightAt(p) {
    const kept = heightsKept();
    const k = keyOf(p);
    if (kept[k] != null) return kept[k];
    const r = await fetch(ELEV_URL + '?x=' + p[1].toFixed(6) + '&y=' + p[0].toFixed(6) + '&units=Feet&wkid=4326');
    if (!r.ok) throw new Error('elevation ' + r.status);
    const v = Number((await r.json()).value);
    if (!isFinite(v) || v < -1000) throw new Error('no height there');
    kept[k] = Math.round(v * 10) / 10;
    try { localStorage.setItem(ELEV_KEY, JSON.stringify(kept)); } catch (e) { /* full: asked again next time */ }
    return kept[k];
  }
  const feetBetween = (p, q) => {
    const lat0 = (p[0] + q[0]) / 2 * Math.PI / 180;
    const dx = (q[1] - p[1]) * 111320 * Math.cos(lat0), dy = (q[0] - p[0]) * 110540;
    return Math.hypot(dx, dy) * 3.28084;
  };
  async function gradeOf(id, corners) {
    const pts = corners.slice(0, MOST_CORNERS);
    if (pts.length < 2) return null;
    const hs = [];
    for (const p of pts) hs.push(await heightAt(p));
    let lo = 0, hi = 0;
    hs.forEach((h, i) => { if (h < hs[lo]) lo = i; if (h > hs[hi]) hi = i; });
    const run = feetBetween(pts[lo], pts[hi]);
    if (run < 15) return { pct: 0, rise: hs[hi] - hs[lo] };
    return { pct: Math.round((hs[hi] - hs[lo]) / run * 1000) / 10, rise: Math.round((hs[hi] - hs[lo]) * 10) / 10 };
  }
  async function workOutGrades(props) {
    let changed = false;
    for (const p of props) {
      if (!p.accountId || !p.area || !p.area.corners.length) continue;
      const sig = p.area.corners.map(keyOf).join(';');
      if (grades[p.accountId] && grades[p.accountId].sig === sig) continue;
      try { grades[p.accountId] = Object.assign({ sig: sig }, await gradeOf(p.accountId, p.area.corners)); changed = true; }
      catch (e) { grades[p.accountId] = { sig: sig, failed: true }; }
    }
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
      drive: median(p.visits.filter(v => v.drive != null && v.minutes != null && v.drive > v.minutes && !v.copied).map(v => v.drive - v.minutes)),
    })).sort((a, b) => (b.accountId ? 1 : 0) - (a.accountId ? 1 : 0) || b.visits.length - a.visits.length || String(a.name).localeCompare(String(b.name)));
  }

  function bandTiles(bb) {
    return '<div class="ss-tiles">' + BANDS.map(([b, label]) => {
      const x = bb[b];
      return '<div class="ss-tile"><div class="ss-tile-h">' + label + '</div>' +
        (x.visits ? '<div class="ss-big">' + (x.minutes != null ? Math.round(x.minutes) + ' min' : '—') + '</div>' +
          '<div class="ss-sub">on site, usual visit</div>' +
          '<div class="ss-line">' + (x.cents != null ? money(x.cents) + ' usual price' : '') + '</div>' +
          '<div class="ss-line">' + (x.perHour != null ? money(x.perHour) + ' an hour on site' : '') + '</div>' +
          '<div class="ss-sub">' + x.visits + ' visit' + (x.visits === 1 ? '' : 's') + (x.timed !== x.visits ? ', ' + x.timed + ' timed' : '') + '</div>'
          : '<div class="ss-sub">No visits yet</div>') + '</div>';
    }).join('') + '</div>';
  }

  function calcHtml(bb, m, props) {
    const plow = Number(calc.plow) || 0, shovel = Number(calc.shovel) || 0, area = plow + shovel;
    const mapped = props.filter(p => p.area && p.visits.some(timed)).length;
    const withVisits = props.filter(p => p.accountId && p.visits.some(timed)).length;
    let out = '';
    if (!BANDS.some(([b]) => m[b])) {
      out = '<p class="ss-note">It learns how long a square foot takes from properties that have both a property map and timed visits. ' +
        (withVisits ? withVisits + ' of your accounts have timed visits; ' + (mapped ? mapped : 'none') + ' of them have a map yet. ' : '') +
        'Draw their maps on the Route part (each account’s “Draw its map”), or let Claude draft them all there.</p>';
    } else if (!area) {
      out = '<p class="ss-note">Type the square feet from a property map (or measured) to see minutes and a price.</p>';
    } else {
      out = '<div class="ss-calc-out">' + BANDS.map(([b, label]) => {
        const f = m[b], rate = bb[b].perHour;
        if (!f || rate == null) return '<div class="ss-calc-row"><b>' + label + '</b><span>Not enough visits yet</span></div>';
        const mins = f.a + f.k * area / 1000;
        const cents = round5(mins / 60 * rate);
        const lo = bb[b].perHourLo != null ? round5(mins / 60 * bb[b].perHourLo) : null, hi = bb[b].perHourHi != null ? round5(mins / 60 * bb[b].perHourHi) : null;
        return '<div class="ss-calc-row"><b>' + label + '</b><span>about ' + Math.max(1, Math.round(mins)) + ' min on site · <strong>' + money(cents) + '</strong> a push' +
          (lo != null && hi != null && hi > lo ? ' (your accounts: ' + money(lo) + '–' + money(hi) + ')' : '') + '</span></div>';
      }).join('') + '</div>';
      // His own properties near that size, to check it against.
      const near = props.filter(p => p.area && p.now && p.now.totalCents && Math.abs(p.area.plow + p.area.shovel - area) <= area * 0.35)
        .sort((x, y) => Math.abs(x.area.plow + x.area.shovel - area) - Math.abs(y.area.plow + y.area.shovel - area)).slice(0, 4);
      if (near.length) out += '<p class="ss-note">Your accounts near that size: ' + near.map(p => esc(p.name) + ' (' +
        Math.round(p.area.plow + p.area.shovel).toLocaleString() + ' sq ft, ' + money(p.now.totalCents) + ' for 2")').join(' · ') + '</p>';
      const used = BANDS.map(([b]) => m[b]).find(Boolean);
      if (used) out += '<p class="ss-note">Learned from ' + used.n + ' propert' + (used.n === 1 ? 'y' : 'ies') + ' with a map and timed visits' +
        (used.line ? '' : ' (minutes per thousand square feet; a set time to get going shows once three or more have both)') +
        '. A price an hour on site is your usual for that depth.</p>';
    }
    return '<div class="ss-calc">' +
      '<div class="ss-calc-h">🧮 Price a property</div>' +
      '<div class="ss-calc-in">' +
        '<label>Plow (sq ft)<input type="number" inputmode="numeric" min="0" step="10" id="ssPlow" value="' + esc(calc.plow) + '" oninput="ssCalc()"></label>' +
        '<label>Shovel (sq ft)<input type="number" inputmode="numeric" min="0" step="10" id="ssShovel" value="' + esc(calc.shovel) + '" oninput="ssCalc()"></label>' +
      '</div><div id="ssCalcOut">' + out + '</div></div>';
  }

  function propHtml(p) {
    const lines = BANDS.map(([b, label]) => {
      const x = p.bands[b];
      if (!x.visits) return '';
      return '<div class="ss-pline"><span>' + label + '</span><span>' + x.visits + '× · ' + (x.minutes != null ? Math.round(x.minutes) + ' min' : 'no times') +
        (x.cents != null ? ' · ' + money(x.cents) : '') + '</span></div>';
    }).join('');
    const g = p.accountId ? grades[p.accountId] : null;
    const map = p.area ? '🗺️ ' + Math.round(p.area.plow).toLocaleString() + ' sq ft plow' + (p.area.shovel ? ' · ' + Math.round(p.area.shovel).toLocaleString() + ' shovel' : '') +
      (p.area.draft ? ' (Claude’s draft)' : '') +
      (g && g.pct != null && !g.failed ? ' · ' + (g.pct >= STEEP ? '⚠️ steep, ' : '') + 'about ' + g.pct + '% grade' : '') : (p.accountId ? 'No property map yet' : '');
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
      wrap.innerHTML =
        '<p class="ss-note">' + (visits.length
          ? 'From ' + seasons.join(', ') + ': ' + (history ? 'last winters from your snow spreadsheet' : '') + (history && live.length ? ' and ' : '') +
            (live.length ? 'storms closed in Job Hub' : '') + '. Every storm closed from now on adds to it by itself.'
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
  document.addEventListener('yd-auth', soon);
  document.addEventListener('yd-snow-accounts', soon);
  document.addEventListener('yd-billing-changed', () => { liveAt = 0; soon(); });

  window.YDSnowStats = { render: render, matchAccount: matchAccount, model: model, byBand: byBand, gradeOf: gradeOf, _visits: allVisits };
})();

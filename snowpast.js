// Past seasons and past clients: every winter on Jonah's snow spreadsheet,
// to look back at. Nothing here is a client or an account.
//
// Jonah (30 Nov 2026): "i have a spread sheet titled yard dudes snow removal.
// i want all the info from it pulled into job hub best you can. dont add
// clients just make it so i can better view previous years and previous
// clients."
//
// The sheet was read once, by a chat, into snowPast/{season} (each winter's
// clients as the sheet had them: address, contact, prices, notes; and every
// snow day with what each one was billed and how long it took), snowPast/
// index (which winters there are) and snowPast/sheet (the notes, wording and
// ideas kept beside them, the owner's alone). Whoever sees snow prices reads
// them (firestore.rules); the crew never. Nothing is added to the route:
// today's accounts stay what they are, and a past client who is one of them
// only points to its card (and its card to its past seasons). Which account
// that is gets worked out from the name or the address each time; a wrong or
// missing one is set by hand (snowPast/links).
//
// settings/snowHistory (snowstats.js, the numbers for quoting) is left as it
// is: it holds the same winters' timed visits in its own shape.
(function () {
  const el = id => document.getElementById(id);
  const sees = () => typeof ydCan === 'function' && (ydCan('snowPrices', 'see') || ydCan('billing', 'see'));
  // Setting which account a past client is: whoever may change the Snow tab
  // and sees its prices, as for an account's own form (snow.js).
  const canLink = () => !!(window.YDAuth && YDAuth.isOwner) || (typeof ydCan === 'function' && ydCan('snow', 'change') && sees());
  const money = c => (typeof fmtMoney === 'function' ? fmtMoney((c || 0) / 100) : '$' + ((c || 0) / 100).toFixed(2));
  const sid = s => String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '');
  const LIST_MAX = 60;               // clients listed before "Show all"

  let data = null;                   // {index, seasons: {key: doc}, sheet, links}
  let loading = false, tried = false, failed = false;
  let state = { view: 'season', season: '', pk: '', q: '', all: false, linking: false };
  const opened = new Set();          // snow days folded open, so a redraw keeps them

  // --------------------------------------------------------------- reading
  async function load() {
    if (loading || !window.YDDb || !(window.YDAuth && YDAuth.user) || !sees()) return;
    loading = true; tried = true;
    const uid = YDAuth.user.uid;
    const stillThem = () => !!(window.YDAuth && YDAuth.user && YDAuth.user.uid === uid);
    try {
      const index = await YDDb.get('snowPast', 'index');
      if (!stillThem()) return;
      if (!index || !Array.isArray(index.seasons)) { data = null; failed = false; return; }
      // A season that couldn't be read (no signal, nothing cached yet) is
      // said on the screen and read again later, never quietly left out.
      let missing = 0;
      const docs = await Promise.all(index.seasons.map(k => YDDb.get('snowPast', k).catch(() => { missing++; return null; })));
      const seasons = {};
      index.seasons.forEach((k, i) => { if (docs[i] && Array.isArray(docs[i].clients)) seasons[k] = docs[i]; });
      // The sheet's own notes and the pay beside a winter are the owner's
      // alone (the rules refuse anyone else, so it isn't asked for).
      const sheet = YDAuth.isOwner ? await YDDb.get('snowPast', 'sheet').catch(() => null) : null;
      let again = false;
      const links = await YDDb.get('snowPast', 'links').catch(() => { again = true; return null; });
      // Whoever was signed in when this began, still: else it's theirs, not this person's.
      if (!stillThem()) return;
      data = { index: index, seasons: seasons, sheet: sheet, links: (links && links.links) || {}, missing: missing, again: again };
      failed = false;
      people = null; matchSig = '';
      if (!state.season || !seasons[state.season]) state.season = firstSeason();
    } catch (e) {
      // No access, or nothing read yet with no signal: hidden, and asked
      // again on the next sign-in or when the signal comes back.
      failed = true; tried = !!(e && e.code === 'permission-denied');
      console.warn('[past seasons] not read:', e);
    } finally {
      loading = false;
      // Someone else signed in while this was reading: read theirs instead.
      if (!stillThem() && window.YDAuth && YDAuth.user) setTimeout(load, 0);
    }
    if (!stillThem()) return;
    render();
    // Today's cards show their past seasons once these are in.
    if (window.YDSnow && YDSnow.render) YDSnow.render();
  }

  const seasonKeys = () => (data ? data.index.seasons.filter(k => data.seasons[k]) : []);
  const priceListOnly = k => !!(data && data.seasons[k] && data.seasons[k].priceList);
  // The newest winter that was worked, not the sheet's price list for this one.
  const firstSeason = () => seasonKeys().find(k => !priceListOnly(k)) || seasonKeys()[0] || '';
  const labelOf = k => (data && data.seasons[k] && data.seasons[k].label) || String(k).replace('-', '–');
  // Jonah (30 Nov 2026): "every snow bill from every year has been paid in
  // full" -- said once on the index, not guessed.
  const paidInFull = () => !!(data && data.index && data.index.paidInFull);
  const billedWord = () => (paidInFull() ? 'billed, all paid' : 'billed');

  // ---------------------------------------------------------------- people
  // One past client across every winter: the sheet's own key (the reading
  // decided which names are one client), each winter's row and visits.
  let people = null;
  function allPeople() {
    if (people) return people;
    const by = {};
    seasonKeys().forEach(k => {
      const s = data.seasons[k];
      const visits = Array.isArray(s.visits) ? s.visits : [];
      const storms = Array.isArray(s.storms) ? s.storms : [];
      (s.clients || []).forEach((c, i) => {
        if (!c || !c.pk) return;
        const p = by[c.pk] = by[c.pk] || { pk: c.pk, name: c.name || c.pk, seasons: [], cents: 0, visits: 0 };
        const mine = visits.filter(v => v && v.c === i).map(v => ({ v: v, st: storms[v.s] || {} }));
        const cents = mine.reduce((t, x) => t + (x.v.cents > 0 ? x.v.cents : 0), 0);
        p.seasons.push({ key: k, label: labelOf(k), c: c, visits: mine, cents: cents, priceList: !!s.priceList });
        p.cents += cents; p.visits += mine.length;
      });
    });
    // Newest winter first in each; the list newest client first, then by name.
    const order = seasonKeys();
    const rank = k => { const m = /^(\d{4})/.exec(k); return m ? +m[1] : 0; };
    Object.values(by).forEach(p => { p.seasons.sort((a, b) => rank(b.key) - rank(a.key)); p.last = rank(p.seasons[0].key); });
    people = Object.values(by).sort((a, b) => b.last - a.last || String(a.name).localeCompare(String(b.name)));
    people.order = order;
    return people;
  }
  const personOf = pk => allPeople().find(p => p.pk === pk) || null;
  const worked = p => p.seasons.filter(s => !s.priceList);
  const yearsWords = p => {
    const w = worked(p).map(s => s.label).reverse();
    return w.length ? w.join(' · ') : 'Price list only';
  };

  // -------------------------------------------------------- today's accounts
  // A street the same however it was typed: "12-14 Oak Tr" and "12-14 oak
  // trail, Town" agree. What follows the street's kind (a town, a ZIP) is
  // kept apart as the town words, so the same street in two towns never
  // reads as one house.
  const TYPES = { st: 'street', str: 'street', rd: 'road', ave: 'avenue', av: 'avenue', dr: 'drive', ln: 'lane', ct: 'court',
    cir: 'circle', crcl: 'circle', tr: 'trail', trl: 'trail', ter: 'terrace', terr: 'terrace', pl: 'place', blvd: 'boulevard',
    pkwy: 'parkway', hwy: 'highway', n: 'north', s: 'south', e: 'east', w: 'west' };
  const ENDS = { street: 1, road: 1, avenue: 1, drive: 1, lane: 1, court: 1, circle: 1, trail: 1, terrace: 1, place: 1,
    boulevard: 1, parkway: 1, highway: 1, way: 1 };
  function streetParts(s) {
    const w = String(s || '').toLowerCase().replace(/,/g, ' , ').replace(/[^a-z0-9 ,-]+/g, ' ').split(/\s+/).filter(Boolean);
    const num = w.length ? /^(\d+)/.exec(w[0]) : null;
    if (!num) return { key: '', town: '' };
    const rest = [];
    let i = 1;
    for (; i < w.length; i++) {
      if (w[i] === ',') { i++; break; }
      const x = TYPES[w[i]] || w[i].replace(/-/g, '');
      if (!x) continue;
      rest.push(x);
      if (ENDS[x] && rest.length >= 2) { i++; break; }
    }
    const town = w.slice(i).filter(x => x !== ',' && x !== 'wi' && x !== 'wisconsin' && !/^\d/.test(x)).join(' ');
    return { key: rest.length ? num[1] + ' ' + rest.join(' ') : '', town: town };
  }
  const streetKey = s => streetParts(s).key;
  const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // A name on the sheet to one of today's accounts, strictly (a wrong match
  // would put this client's phone and prices one tap from someone else's
  // card): the last names the same word, and the first names the same or one
  // the start of the other ("Rob" / "Robert"), so "Dan" is never "Dave"; a
  // one-word name only its exact self. Two that fit as well: none.
  const STOP = { and: 1, the: 1, llc: 1, inc: 1 };
  const nameWords = s => normName(s).split(' ').filter(w => w && !STOP[w]);
  function nameMatch(name, accts) {
    const h = nameWords(name);
    if (!h.length) return null;
    const hits = accts.filter(a => {
      const t = nameWords(String(a.name || '').split(/\s[—–-]\s/)[0]);
      if (!t.length) return false;
      if (h.length === 1 || t.length === 1) return h.length === 1 && t.length === 1 && h[0] === t[0];
      const f = h[0], g = t[0];
      const firstOk = f === g || (Math.min(f.length, g.length) >= 3 && (f.indexOf(g) === 0 || g.indexOf(f) === 0));
      return firstOk && h[h.length - 1] === t[t.length - 1];
    });
    return hits.length === 1 ? hits[0].id : null;
  }
  // Which of today's accounts a past client is: set by hand first ("none"
  // = not one of them), then by any name the sheet wrote for them, then by
  // the address of a winter that names one (not when the town the sheet
  // wrote is another than the account's). {id, how} or null.
  let matchSig = '', matches = {};
  function matchesNow() {
    const accts = (window.YDSnow && YDSnow.accounts()) || {};
    const list = Object.keys(accts).map(id => ({ id: id, name: accts[id].name, key: streetKey(accts[id].street || accts[id].address),
      town: normName(accts[id].town || streetParts(accts[id].address).town) }));
    const sig = JSON.stringify([list, data ? data.links : null, seasonKeys()]);
    if (sig === matchSig) return matches;
    matchSig = sig; matches = {};
    if (!data) return matches;
    allPeople().forEach(p => {
      const hand = data.links[p.pk];
      if (hand === 'none') { matches[p.pk] = { id: null, how: 'hand' }; return; }
      if (hand && accts[hand]) { matches[p.pk] = { id: hand, how: 'hand' }; return; }
      const names = [p.name];
      p.seasons.forEach(s => (s.c.as || []).forEach(n => { if (names.indexOf(n) === -1) names.push(n); }));
      for (const n of names) {
        const id = nameMatch(n, list);
        if (id) { matches[p.pk] = { id: id, how: 'name' }; return; }
      }
      for (const s of p.seasons) {
        const sp = streetParts(s.c.address);
        if (!sp.key) continue;
        const hit = list.filter(a => a.key === sp.key && !(sp.town && a.town && sp.town.indexOf(a.town) === -1 && a.town.indexOf(sp.town) === -1));
        if (hit.length === 1) { matches[p.pk] = { id: hit[0].id, how: 'address' }; return; }
      }
    });
    return matches;
  }
  const matchOf = pk => matchesNow()[pk] || null;
  const accountName = id => { const a = window.YDSnow && YDSnow.accounts()[id]; return a ? a.name || id : ''; };
  function routeTag(pk) {
    const m = matchOf(pk);
    if (m && m.id) return '<span class="pst-tag pst-now">' + (m.how === 'address' ? 'Same address as an account' : 'On the route now') + '</span>';
    return '<span class="pst-tag">Not on the route now</span>';
  }

  // Other past clients at the same address (a house that changed hands).
  function sameAddress(p) {
    const mine = p.seasons.map(s => streetParts(s.c.address)).filter(x => x.key);
    if (!mine.length) return [];
    const same = (a, b) => a.key === b.key && !(a.town && b.town && a.town.indexOf(b.town) === -1 && b.town.indexOf(a.town) === -1);
    return allPeople().filter(o => o.pk !== p.pk && o.seasons.some(s => { const x = streetParts(s.c.address); return x.key && mine.some(m => same(m, x)); }));
  }

  // ---------------------------------------------------------------- words
  function dayWords(st) {
    if (!st || !st.d) return /^extra/i.test(String((st && st.label) || '')) ? 'Extra visit (no date)' : 'No date';
    const t = new Date(st.d + 'T12:00:00');
    if (!isFinite(t)) return st.d;
    return t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
  const minsWords = v => {
    if (v.min == null && v.drive == null) return '';
    const m = v.min != null ? Math.round(v.min * 10) / 10 + ' min on site' : '';
    const d = v.drive != null && v.drive !== v.min ? Math.round(v.drive * 10) / 10 + ' min with the drive' : '';
    return [m, d].filter(Boolean).join(' · ');
  };
  // An address as the sheet typed it ("12 oak cir"), with capitals.
  const SHORT = { wi: 'WI', n: 'N', s: 'S', e: 'E', w: 'W', ne: 'NE', nw: 'NW', se: 'SE', sw: 'SW' };
  const niceAddr = a => String(a || '').split(/(\s+|,)/).map(w => {
    const low = w.toLowerCase();
    if (SHORT[low.replace(/\.$/, '')]) return SHORT[low.replace(/\.$/, '')] + (low.slice(-1) === '.' ? '.' : '');
    if (!/^[a-z]/i.test(w)) return w;
    return w === low || w === w.toUpperCase() ? w.charAt(0).toUpperCase() + low.slice(1) : w;
  }).join('');
  const pricesWords = c => {
    const p = (Array.isArray(c.prices) ? c.prices : []).filter(x => x && x.cents > 0).map(x => esc(x.label) + ' ' + money(x.cents));
    if (c.perInch) p.push(esc(c.perInch));
    return p.join(' · ');
  };
  const laborWords = l => (!l ? '' : l === 'none' ? 'No labor charge' : 'Labor ' + esc(l));

  // ---------------------------------------------------------------- views
  function topHtml() {
    const b = (v, label) => '<button type="button" class="btn pst-view' + (state.view === v ? ' on' : '') + '"' +
      (state.view === v ? ' aria-pressed="true"' : ' aria-pressed="false"') + ' onclick="pstView(\'' + v + '\')">' + label + '</button>';
    return '<div class="pst-views">' + b('season', '📅 By season') + b('client', '👤 By client') + '</div>';
  }

  function seasonButtons() {
    return '<div class="pst-seasons">' + seasonKeys().map(k => {
      const s = data.seasons[k];
      const days = new Set((s.storms || []).map(st => st.d || st.label)).size;
      const cents = (s.visits || []).reduce((t, v) => t + (v.cents > 0 ? v.cents : 0), 0);
      const sub = s.priceList ? 'Price list' : days + ' snow day' + (days === 1 ? '' : 's') + ' · ' + money(cents);
      return '<button type="button" class="pst-season' + (state.season === k ? ' on' : '') + '" onclick="pstSeason(\'' + sid(k) + '\')">' +
        '<b>' + esc(labelOf(k)) + '</b><small>' + esc(sub) + '</small></button>';
    }).join('') + '</div>';
  }

  function seasonHtml() {
    const k = state.season, s = data.seasons[k];
    if (!s) return '';
    const clients = s.clients || [], storms = s.storms || [], visits = s.visits || [];
    const billed = visits.reduce((t, v) => t + (v.cents > 0 ? v.cents : 0), 0);
    const days = new Set(storms.map(st => st.d || st.label)).size;
    let out = seasonButtons();
    if (s.priceList) {
      out += '<p class="pst-note">Your sheet’s price list for ' + esc(labelOf(k)) + ', written before Job Hub. This winter’s accounts and their prices are on the Route part; nothing here changes them.</p>';
    } else {
      const plowed = new Set(visits.map(v => v.c)).size;
      out += '<div class="pst-tiles">' +
        tile(days, 'snow day' + (days === 1 ? '' : 's')) + tile(visits.length, 'visits') + tile(money(billed), billedWord()) + tile(plowed, 'clients plowed') +
        '</div>' +
        (paidInFull() ? '<p class="pst-note">Every snow bill from these winters was paid in full.</p>'
          : '<p class="pst-note">Billed is what your sheet wrote for each visit, added up.</p>');
      const crew = storms.filter(st => st.crew).map(st => dayWords(st) + ': ' + st.crew + (st.crew === 1 ? ' laborer' : ' laborers'));
      if (crew.length) out += '<p class="pst-note">Crew size where the sheet says it: ' + esc(crew.join(' · ')) + '.</p>';
    }
    // The pay written beside a winter in the sheet (owner only).
    const pay = data.sheet && data.sheet.crewPay;
    if (pay && pay.season === k && Array.isArray(pay.lines) && pay.lines.length) {
      out += '<p class="pst-note">Pay written ' + esc(pay.when || 'beside it') + ': ' +
        pay.lines.map(x => esc(x.who) + ' ' + money(x.cents)).join(' · ') + '.</p>';
    }
    if (storms.length) {
      // Two rows the sheet gives the same day (and no pass) say which is which.
      const same = {};
      storms.forEach(st => { if (st.d && !st.pass) same[st.d] = (same[st.d] || 0) + 1; });
      const seen = {};
      // In date order (the sheet sometimes typed a later day above an
      // earlier one); rows of one day, and a row with no date, keep the
      // sheet's order, the undated one after the day above it.
      let carry = '';
      const order = storms.map((st, si) => { carry = st.d || carry; return { st: st, si: si, d: carry }; })
        .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.si - b.si));
      out += '<div class="pst-h">Snow days</div><div class="pst-days">' + order.map(({ st, si }) => {
        const of = st.d && !st.pass ? same[st.d] : 0;
        const n = of > 1 ? (seen[st.d] = (seen[st.d] || 0) + 1) : 0;
        return dayHtml(k, s, st, si, of > 1 ? 'row ' + n + ' of ' + of + ' that day' : '');
      }).join('') + '</div>';
    }
    out += '<div class="pst-h">' + (s.priceList ? 'On the price list' : 'Clients that season') + ' <small>' + clients.length + '</small></div>' +
      '<div class="pst-list">' + clients.map((c, i) => {
        const mine = visits.filter(v => v.c === i);
        const cents = mine.reduce((t, v) => t + (v.cents > 0 ? v.cents : 0), 0);
        const bits = [c.address ? esc(niceAddr(c.address)) : '', pricesWords(c),
          s.priceList ? '' : mine.length ? mine.length + ' visit' + (mine.length === 1 ? '' : 's') + ' · ' + money(cents) : 'No visits written'].filter(Boolean);
        return rowHtml(c.pk, c.name, bits.join('<br>'));
      }).join('') + '</div>';
    if (s.toBid && ((s.toBid.past || []).length || (s.toBid.call || []).length)) {
      out += '<div class="pst-h">To bid, from the sheet</div><div class="pst-card">' +
        ((s.toBid.past || []).length ? '<div class="pst-line"><b>Past clients</b> ' + s.toBid.past.map(esc).join(' · ') + '</div>' : '') +
        ((s.toBid.call || []).length ? '<div class="pst-line"><b>Places to call</b> ' + s.toBid.call.map(esc).join(' · ') + '</div>' : '') + '</div>';
    }
    return out;
  }
  const tile = (big, small) => '<div class="pst-tile"><b>' + esc(String(big)) + '</b><small>' + esc(small) + '</small></div>';

  function dayHtml(k, s, st, si, rowWords) {
    const vs = (s.visits || []).filter(v => v.s === si);
    const cents = vs.reduce((t, v) => t + (v.cents > 0 ? v.cents : 0), 0);
    const key = k + ':' + si;
    const allWalks = vs.length > 0 && vs.every(v => v.walks);
    const head = [st.depth ? st.depth : '', st.pass ? 'pass ' + st.pass : '', allWalks ? 'walkways only' : '', rowWords || ''].filter(Boolean).join(' · ');
    const rows = vs.map(v => {
      const c = (s.clients || [])[v.c] || {};
      const extra = [minsWords(v), v.in ? v.in + '" there' : '', v.walks && !/walk/i.test(v.note || '') ? 'walks only' : '', v.note && !/^\d+\s*in!?$/i.test(v.note) ? v.note : '']
        .filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(' · ');
      return '<div class="pst-visit"><button type="button" class="pst-who" onclick="pstOpen(\'' + sid(c.pk) + '\')">' + esc(c.name || '?') + '</button>' +
        '<span class="pst-amt">' + money(v.cents) + '</span>' + (extra ? '<span class="pst-extra">' + esc(extra) + '</span>' : '') + '</div>';
    }).join('');
    const unpriced = (st.unpriced || []).map(u => {
      const c = (s.clients || [])[u.c] || {};
      return '<div class="pst-visit"><span class="pst-who pst-plain">' + esc(c.name || '?') + '</span><span class="pst-amt">—</span><span class="pst-extra">' +
        esc(u.text) + ', no price written</span></div>';
    }).join('');
    return '<details class="pst-day"' + (opened.has(key) ? ' open' : '') + ' data-key="' + esc(key) + '">' +
      '<summary><span class="pst-date">' + esc(dayWords(st)) + (head ? ' <small>' + esc(head) + '</small>' : '') + '</span>' +
      '<span class="pst-sum">' + vs.length + ' client' + (vs.length === 1 ? '' : 's') + ' · ' + money(cents) + '</span></summary>' +
      (st.note || st.copied ? '<p class="pst-note">' + [st.note ? esc(st.note) : '', st.copied ? 'The sheet’s times this day repeat an earlier day’s, so they may not be this day’s own.' : ''].filter(Boolean).join(' ') + '</p>' : '') +
      '<p class="pst-label">As written: ' + esc(st.label || '') + '</p>' +
      rows + unpriced + '</details>';
  }

  function rowHtml(pk, name, sub) {
    return '<button type="button" class="pst-row" onclick="pstOpen(\'' + sid(pk) + '\')">' +
      '<span class="pst-row-h"><b>' + esc(name) + '</b>' + routeTag(pk) + '</span>' +
      (sub ? '<span class="pst-row-s">' + sub + '</span>' : '') + '</button>';
  }

  function clientsHtml() {
    return '<div class="pst-find"><input type="search" id="pstFind" placeholder="Find a past client, street or email" value="' + esc(state.q) + '" ' +
      'oninput="pstFind(this.value)" autocomplete="off" aria-label="Find a past client"></div>' +
      '<div id="pstList">' + clientListHtml() + '</div>';
  }
  function clientListHtml() {
    const q = normName(state.q);
    // A phone number typed any way: its digits alone ("555123" finds "(555) 123-…").
    const digits = String(state.q || '').replace(/\D/g, '');
    const hits = allPeople().filter(p => !q || p.seasons.some(s => [p.name, s.c.address, s.c.email, s.c.phone].concat(s.c.as || [])
      .some(x => normName(x).indexOf(q) !== -1) || (digits.length >= 4 && String(s.c.phone || '').replace(/\D/g, '').indexOf(digits) !== -1)));
    if (!hits.length) return '<p class="empty-msg">No past client matches.</p>';
    // Past clients are the ones plowed; a name only on this winter's price
    // list (never plowed in the sheet's winters) goes under its own heading.
    const plowed = hits.filter(p => worked(p).length), listed = hits.filter(p => !worked(p).length);
    const shown = state.all || q ? plowed : plowed.slice(0, LIST_MAX);
    const row = p => {
      const sub = esc(yearsWords(p)) + (p.visits ? '<br>' + p.visits + ' visit' + (p.visits === 1 ? '' : 's') + ' · ' + money(p.cents) + ' ' + billedWord() : '');
      return rowHtml(p.pk, p.name, sub);
    };
    const listLabel = listed.length ? listed[0].seasons.map(s => s.label).join(', ') : '';
    return (shown.length ? '<div class="pst-list">' + shown.map(row).join('') + '</div>' : '') +
      (shown.length < plowed.length ? '<button type="button" class="btn pst-more" onclick="pstAll()">Show all ' + plowed.length + '</button>' : '') +
      (listed.length ? '<div class="pst-group">Only on your sheet’s ' + esc(listLabel) + ' price list <small>' + listed.length + '</small></div>' +
        '<div class="pst-list">' + listed.map(p => rowHtml(p.pk, p.name, pricesWords(p.seasons[0].c))).join('') + '</div>' : '');
  }

  function personHtml(pk) {
    const p = personOf(pk);
    if (!p) return '<p class="empty-msg">That past client isn’t in the sheet’s winters.</p>' + backBtn();
    const m = matchOf(pk);
    const contact = [];
    p.seasons.forEach(s => {
      if (s.c.phone && contact.every(x => x.phone !== s.c.phone)) contact.push({ phone: s.c.phone, label: s.label });
      if (s.c.email && contact.every(x => x.email !== s.c.email)) contact.push({ email: s.c.email, label: s.label });
    });
    const also = [];
    p.seasons.forEach(s => (s.c.as || []).forEach(n => { if (normName(n) !== normName(p.name) && also.indexOf(n) === -1) also.push(n); }));
    let out = backBtn() + '<div class="pst-person">' +
      '<div class="pst-person-h"><h3>' + esc(p.name) + '</h3></div>' +
      (also.length ? '<p class="pst-note">The sheet also writes: ' + also.map(esc).join(' · ') + '</p>' : '') +
      '<div class="pst-tiles">' + tile(worked(p).length, 'season' + (worked(p).length === 1 ? '' : 's') + ' plowed') +
        tile(p.visits, 'visits') + tile(money(p.cents), billedWord()) + '</div>';
    // Today's account, or none, and the way to say which.
    if (m && m.id) {
      out += '<div class="pst-acct"><span>' + (m.how === 'address' ? 'Same address as today’s account ' : 'Today’s account: ') + '<b>' + esc(accountName(m.id)) + '</b>' +
        (m.how === 'hand' ? ' <small>(set by hand)</small>' : '') + '</span>' +
        '<button type="button" class="btn btn-sm" onclick="pstGoAccount(\'' + sid(m.id) + '\')">Open it on the route</button></div>';
    } else {
      out += '<div class="pst-acct"><span>Not one of today’s accounts' + (m && m.how === 'hand' ? ' <small>(set by hand)</small>' : '') + '</span></div>';
    }
    if (canLink()) out += linkHtml(p, m);
    // How their prices moved, oldest winter first, on one screen.
    const priced = p.seasons.filter(s => pricesWords(s.c)).slice().reverse();
    if (priced.length > 1) {
      out += '<div class="pst-h">Prices over the years</div><div class="pst-years">' + priced.map(s =>
        '<div class="pst-fact"><span>' + esc(s.label) + (s.priceList ? ' list' : '') + '</span><span>' + pricesWords(s.c) + '</span></div>').join('') + '</div>';
    }
    if (contact.length) {
      out += '<div class="pst-contact">' + contact.map(x => x.phone
        ? '<a class="btn btn-sm" href="tel:' + esc(x.phone.replace(/[^\d+]/g, '')) + '">📞 ' + esc(x.phone) + '</a>'
        : '<a class="btn btn-sm" href="mailto:' + esc(x.email) + '">✉️ ' + esc(x.email) + '</a>').join('') +
        '</div><p class="pst-note">As written in the sheet’s client list (the newest winter first); they may have changed since.</p>';
    }
    const others = sameAddress(p);
    if (others.length) {
      out += '<p class="pst-note">Also at this address: ' + others.map(o => '<button type="button" class="pst-inline" onclick="pstOpen(\'' + sid(o.pk) + '\')">' +
        esc(o.name) + '</button> (' + esc(yearsWords(o)) + ')').join(', ') + '</p>';
    }
    out += p.seasons.map(seasonCardHtml).join('') + '</div>';
    return out;
  }
  const backBtn = () => '<button type="button" class="btn btn-sm pst-back" onclick="pstBack()">← ' +
    (state.from === 'season' ? 'Back to ' + esc(labelOf(state.season)) : 'All past clients') + '</button>';

  function linkHtml(p, m) {
    const accts = (window.YDSnow && YDSnow.accounts()) || {};
    const ids = Object.keys(accts).sort((a, b) => String(accts[a].name || '').localeCompare(String(accts[b].name || '')));
    const cur = state.linkPick !== undefined ? state.linkPick : (data.links[p.pk] || '');
    if (!state.linking) {
      return '<button type="button" class="btn btn-sm pst-linkbtn" onclick="pstLinking(true)">' + (m && m.id ? 'Not this account?' : 'Is this one of today’s accounts?') + '</button>';
    }
    return '<div class="pst-link"><label for="pstLinkSel">Which of today’s accounts is it?</label>' +
      '<select id="pstLinkSel" onchange="pstLinkPick(this.value)">' +
        '<option value=""' + (!cur ? ' selected' : '') + '>Work it out by name or address</option>' +
        '<option value="none"' + (cur === 'none' ? ' selected' : '') + '>None of them</option>' +
        ids.map(id => '<option value="' + esc(id) + '"' + (cur === id ? ' selected' : '') + '>' + esc(accts[id].name || id) + '</option>').join('') +
      '</select><div class="pst-link-btns"><button type="button" class="btn btn-accent btn-sm" onclick="pstLinkSave(\'' + sid(p.pk) + '\')">Save</button>' +
      '<button type="button" class="btn btn-sm" onclick="pstLinking(false)">Cancel</button></div></div>';
  }

  function seasonCardHtml(s) {
    const c = s.c;
    const facts = [];
    if (c.address) facts.push(['Address', esc(niceAddr(c.address)) + (c.list ? ' <small>(listed under ' + esc(c.list) + ' in the sheet)</small>' : '')]);
    const pw = pricesWords(c);
    if (pw) facts.push(['Prices', pw]);
    if (c.labor) facts.push(['Labor', laborWords(c.labor).replace(/^Labor /, '')]);
    (c.notes || []).forEach(n => facts.push(['Note', esc(n)]));
    if (c.routeNote && (c.notes || []).indexOf(c.routeNote) === -1) facts.push(['On the route', esc(c.routeNote)]);
    if (c.route) facts.push(['Route', 'Stop ' + c.route + ' that season']);
    // What the dates beside a name were, where Jonah has said (datesLabel,
    // datesNote on the record); else only that the sheet wrote them.
    if (Array.isArray(c.dates) && c.dates.length) {
      facts.push([esc(c.datesLabel || 'Dates written beside their name'), c.dates.map(esc).join(' · ') + (c.datesNote ? ' — ' + esc(c.datesNote) : '')]);
    }
    if (c.driveSqFt || c.walkSqFt) facts.push(['Measured', [c.driveSqFt ? c.driveSqFt.toLocaleString() + ' sq ft drive' : '', c.walkSqFt ? c.walkSqFt.toLocaleString() + ' sq ft walks' : ''].filter(Boolean).join(' · ')]);
    const asWritten = (c.as || []).filter(n => normName(n) !== normName(c.name));
    const visits = s.visits.slice().sort((a, b) => String(a.st.d || '').localeCompare(String(b.st.d || '')));
    return '<div class="pst-card">' +
      '<div class="pst-card-h"><b>' + esc(s.label) + (s.priceList ? ' price list' : '') + '</b>' +
        (s.priceList ? '' : '<span>' + s.visits.length + ' visit' + (s.visits.length === 1 ? '' : 's') + ' · ' + money(s.cents) + '</span>') + '</div>' +
      (asWritten.length ? '<p class="pst-note">Written as ' + asWritten.map(esc).join(' / ') + '</p>' : '') +
      facts.map(f => '<div class="pst-fact"><span>' + f[0] + '</span><span>' + f[1] + '</span></div>').join('') +
      (visits.length ? '<div class="pst-vlist">' + visits.map(x => {
        const v = x.v, st = x.st;
        const extra = [st.depth || '', st.pass ? 'pass ' + st.pass : '', minsWords(v), v.in ? v.in + '" there' : '',
          v.note && !/^\d+\s*in!?$/i.test(v.note) ? v.note : '', st.note || ''].filter(Boolean).join(' · ');
        return '<div class="pst-visit"><span class="pst-who pst-plain">' + esc(dayWords(st)) + '</span><span class="pst-amt">' + money(v.cents) + '</span>' +
          (extra ? '<span class="pst-extra">' + esc(extra) + '</span>' : '') + '</div>';
      }).join('') + '</div>' : (s.priceList ? '' : '<p class="pst-note">No visits written for them that season.</p>')) +
      '</div>';
  }

  // The sheet's notes, wording and ideas (owner only).
  function sheetHtml() {
    const sh = data.sheet;
    if (!sh) return '';
    const parts = [];
    if ((sh.notes || []).length) parts.push('<div class="pst-h">Notes</div><ul class="pst-ul">' + sh.notes.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>');
    if ((sh.ideas || []).length) parts.push('<div class="pst-h">Businesses to offer quotes</div><ul class="pst-ul">' + sh.ideas.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>');
    (sh.wording || []).forEach(w => parts.push('<details class="pst-word"><summary>' + esc(w.title) + '</summary><div class="pst-pre">' + esc(w.text) + '</div></details>'));
    const r = sh.route;
    if (r && (r.start || r.tool || (r.times || []).length)) {
      let h = '<div class="pst-h">' + esc(labelOf(r.season || '')) + ' route</div>';
      if (r.start) h += '<p class="pst-note">It started from ' + esc(r.start) + '.</p>';
      if (r.tool && /^https:\/\//.test(r.tool)) h += '<p class="pst-note"><a href="' + esc(r.tool) + '" target="_blank" rel="noopener">The route planner the sheet links to ↗</a></p>';
      if ((r.times || []).length) {
        h += '<p class="pst-note">Arrive and leave times kept for one morning (the sheet gives no date):</p><div class="pst-vlist">' +
          r.times.map(t => '<div class="pst-visit"><span class="pst-who pst-plain">' + esc(niceAddr(t.address)) + '</span><span class="pst-amt">' +
            esc([t.arrive, t.leave].filter(Boolean).join('–')) + '</span></div>').join('') + '</div>';
      }
      parts.push(h);
    }
    if (!parts.length) return '';
    return '<details class="pst-sheet"><summary>📝 Also in the sheet</summary>' + parts.join('') + '</details>';
  }

  // --------------------------------------------------------------- drawing
  function render() {
    const section = el('snowPastSection'), wrap = el('snowPastWrap'), badge = el('snowPastBadge');
    if (!section || !wrap) return;
    if (!(window.YDAuth && YDAuth.user) || !sees() || !data || !seasonKeys().length) {
      section.hidden = true; wrap.innerHTML = '';
      if (badge) badge.textContent = '';
      return;
    }
    section.hidden = false;
    const winters = seasonKeys().filter(k => !priceListOnly(k)).length;
    // Clients plowed in those winters, not the names only on this winter's price list.
    const plowedEver = allPeople().filter(p => worked(p).length).length;
    if (badge) badge.textContent = winters + ' season' + (winters === 1 ? '' : 's') + ' · ' + plowedEver + ' clients';
    // The search box keeps its place: typing redraws only the list under it.
    const typing = document.activeElement && document.activeElement.id === 'pstFind';
    if (typing && state.view === 'client' && !state.pk) { const l = el('pstList'); if (l) { l.innerHTML = clientListHtml(); return; } }
    let body;
    if (state.pk) body = personHtml(state.pk);
    else if (state.view === 'client') body = clientsHtml();
    else body = seasonHtml();
    const gap = data.missing ? '<p class="pst-note">' + data.missing + ' season' + (data.missing === 1 ? '' : 's') + ' couldn’t be read yet; ' +
      (data.missing === 1 ? 'it shows' : 'they show') + ' once there’s signal.</p>' : '';
    wrap.innerHTML = gap + (state.pk ? '' : topHtml()) + body + (state.pk ? '' : sheetHtml());
  }

  // A snow day folded open stays open through a redraw.
  document.addEventListener('toggle', e => {
    const d = e.target;
    if (!d || !d.classList || !d.classList.contains('pst-day')) return;
    const k = d.getAttribute('data-key');
    if (d.open) opened.add(k); else opened.delete(k);
  }, true);

  function toTop() {
    const s = el('snowPastSection');
    if (s && s.getBoundingClientRect().top < 0) s.scrollIntoView({ block: 'start' });
  }

  window.pstView = function (v) { state.view = v === 'client' ? 'client' : 'season'; state.pk = ''; state.linking = false; render(); };
  window.pstSeason = function (k) { if (data && data.seasons[k]) { state.season = k; render(); } };
  window.pstFind = function (q) { state.q = String(q || ''); const l = el('pstList'); if (l) l.innerHTML = clientListHtml(); };
  window.pstAll = function () { state.all = true; render(); };
  window.pstOpen = function (pk) {
    if (!personOf(pk)) return;
    state.from = state.pk ? state.from : state.view;
    state.pk = pk; state.linking = false;
    render(); toTop();
  };
  window.pstBack = function () { state.pk = ''; state.linking = false; render(); toTop(); };
  window.pstLinking = function (on) { state.linking = !!on; state.linkPick = undefined; render(); };
  window.pstLinkSave = function (pk) {
    const sel = el('pstLinkSel');
    if (!sel || !data || !canLink()) return;
    const v = sel.value || null;
    const was = Object.prototype.hasOwnProperty.call(data.links, pk) ? data.links[pk] : undefined;
    const mine = data;
    const show = () => { matchSig = ''; render(); if (window.YDSnow && YDSnow.render) YDSnow.render(); };
    data.links[pk] = v;
    state.linking = false; state.linkPick = undefined;
    show();
    // Saved on this device at once (the server takes it when there is
    // signal); refused, it goes back to what it was and says so.
    const me = window.YDAuth && YDAuth.user;
    window.YDDb.put('snowPast', 'links', { links: { [pk]: v }, updatedAt: new Date().toISOString(), updatedBy: (me && me.uid) || '' })
      .catch(e => {
        console.warn('[past seasons] link not saved:', e);
        if (data === mine && data.links[pk] === v) {
          if (was === undefined) delete data.links[pk]; else data.links[pk] = was;
          show();
        }
        if (typeof showToast === 'function') showToast('Couldn’t save which account it is — it’s back as it was');
      });
    if (typeof showToast === 'function') showToast(v === 'none' ? 'Not one of today’s accounts' : v ? 'Linked to ' + accountName(v) : 'Worked out by name or address again');
  };
  // The pick in the box survives a redraw while it's open.
  window.pstLinkPick = function (v) { state.linkPick = String(v || ''); };
  // From a past client to today's account card on the Route part.
  window.pstGoAccount = function (id) {
    if (window.YDParts) YDParts.show('snow', 'route');
    setTimeout(() => {
      const card = el('sa-' + sid(id));
      if (!card) return;
      card.scrollIntoView({ block: 'center' });
      card.classList.add('pst-flash');
      setTimeout(() => card.classList.remove('pst-flash'), 2000);
    }, 60);
  };
  // From today's account card to its past seasons.
  window.snowPastOpen = function (pk) {
    if (!personOf(pk)) return;
    if (window.YDParts) YDParts.show('snow', 'past');
    state.view = 'client'; state.from = 'client'; state.pk = pk; state.linking = false;
    render();
    const s = el('snowPastSection');
    if (s) s.scrollIntoView({ block: 'start' });
  };

  // The line on today's account card (snow.js): its past seasons, or those
  // of whoever lived at its address before.
  function cardLine(accountId) {
    if (!data || !sees()) return '';
    const ms = matchesNow();
    const mine = allPeople().filter(p => ms[p.pk] && ms[p.pk].id === accountId && worked(p).length);
    if (!mine.length) return '';
    return '<div class="pst-cardline">' + mine.map(p => {
      const m = ms[p.pk];
      return '<button type="button" class="btn btn-sm pst-cardbtn" onclick="snowPastOpen(\'' + sid(p.pk) + '\')">📜 ' +
        (m.how === 'address' ? esc(p.name) + ' here before: ' : 'Past seasons: ') + esc(yearsWords(p)) + '</button>';
    }).join('') + '</div>';
  }

  let lastUid = '';
  document.addEventListener('yd-auth', () => {
    const uid = (window.YDAuth && YDAuth.user && YDAuth.user.uid) || '';
    // Signed out, or someone else signed in: everything read for the last
    // person is forgotten (the sheet's notes are the owner's alone).
    if (uid !== lastUid) {
      data = null; people = null; matchSig = ''; matches = {}; tried = false; failed = false;
      state = { view: 'season', season: '', pk: '', q: '', all: false, linking: false };
      opened.clear();
    }
    lastUid = uid;
    render();
    if (uid && !data && !loading) load();
  });
  // The accounts came (or changed): matches worked out again, and a first
  // read that came too early for the signed-in person's access tried again.
  document.addEventListener('yd-snow-accounts', () => {
    matchSig = '';
    if (!loading && window.YDAuth && YDAuth.user && ((!data && !tried) || (data && (data.missing || data.again)))) load(); else render();
  });
  window.addEventListener('online', () => { if ((!data && failed && !tried) || (data && (data.missing || data.again))) load(); });

  window.YDSnowPast = {
    render: render, load: load, cardLine: cardLine,
    _streetKey: streetKey, _people: () => allPeople(), _matches: () => matchesNow(),
  };
})();

// Snow properties to look at before quoting them.
//
// Jonah (27 Nov 2026): "when we get contacted for snow properties i want
// addresses to get compiled so when i go to madison i have a list of
// properties that i am going to view." A snow quote is done from a drive-by
// (his 4 Nov rule: "we'll swing by and provide a quote"), so every request
// that still needs one is a stop on a drive.
//
// Nothing is copied or kept apart: the list is worked out from what is
// already in Job Hub every time it is drawn.
//   - On it: every lead of this snow season (Customers → Leads, made by the
//     server from emails, Google requests and website forms, or added by hand
//     here) whose services name snow removal. A lead naming several
//     properties ("11 Oak St, 22 Elm St, 33 Pine Rd") is one
//     stop per property; numbers sharing one street ("120/122, 124 & 126 N
//     Main St") are one stop.
//   - Off it by itself: a snow quote of this season in QuickBooks for the
//     same person (same email, phone or name, or a customer at the same house
//     number and street), a Snow account at that address, a snow bid of
//     theirs in Job Hub that has gone to QuickBooks, a lead merged into
//     someone or marked not interested, or one that got his no-plow reply.
//     QuickBooks' quotes reach Job Hub with the server's morning look at the
//     estimates, so "✓ Already quoted" takes one off at once.
//   - By hand: "✓ Looked at it" (moves it under "Looked at — price it"),
//     "✓ Already quoted", "Not quoting" with a reason, and the street address
//     typed in for a request that came without one. Each has Undo or a way
//     back. Kept on the lead: customers/{id}.snowVisit {looked {stop: {at,
//     by}}, quoted {at, by, note}, skip {why, at, by}, notQuoted} -- a key
//     cleared is written null, since a save merges.
//
// The stops with an address are put in driving order: each address is found
// on the map once (the server's /geo/find, or /geo/towns for one typed with
// no town) and kept on this device, then the free OSRM router works out the
// quickest loop from the yard and back (the yard the snow route starts from).
// "Drive them in Google Maps" opens that order from wherever he is. With no
// router answer the order is the nearest next stop.
//
// Whoever sees customers and the Snow tab sees it; changing needs Customers
// change. Put away while a storm is open.
(function () {
  'use strict';

  const OSRM = 'https://router.project-osrm.org';
  const GEO_KEY = 'ydjobhub_snowLookGeo';
  const TRIP_KEY = 'ydjobhub_snowLookTrip';
  const NOT_FOUND_AGAIN_DAYS = 3;     // an address the map didn't know is asked again after this
  const FAIL_AGAIN_MS = 10 * 60e3;    // a lookup that failed (no signal) waits this long
  const LOOKUPS_PER_GO = 12;          // addresses looked up in one go
  const TRIP_KEEP_HOURS = 24;
  const MAPS_STOPS = 9;               // stops in one Google Maps link
  const SNOW_TAG = /snow|plow|plough|salt|de-?ic/i;
  // Asked only for hand work: he only plows (his 3 Nov no-plow rule). Said
  // on the stop, never decided for him.
  const HAND_ONLY = /shovel|snow ?blow|by hand/i;
  const SKIP_WHY = ['Shoveling only — we only plow', 'Went with someone else', 'Out of our area', 'Not a customer', 'Something else'];

  const el = id => document.getElementById(id);
  const s = v => String(v == null ? '' : v).trim();
  const low = v => s(v).toLowerCase();
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safe = v => String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '');
  // A phone's own ten digits: an extension ("x12", "ext 4") left off.
  const phoneDigits = v => String(v || '').split(/x|ext|#/i)[0].replace(/\D/g, '').slice(-10);
  const can = (area, level) => typeof window.ydCan === 'function' && window.ydCan(area, level);
  const sees = () => !!(window.YDAuth && YDAuth.user) && can('contacts', 'see') && can('snow', 'see');
  const edits = () => can('contacts', 'change');
  const stormOn = () => document.documentElement.hasAttribute('data-storm-on');
  const toast = m => { if (typeof showToast === 'function') showToast(m); };

  // A snow season is named by the year it starts in, from July on (snow.js,
  // customers.js).
  const seasonOf = d => { const y = +s(d).slice(0, 4), m = +s(d).slice(5, 7); return y ? (m >= 7 ? y : y - 1) : 0; };
  function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  const today = () => ymd(new Date());
  const localDay = iso => { const d = new Date(iso); return isNaN(d) ? s(iso).slice(0, 10) : ymd(d); };

  // ------------------------------------------------------------ addresses

  // A house number: digits with maybe a letter after them, a fire number
  // with its letter in front ("N9381"), or two numbers of one building
  // ("120/122", "2901-21").
  const NUM = /^[NSEW]?\d+[A-Z]?(?:[\/-]\d+[A-Z]?)?$/i;
  const HALF = /^1\/2$/;
  const SEP = /^(?:&|and|,|\/)$/i;
  // A whole address typed in the street box: its state and ZIP come off.
  const STATE_ZIP = /,?\s*\b(?:WI|Wisconsin)\.?(?:\s+(\d{5})(?:-\d{4})?)?\s*$/i;
  const ZIP_END = /,?\s+(\d{5})(?:-\d{4})?\s*$/;
  const UNIT = { apt: 1, unit: 1, suite: 1, ste: 1, lot: 1, bldg: 1, building: 1, floor: 1 };
  const TYPES = { street: 'st', st: 'st', avenue: 'ave', ave: 'ave', av: 'ave', road: 'rd', rd: 'rd', lane: 'ln', ln: 'ln',
    drive: 'dr', dr: 'dr', court: 'ct', ct: 'ct', circle: 'cir', cir: 'cir', trail: 'tr', trl: 'tr', tr: 'tr', place: 'pl', pl: 'pl',
    boulevard: 'blvd', blvd: 'blvd', parkway: 'pkwy', pkwy: 'pkwy', terrace: 'ter', ter: 'ter', highway: 'hwy', hwy: 'hwy',
    crossing: 'xing', xing: 'xing', square: 'sq', sq: 'sq', point: 'pt', pt: 'pt', north: 'n', south: 's', east: 'e', west: 'w' };

  // "11 Oak St, 22 Elm St, 33 Pine Rd" -> one stop each;
  // "120/122, 124 & 126 N Main St" -> one stop; a last piece with no
  // number is the town when none is known; any other piece with no number
  // (an apartment, a unit) goes with the stop before it, and so does a bare
  // unit number with a letter ("4B"). {stops [{nums, street}], town, zip}
  function splitStops(street, city) {
    let text = s(street), zip = '';
    let m = text.match(STATE_ZIP);
    if (m) { zip = m[1] || ''; text = text.slice(0, m.index); }
    m = text.match(ZIP_END);
    if (m && /[a-z]/i.test(text.slice(0, m.index))) { zip = zip || m[1]; text = text.slice(0, m.index); }
    const pieces = text.split(/\s*;\s*|\s*,\s*|\s+&\s+|\s+and\s+/i).map(s).filter(Boolean);
    const stops = [];
    let nums = [];
    let town = '';
    pieces.forEach((p, i) => {
      const words = p.split(/\s+/);
      const lead = [];
      while (words.length) {
        const w = words[0];
        if (lead.length && HALF.test(w)) { words.shift(); lead[lead.length - 1] += ' 1/2'; continue; }
        if (NUM.test(w)) { words.shift(); w.split('/').forEach(n => { if (n) lead.push(n); }); continue; }
        if (lead.length && SEP.test(w)) { words.shift(); continue; }
        break;
      }
      const rest = words.join(' ');
      const last = stops[stops.length - 1];
      if (lead.length && !rest) {
        if (last && !nums.length && lead.length === 1 && /\d[a-z]$/i.test(lead[0])) { last.street += ' #' + lead[0]; return; }
        nums = nums.concat(lead);                   // a number with its street to come
        return;
      }
      if (lead.length) { stops.push({ nums: nums.concat(lead), street: rest }); nums = []; return; }
      // No number in front.
      if (low(p) === low(city) || /^(WI|Wisconsin)$/i.test(p)) return;
      if (i === pieces.length - 1 && !s(city) && last) { town = p; return; }
      if (last) last.street += ' ' + p;
    });
    return { stops: stops, town: town, zip: zip };
  }
  // How a stop reads: "120, 122, 124 N Main St".
  const stopWords = st => st.nums.join(', ') + ' ' + st.street;
  // A street the same however it was typed: "North Main Street" and "N Main
  // St" agree; an apartment or unit after it is left out. Every word counts
  // (N Main and S Main are two streets; County Rd PD and County Rd M too).
  function streetKey(street) {
    const w = low(street).replace(/[^a-z0-9# ]/g, ' ').split(/\s+/).filter(Boolean);
    const cut = w.findIndex(x => x[0] === '#' || UNIT[x]);
    return (cut === -1 ? w : w.slice(0, cut)).map(x => TYPES[x] || x).join(' ');
  }
  // Every house one stop covers ("124 n main st" for 124 N Main St).
  const houseKeys = st => { const k = streetKey(st.street); return k ? st.nums.map(n => low(n) + ' ' + k) : []; };
  // Same for a customer's or account's own address.
  function keysOfAddress(street) {
    const sp = splitStops(street, '');
    return [].concat.apply([], sp.stops.map(houseKeys));
  }
  // The address to find and to drive to: the first number of the stop.
  const driveStreet = st => st.nums[0] + ' ' + st.street;
  function oneLine(street, town, zip) {
    return [street, town, ['WI', zip].filter(Boolean).join(' ')].map(s).filter(Boolean).join(', ');
  }

  // ------------------------------------------------------------ who is quoted

  const NAME_STOP = { the: 1, and: 1, llc: 1, inc: 1, co: 1, corp: 1, company: 1, of: 1, mr: 1, mrs: 1, ms: 1, dr: 1, deleted: 1 };
  function nameKeys(c) {
    const out = [];
    [c.name, c.business, [s(c.firstName), s(c.lastName)].join(' ')].forEach(t => {
      const w = low(t).replace(/&/g, ' ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(x => x.length >= 2 && !NAME_STOP[x] && !/^\d+$/.test(x));
      // Two words at least: one first name alone is too many people.
      if (w.length >= 2) { const k = w.sort().join(' '); if (out.indexOf(k) === -1) out.push(k); }
    });
    return out;
  }
  // A name Google made up for someone who gave none.
  const madeUpName = n => /^(google lead|potential customer)\b/i.test(s(n));
  const exactName = c => (madeUpName(c.name) ? '' : low(c.name).replace(/\s+/g, ' '));

  // QuickBooks customers with a snow quote this season, and the Snow
  // accounts: looked up by email, phone, name and house. A house can be
  // several customers' (an HOA and a resident): each is kept.
  function quoteIndex(season) {
    const ix = { email: {}, phone: {}, name: {}, exact: {}, house: {} };
    const add = (map, k, v) => { if (k && !map[k]) map[k] = v; };
    const addHouse = (k, v) => { (ix.house[k] = ix.house[k] || []).push(v); };
    const cs = (window.YDCustomers && YDCustomers.all && YDCustomers.all()) || {};
    Object.keys(cs).forEach(id => {
      if (/^ld/.test(id)) return;
      const c = cs[id];
      const qs = ((c && c.snow && c.snow.quotes) || []).filter(q => q && seasonOf(q.date) === season)
        .sort((a, b) => s(b.date).localeCompare(s(a.date)));
      if (!qs.length) return;
      const q = qs[0];
      const houses = keysOfAddress(c.street || c.address);
      // An address outside Wisconsin is a company's office (a facilities
      // firm quoted for a store here), never the property: it doesn't count
      // when telling one property of theirs from another.
      const local = !s(c.state) || /^(wi|wisconsin)$/i.test(s(c.state));
      const v = { kind: 'quote', name: s(c.name), num: s(q.num), date: s(q.date), status: s(q.status), town: low(c.city), houses: local ? houses : [] };
      add(ix.email, low(c.email), v);
      [c.phone, c.mobile].forEach(p => { if (phoneDigits(p).length === 10) add(ix.phone, phoneDigits(p), v); });
      nameKeys(c).forEach(k => add(ix.name, k, v));
      add(ix.exact, exactName(c), v);
      houses.forEach(k => addHouse(k, v));
    });
    const acc = (window.YDSnow && YDSnow.accounts && YDSnow.accounts()) || {};
    Object.keys(acc).forEach(id => {
      const a = acc[id];
      if (!a || a.active === false) return;
      const v = { kind: 'account', name: s(a.name), town: low(a.city || a.town) };
      keysOfAddress(a.street || a.address).forEach(k => addHouse(k, v));
    });
    return ix;
  }
  // A house match, but never across two towns both known.
  function houseHit(ix, stop) {
    const town = low(stop.town);
    for (const k of houseKeys(stop.st)) {
      const v = (ix.house[k] || []).find(x => !town || !x.town || x.town === town);
      if (v) return v;
    }
    return null;
  }
  // Their snow bids in Job Hub (a bid started from the lead).
  function bidsOf(leadId) {
    if (!can('jobs', 'see') || typeof loadAllJobs !== 'function') return [];
    let jobs = [];
    try { jobs = loadAllJobs() || []; } catch (e) { jobs = []; }
    return jobs.filter(j => j && s(j.customerId) === leadId && !j.removeWhy && !j.deletedAt &&
      ((j.estimate && j.estimate.snow) || /snow/i.test(JSON.stringify(j.serviceTypes || ''))));
  }
  // Quoted already, for the whole request: {how, words} or null. The same
  // person (email, phone, name) counts only when the request named no
  // street, or their quote is for one of its houses, or QuickBooks has no
  // street for them: a property manager quoted for one building who asks
  // about another is not quoted for that one.
  function quotedWhole(c, ix, stops) {
    const v = c.snowVisit || {};
    if (v.quoted) return { how: 'hand', words: 'Marked quoted' + (s(v.quoted.note) ? ': ' + s(v.quoted.note) : '') };
    const bid = bidsOf(c.id).find(j => j.qbEstimate && (j.qbEstimate.id || j.qbEstimate.docNumber));
    if (bid) return { how: 'bid', words: 'Snow bid #' + s(bid.qbEstimate.docNumber || bid.estimateNumber) + ' is in QuickBooks' };
    if (v.notQuoted) return null;
    const mine = [].concat.apply([], stops.map(x => houseKeys(x.st)));
    const fits = q => !stops.length || !(q.houses || []).length || q.houses.some(k => mine.indexOf(k) !== -1);
    // How it matched is said with it, so a wrong one is easy to see.
    const tries = [['email', ix.email[low(c.email)]], ['phone', phoneDigits(c.phone).length === 10 && ix.phone[phoneDigits(c.phone)]],
      ['name', nameKeys(c).map(k => ix.name[k]).find(Boolean) || ix.exact[exactName(c)]]];
    const hit = tries.find(t => t[1] && fits(t[1]));
    return hit ? { how: 'auto', words: quoteWords(hit[1], hit[0]) } : null;
  }
  function quoteWords(v, by) {
    if (v.kind === 'account') return 'A Snow account already: ' + v.name + ' (same address)';
    return 'Quoted in QuickBooks' + (v.num ? ' #' + v.num : '') + ' (' + v.name + (v.date ? ', ' + v.date : '') + ') — same ' + (by || 'address');
  }

  // ------------------------------------------------------------ the list

  function snowLead(c, season) {
    if (!c || !/^ld/.test(s(c.id)) || c.mergedInto) return false;
    if (!(c.tags || []).some(t => SNOW_TAG.test(t))) return false;
    // A request from March on is for the coming winter.
    const d = localDay(c.addedAt);
    return seasonOf(d) === season || d >= season + '-03-01';
  }
  const leadWhat = c => s((c.fromEmail && c.fromEmail.summary) || c.note);
  // The street part of a lead: its street box, else its one-line address up
  // to the town.
  function streetOf(c) {
    if (s(c.street)) return s(c.street);
    const a = s(c.address);
    if (!a) return '';
    const cut = s(c.city) ? a.toLowerCase().indexOf(', ' + low(c.city)) : -1;
    return (cut > 0 ? a.slice(0, cut) : a.replace(/,\s*(WI|Wisconsin)\b.*$/i, ''));
  }
  // A lead's stops, each with the key its choices are kept under.
  function stopsOf(c) {
    const sp = splitStops(streetOf(c), c.city);
    const town = s(c.city) || sp.town;
    return sp.stops.map((st, i) => ({
      key: safe(c.id + '_' + (houseKeys(st)[0] || String(i)).replace(/\s+/g, '_')).slice(0, 120),
      c: c, st: st, words: stopWords(st), town: town, zip: s(c.zip) || sp.zip, n: i + 1, many: sp.stops.length,
    }));
  }
  const cameBy = c => (c.source === 'google' ? 'Google request' : c.source === 'website' ? 'website form' :
    c.source === 'email' ? 'email' : c.source === 'hand' ? 'added by hand' : '');

  // {look: [stop], looked: [stop], noAddress: [lead], quoted: [..], skipped: [lead]}
  // look holds the stops still to view and the ones viewed today, so the
  // drive's order and numbers stay put as he ticks them off; ones viewed on
  // an earlier day are under looked ("price it").
  function compile() {
    const out = { look: [], looked: [], noAddress: [], quoted: [], skipped: [] };
    if (!window.YDCustomers || !YDCustomers.all) return out;
    const season = seasonOf(today());
    const ix = quoteIndex(season);
    const cs = YDCustomers.all() || {};
    // Oldest first: the same house asked about twice (an email, then a
    // Google request) is one stop, on the first request.
    const byHouse = {};
    Object.keys(cs).sort((a, b) => s(cs[a] && cs[a].addedAt).localeCompare(s(cs[b] && cs[b].addedAt))).forEach(id => {
      const c = Object.assign({}, cs[id], { id: id });
      if (!snowLead(c, season)) return;
      const v = c.snowVisit || {};
      const auto = c.fromEmail && c.fromEmail.autoReply && c.fromEmail.autoReply.kind === 'noPlow';
      if (v.skip || c.notInterested || auto) {
        out.skipped.push({ c: c, why: v.skip ? s(v.skip.why) : c.notInterested ? 'Not interested' : 'Got your no-plow reply' });
        return;
      }
      const stops = stopsOf(c);
      const whole = quotedWhole(c, ix, stops);
      if (whole) { out.quoted.push({ c: c, words: whole.words, how: whole.how }); return; }
      if (!stops.length) { out.noAddress.push({ c: c }); return; }
      const bid = bidsOf(id).find(j => !(j.qbEstimate && (j.qbEstimate.id || j.qbEstimate.docNumber)) && j.bidStage !== 'lost');
      const hand = handOnly(leadWhat(c));
      stops.forEach(stop => {
        stop.bid = bid || null;
        stop.hand = hand;
        const key = stop.key;
        const hit = !v.notQuoted && houseHit(ix, stop);
        if (hit) { out.quoted.push({ c: c, words: quoteWords(hit), how: 'auto', stop: stop.words }); return; }
        const first = houseKeys(stop.st).map(k => byHouse[k]).find(Boolean);
        if (first) {
          const also = (c.name || 'someone') + (cameBy(c) ? ' (' + cameBy(c) + ')' : '');
          if (first.also.indexOf(also) === -1) first.also.push(also);
          return;
        }
        houseKeys(stop.st).forEach(k => { byHouse[k] = stop; });
        stop.also = [];
        const looked = v.looked && v.looked[key];
        stop.lookedAt = looked ? looked.at : null;
        (!looked || localDay(looked.at) === today() ? out.look : out.looked).push(stop);
      });
    });
    return out;
  }

  // ------------------------------------------------------------ the map

  let geo = null;
  function geoAll() {
    if (!geo) { try { geo = JSON.parse(localStorage.getItem(GEO_KEY) || '{}') || {}; } catch (e) { geo = {}; } }
    return geo;
  }
  function keepGeo() { try { localStorage.setItem(GEO_KEY, JSON.stringify(geo || {})); } catch (e) { /* private window */ } }
  const geoKey = stop => low(driveStreet(stop.st) + '|' + stop.town + '|' + stop.zip);
  // A point is used only when it is still fresh enough to trust.
  function pointOf(stop) {
    const g = geoAll()[geoKey(stop)];
    return g && g.lat != null && g.lng != null ? g : null;
  }
  const failedAt = {};
  function wanted(stop) {
    const g = geoAll()[geoKey(stop)];
    if (failedAt[geoKey(stop)] && Date.now() - failedAt[geoKey(stop)] < FAIL_AGAIN_MS) return false;
    if (!g) return true;
    if (g.none) return Date.now() - (g.at || 0) > NOT_FOUND_AGAIN_DAYS * 864e5;
    return false;
  }
  let finding = false;
  async function findPoints(stops) {
    if (finding || !window.YDClaude || !YDClaude.post || !navigator.onLine) return;
    const todo = stops.filter(wanted).slice(0, LOOKUPS_PER_GO);
    if (!todo.length) return;
    finding = true;
    let changed = false;
    try {
      for (const stop of todo) {
        const k = geoKey(stop), street = driveStreet(stop.st);
        try {
          if (stop.town || stop.zip) {
            const r = await YDClaude.post('/geo/find', { street: street, city: stop.town, state: 'WI', zip: stop.zip });
            if (r && r.found && r.geo) geo[k] = { lat: r.geo.lat, lng: r.geo.lng, town: stop.town || r.geo.town || '', at: Date.now() };
            else if (r && r.found === false) geo[k] = { none: true, at: Date.now() };
            else throw new Error('no answer');
          } else {
            // Typed with no town: the towns that street is in. One = that's it.
            const r = await YDClaude.post('/geo/towns', { street: street, state: 'WI' });
            const t = (r && r.towns) || null;
            if (!t) throw new Error('no answer');
            if (t.length === 1) geo[k] = { lat: t[0].lat, lng: t[0].lng, town: t[0].city || '', zip: t[0].zip || '', guessed: true, at: Date.now() };
            else if (!t.length) geo[k] = { none: true, at: Date.now() };
            else geo[k] = { none: true, towns: t.map(x => ({ city: x.city, zip: x.zip, lat: x.lat, lng: x.lng })).slice(0, 4), at: Date.now() };
          }
          changed = true;
        } catch (e) { failedAt[k] = Date.now(); }
      }
    } finally {
      finding = false;
      if (changed) { keepGeo(); draw(); }
    }
  }

  // The quickest loop from the yard through every stop on the map and back.
  let trip = null, tripAsked = '', tripRuns = 0;
  const coords = pts => pts.map(p => (+p.lng).toFixed(5) + ',' + (+p.lat).toFixed(5)).join(';');
  function yard() {
    const st = window.YDStorm && YDStorm.startPoint ? YDStorm.startPoint() : null;
    return st && st.lat != null ? st : { lat: 43.0731, lng: -89.4012 };
  }
  function keptTrip(sig) {
    try {
      const k = JSON.parse(localStorage.getItem(TRIP_KEY) || 'null');
      return k && k.sig === sig && Date.now() - k.at < TRIP_KEEP_HOURS * 3600e3 ? k : null;
    } catch (e) { return null; }
  }
  async function measure(mapped) {
    const pts = [yard()].concat(mapped.map(pointOf));
    const sig = coords(pts) + '|' + mapped.map(x => x.key).join(',');
    if (sig === tripAsked) return;
    tripAsked = sig;
    if (mapped.length < 2) { trip = null; return; }
    const k = keptTrip(sig);
    if (k) { trip = k; draw(); return; }
    const mine = ++tripRuns;
    try {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = setTimeout(() => ctl && ctl.abort(), 15000);
      const r = await fetch(OSRM + '/trip/v1/driving/' + coords(pts) + '?source=first&roundtrip=true&overview=false',
        ctl ? { signal: ctl.signal } : {}).then(x => { if (!x.ok) throw new Error('router ' + x.status); return x.json(); })
        .finally(() => clearTimeout(timer));
      if (mine !== tripRuns) return;
      const t = r && r.trips && r.trips[0];
      if (!t) throw new Error('no trip');
      const order = mapped.map((x, i) => ({ key: x.key, at: r.waypoints[i + 1].waypoint_index }))
        .sort((a, b) => a.at - b.at).map(x => x.key);
      trip = { sig: sig, order: order, m: t.distance, sec: t.duration, at: Date.now() };
      try { localStorage.setItem(TRIP_KEY, JSON.stringify(trip)); } catch (e) { /* private window */ }
      draw();
    } catch (e) {
      if (mine === tripRuns) { trip = null; tripAsked = ''; }
    }
  }
  // Nearest next stop, straight line: the order with no router answer.
  function nearestOrder(mapped) {
    const left = mapped.slice(), out = [];
    let at = yard();
    while (left.length) {
      let best = 0, bd = Infinity;
      left.forEach((x, i) => {
        const p = pointOf(x), d = Math.pow(p.lat - at.lat, 2) + Math.pow((p.lng - at.lng) * 0.73, 2);
        if (d < bd) { bd = d; best = i; }
      });
      const x = left.splice(best, 1)[0];
      out.push(x); at = pointOf(x);
    }
    return out;
  }
  function inOrder(stops) {
    const mapped = stops.filter(pointOf), rest = stops.filter(x => !pointOf(x));
    let ordered = mapped;
    if (trip && trip.order && trip.order.length === mapped.length && mapped.every(x => trip.order.indexOf(x.key) !== -1)) {
      ordered = trip.order.map(k => mapped.find(x => x.key === k));
    } else if (mapped.length) {
      ordered = nearestOrder(mapped);
    }
    rest.sort((a, b) => low(a.town).localeCompare(low(b.town)) || low(a.words).localeCompare(low(b.words)));
    return { ordered: ordered.concat(rest), mapped: mapped };
  }

  // ------------------------------------------------------------ drawing

  const townOf = stop => s(stop.town) || s((pointOf(stop) || {}).town);
  const fullAddress = stop => oneLine(driveStreet(stop.st), townOf(stop), stop.zip || s((pointOf(stop) || {}).zip));
  const mapsDir = list => 'https://www.google.com/maps/dir//' + list.map(x => encodeURIComponent(fullAddress(x)).replace(/%20/g, '+')).join('/');
  const ago = iso => {
    const d = localDay(iso);
    if (!d) return '';
    const n = Math.round((Date.parse(today()) - Date.parse(d)) / 864e5);
    return n <= 0 ? 'today' : n === 1 ? 'yesterday' : n + ' days ago';
  };
  const moreOpen = {};        // stop key -> its More buttons are showing
  window.slMore = function (k) { if (moreOpen[k]) delete moreOpen[k]; else moreOpen[k] = true; lastSig = ''; draw(); };
  const asking = {};          // stop or lead key -> 'skip' | 'quoted' | 'addr': a choice open under it
  let lastSig = '';

  function emailLink(c) {
    if (!(c.fromEmail && c.fromEmail.link)) return '';
    const link = typeof ydGmailLink === 'function' ? ydGmailLink(c.fromEmail.link) : c.fromEmail.link;
    return /^https:\/\//.test(link) ? '<a class="btn btn-sm" target="_blank" rel="noopener" href="' + esc(link) + '">✉️ Their email</a>' : '';
  }
  // What goes for the whole request says so when it names several properties.
  const allOf = x => (x && x.many > 1 ? ' (all ' + x.many + ')' : '');
  const handOnly = what => HAND_ONLY.test(what) && !/plow/i.test(what);
  // On the stop while driving: Looked at it, Directions, Call, Text. The rest
  // under More.
  function stopHtml(x, n) {
    const c = x.c, k = x.key, id = safe(c.id), what = leadWhat(c);
    const tel = phoneDigits(c.phone);
    const btns = [], more = [];
    if (edits()) {
      btns.push(x.lookedAt
        ? '<button type="button" class="btn btn-sm" onclick="slLooked(\'' + id + '\', \'' + k + '\', false)">↺ Not viewed yet</button>'
        : '<button type="button" class="btn btn-sm btn-filled" onclick="slLooked(\'' + id + '\', \'' + k + '\', true)">✓ Viewed it</button>');
    }
    btns.push('<a class="btn btn-sm" target="_blank" rel="noopener" href="' + esc(mapsDir([x])) + '">🧭 Directions</a>');
    if (tel.length === 10) {
      btns.push('<a class="btn btn-sm" href="tel:' + tel + '">📞 Call</a>');
      btns.push('<a class="btn btn-sm" href="sms:' + tel + '">💬 Text</a>');
    }
    const mail = emailLink(c);
    if (mail) more.push(mail);
    more.push('<button type="button" class="btn btn-sm" onclick="slOpen(\'' + id + '\')">👤 Their page</button>');
    if (x.bid) more.push('<button type="button" class="btn btn-sm" onclick="slBid(\'' + safe(x.bid._id) + '\')">📝 The bid</button>');
    if (edits()) {
      more.push('<button type="button" class="btn btn-sm" onclick="slQuoted(\'' + id + '\')">✓ Already quoted' + esc(allOf(x)) + '</button>');
      more.push('<button type="button" class="btn btn-sm" onclick="slAsk(\'' + id + '\', \'skip\')">✗ Not quoting' + esc(allOf(x)) + '</button>');
      more.push(addrBtn(c));
    }
    const p = pointOf(x);
    const townWord = !s(x.town) && p && p.guessed && p.town ? ' <span class="muted">(town from the map)</span>' : '';
    const g = geoAll()[geoKey(x)];
    const where = !p && g && g.none
      ? (g.towns && g.towns.length ? townPick(c, k, g.towns) : '<div class="sl-note">⚠️ The map doesn’t know this address' + (s(x.town) ? '' : ' with no town') + ' — check it, or add the town.' + (edits() ? ' ' + addrBtn(c) : '') + '</div>')
      : '';
    return '<div class="sl-stop' + (x.lookedAt ? ' sl-seen' : '') + '" id="slS_' + k + '">' +
      '<div class="sl-head"><span class="sl-n">' + (x.lookedAt ? '✓' : n) + '</span><div class="sl-who"><b>' + esc(c.name || 'Someone') + '</b>' +
        (x.many > 1 ? ' <span class="muted">· ' + x.n + ' of ' + x.many + '</span>' : '') +
        '<div class="sl-addr">' + esc(x.words) + (townOf(x) ? ', ' + esc(townOf(x)) : '') + townWord + '</div>' +
        '<small class="muted">' + esc([cameBy(c), ago(c.addedAt) ? 'came in ' + ago(c.addedAt) : '', x.lookedAt ? 'viewed ' + ago(x.lookedAt) : ''].filter(Boolean).join(' · ')) + '</small>' +
        (x.also && x.also.length ? '<small class="muted sl-also">Also asked: ' + esc(x.also.join(', ')) + '</small>' : '') + '</div></div>' +
      (what ? '<div class="sl-what">' + esc(what.slice(0, 260)) + (what.length > 260 ? '…' : '') + '</div>' : '') +
      (x.hand ? '<div class="sl-note">⚠️ They asked for shoveling or a snow blower — check a plow can go there.' +
        (edits() ? ' <button type="button" class="btn btn-sm" onclick="slSkip(\'' + id + '\', 0)">✗ Not quoting — shoveling only</button>' : '') + '</div>' : '') +
      where +
      '<div class="sl-btns">' + btns.join('') +
        '<button type="button" class="btn btn-sm" aria-expanded="' + (moreOpen[k] ? 'true' : 'false') + '" onclick="slMore(\'' + k + '\')">' + (moreOpen[k] ? 'Less ▴' : 'More ▾') + '</button></div>' +
      (moreOpen[k] ? '<div class="sl-btns sl-morerow">' + more.join('') + '</div>' : '') +
      askHtml(c) + '</div>';
  }
  function townPick(c, key, towns) {
    if (!edits()) return '<div class="sl-note">⚠️ That street is in more than one town — check which one with them.</div>';
    return '<div class="sl-note">That street is in more than one town. Which one? ' + towns.map((t, i) => '<button type="button" class="btn btn-sm" onclick="slTown(\'' + safe(c.id) + '\', \'' + safe(key) + '\', ' + i + ')">' + esc(t.city) + (t.zip ? ' ' + esc(t.zip) : '') + '</button>').join(' ') + '</div>';
  }
  const addrBtn = c => '<button type="button" class="btn btn-sm" onclick="slAsk(\'' + safe(c.id) + '\', \'addr\')">✎ Fix the address</button>';
  function askHtml(c) {
    const a = asking[c.id];
    if (!a || !edits()) return '';
    const id = safe(c.id);
    if (a === 'skip') {
      return '<div class="sl-ask"><b>Why not?</b> ' + SKIP_WHY.map((w, i) => '<button type="button" class="btn btn-sm" onclick="slSkip(\'' + id + '\', ' + i + ')">' + esc(w) + '</button>').join(' ') +
        ' <button type="button" class="btn btn-sm" onclick="slAsk(\'' + id + '\', \'\')">Cancel</button></div>';
    }
    if (a === 'addr') {
      return '<div class="sl-ask sl-addr-form"><label>Street <input type="text" class="sl-in" id="slA_' + id + '" maxlength="160" value="' + esc(streetOf(c)) + '" placeholder="123 Oak St"></label>' +
        '<label>Town <input type="text" class="sl-in" id="slT_' + id + '" maxlength="60" value="' + esc(c.city) + '" placeholder="Madison"></label>' +
        '<label class="sl-zipl">ZIP <input type="text" class="sl-in sl-zip" id="slZ_' + id + '" maxlength="10" value="' + esc(c.zip) + '" inputmode="numeric"></label>' +
        ' <button type="button" class="btn btn-sm btn-filled" onclick="slAddrSave(\'' + id + '\')">Save</button>' +
        ' <button type="button" class="btn btn-sm" onclick="slAsk(\'' + id + '\', \'\')">Cancel</button></div>';
    }
    return '';
  }
  function noAddrHtml(x) {
    const c = x.c, id = safe(c.id), what = leadWhat(c);
    const btns = [];
    if (edits()) btns.push('<button type="button" class="btn btn-sm btn-filled" onclick="slAsk(\'' + id + '\', \'addr\')">✎ Add the address</button>');
    const mail = emailLink(c);
    if (mail) btns.push(mail);
    const tel = phoneDigits(c.phone);
    if (tel.length === 10) {
      btns.push('<a class="btn btn-sm" href="tel:' + tel + '">📞 Call</a>');
      btns.push('<a class="btn btn-sm" href="sms:' + tel + '">💬 Text</a>');
    }
    btns.push('<button type="button" class="btn btn-sm" onclick="slOpen(\'' + id + '\')">👤 Their page</button>');
    if (edits()) {
      btns.push('<button type="button" class="btn btn-sm" onclick="slQuoted(\'' + id + '\')">✓ Already quoted</button>');
      btns.push('<button type="button" class="btn btn-sm" onclick="slAsk(\'' + id + '\', \'skip\')">✗ Not quoting</button>');
    }
    return '<div class="sl-stop sl-noaddr"><div class="sl-who"><b>' + esc(c.name || 'Someone') + '</b>' +
      (s(c.city) ? ' <span class="muted">· ' + esc(c.city) + '</span>' : '') +
      '<div><small class="muted">' + esc([cameBy(c), ago(c.addedAt) ? 'came in ' + ago(c.addedAt) : ''].filter(Boolean).join(' · ')) + '</small></div></div>' +
      (what ? '<div class="sl-what">' + esc(what.slice(0, 260)) + (what.length > 260 ? '…' : '') + '</div>' : '') +
      (handOnly(what) ? '<div class="sl-note">⚠️ They asked for shoveling or a snow blower.' +
        (edits() ? ' <button type="button" class="btn btn-sm" onclick="slSkip(\'' + id + '\', 0)">✗ Not quoting — shoveling only</button>' : '') + '</div>' : '') +
      '<div class="sl-btns">' + btns.join('') + '</div>' + askHtml(c) + '</div>';
  }
  function mapsButtons(list) {
    if (!list.length) return '';
    const out = [];
    for (let i = 0; i < list.length; i += MAPS_STOPS) {
      const part = list.slice(i, i + MAPS_STOPS);
      const words = list.length <= MAPS_STOPS ? '🗺️ Drive them in Google Maps' :
        '🗺️ Stops ' + (i + 1) + '–' + (i + part.length) + ' in Google Maps';
      out.push('<a class="btn btn-sm btn-accent" target="_blank" rel="noopener" href="' + esc(mapsDir(part)) + '">' + words + '</a>');
    }
    out.push('<button type="button" class="btn btn-sm" onclick="slCopy()">📋 Copy the list</button>');
    return '<div class="sl-maps">' + out.join('') + '</div>';
  }
  function tripWords(mapped) {
    if (mapped.length < 2) return '';
    if (trip && trip.sig === tripAsked && trip.order.length === mapped.length) {
      const mi = trip.m / 1609.344, h = Math.floor(trip.sec / 3600), m = Math.round((trip.sec % 3600) / 60);
      return 'About ' + Math.round(mi) + ' mi and ' + (h ? h + ' h ' : '') + m + ' min of driving in this order, from the yard and back. Google Maps starts from where you are.';
    }
    return 'Nearest stop next, from the yard (driving times come when the map answers). Google Maps starts from where you are.';
  }
  // The list as words, to paste in a text or a note.
  let copyList = [];
  window.slCopy = function () {
    const text = copyList.map((x, i) => (i + 1) + '. ' + (x.c.name || 'Someone') + ' — ' + fullAddress(x) +
      (phoneDigits(x.c.phone).length === 10 ? ' — ' + s(x.c.phone) : '') + (x.lookedAt ? ' (viewed)' : '')).join('\n');
    const done = () => toast('List copied: ' + copyList.length + ' stop' + (copyList.length === 1 ? '' : 's'));
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => toast('Couldn’t copy it on this device'));
    else toast('Couldn’t copy it on this device');
  };

  let open = { quoted: false, skipped: false };
  let shown = null;          // the last list worked out, for the count and Home
  function draw() {
    const sec = el('snowLookSection'), wrap = el('snowLookWrap'), badge = el('snowLookBadge');
    if (!sec || !wrap) return;
    const ok = sees() && !stormOn();
    sec.hidden = !ok;
    if (!ok) { shown = null; tell(); return; }
    const L = compile();
    shown = L;
    const look = inOrder(L.look), looked = inOrder(L.looked);
    if (look.mapped.length) measure(look.mapped);
    findPoints(L.look.concat(L.looked));
    const toView = look.ordered.filter(x => !x.lookedAt).length;
    copyList = look.ordered;
    const counts = toView + ' to view' + (L.looked.length ? ' · ' + L.looked.length + ' to price' : '') +
      (L.noAddress.length ? ' · ' + L.noAddress.length + ' need' + (L.noAddress.length === 1 ? 's' : '') + ' an address' : '');
    if (badge && badge.textContent !== counts) badge.textContent = counts;
    let n = 0;
    const parts = [];
    parts.push('<p class="sl-lead muted">Snow requests still waiting on a quote, from emails, Google requests and website forms. Each comes off by itself once its quote is in QuickBooks (by the next morning).</p>');
    if (edits()) parts.push(addFormHtml());
    if (look.ordered.length) {
      parts.push('<div class="sl-group"><div class="sl-group-head"><b>📍 To view (' + (toView < look.ordered.length ? toView + ' left of ' + look.ordered.length : toView) + ')</b><small class="muted">' + esc(tripWords(look.mapped)) + '</small></div>' +
        mapsButtons(look.ordered) + look.ordered.map(x => stopHtml(x, ++n)).join('') + '</div>');
    } else {
      const none = !Object.keys(YDCustomers.all() || {}).length;
      parts.push('<p class="muted sl-empty">' + (none ? 'Reading the leads…' : 'No snow properties to view right now. A snow request that comes in lands here by itself.') + '</p>');
    }
    if (L.noAddress.length) {
      parts.push('<div class="sl-group"><div class="sl-group-head"><b>✉️ Waiting on an address (' + L.noAddress.length + ')</b><small class="muted">They didn’t say where. Add it here once they do.</small></div>' +
        L.noAddress.sort((a, b) => s(b.c.addedAt).localeCompare(s(a.c.addedAt))).map(noAddrHtml).join('') + '</div>');
    }
    if (looked.ordered.length) {
      let m = 0;
      parts.push('<div class="sl-group"><div class="sl-group-head"><b>✓ Viewed — price them (' + looked.ordered.length + ')</b><small class="muted">They come off once the quote is in QuickBooks.</small></div>' +
        looked.ordered.map(x => stopHtml(x, ++m)).join('') + '</div>');
    }
    if (L.quoted.length) {
      parts.push('<details class="sl-fold"' + (open.quoted ? ' open' : '') + ' ontoggle="slFold(\'quoted\', this.open)"><summary>✓ Quoted this season (' + L.quoted.length + ')</summary>' +
        L.quoted.map(q => '<div class="sl-done"><b>' + esc(q.c.name) + '</b>' + (q.stop ? ' · ' + esc(q.stop) : '') + '<div class="muted">' + esc(q.words) + '</div>' +
          (edits() ? (q.how === 'hand'
            ? '<button type="button" class="btn btn-sm" onclick="slUnquote(\'' + safe(q.c.id) + '\')">↺ Not quoted yet</button>'
            : q.how === 'auto' ? '<button type="button" class="btn btn-sm" onclick="slNotTheirs(\'' + safe(q.c.id) + '\')">That’s not their quote — back on the list</button>' : '') : '') + '</div>').join('') +
        '</details>');
    }
    if (L.skipped.length) {
      parts.push('<details class="sl-fold"' + (open.skipped ? ' open' : '') + ' ontoggle="slFold(\'skipped\', this.open)"><summary>✗ Not quoting (' + L.skipped.length + ')</summary>' +
        L.skipped.map(q => '<div class="sl-done"><b>' + esc(q.c.name) + '</b><div class="muted">' + esc(q.why) + '</div>' +
          (edits() && q.c.snowVisit && q.c.snowVisit.skip ? '<button type="button" class="btn btn-sm" onclick="slUnskip(\'' + safe(q.c.id) + '\')">↺ Back on the list</button>' : '') + '</div>').join('') +
        '</details>');
    }
    const html = parts.join('');
    // Not while he is typing in a box here: a redraw would lose the words.
    const typing = document.activeElement && wrap.contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (typing) { pending = true; return tell(); }
    if (html !== lastSig) { wrap.innerHTML = html; lastSig = html; restoreAdd(); }
    tell();
  }
  let pending = false;
  let toldSig = '';
  function tell() {
    const sig = shown ? shown.look.filter(x => !x.lookedAt).length + '|' + shown.looked.length + '|' + shown.noAddress.length : '';
    if (sig === toldSig) return;
    toldSig = sig;
    document.dispatchEvent(new CustomEvent('yd-snow-look'));
  }

  // ------------------------------------------------------------ adding one by hand
  //
  // A call or a text: a lead like any other (Customers → Leads), tagged snow.
  let addOpen = false;
  const addDraft = {};
  function addFormHtml() {
    if (!addOpen) return '<div class="sl-addbar"><button type="button" class="btn btn-sm" onclick="slAddOpen(true)">+ Add a property</button></div>';
    const box = (k, label, ph, extra) => '<label>' + label + ' <input type="text" class="sl-in" id="slN_' + k + '" maxlength="160" placeholder="' + esc(ph) + '"' + (extra || '') + '></label>';
    return '<div class="sl-add">' +
      box('name', 'Name', 'Who asked') + box('street', 'Street', '123 Oak St') + box('city', 'Town', 'Madison') +
      box('phone', 'Phone', '608 555 0100', ' inputmode="tel"') + box('email', 'Email', 'name@example.com', ' inputmode="email"') +
      box('what', 'What they want', 'Driveway and walks, salt') +
      '<div class="sl-btns"><button type="button" class="btn btn-sm btn-filled" onclick="slAddSave()">Add it</button>' +
      '<button type="button" class="btn btn-sm" onclick="slAddOpen(false)">Cancel</button></div></div>';
  }
  // Words typed survive a redraw.
  function restoreAdd() {
    ['name', 'street', 'city', 'phone', 'email', 'what'].forEach(k => {
      const b = el('slN_' + k);
      if (!b) return;
      if (addDraft[k] != null) b.value = addDraft[k];
      b.oninput = () => { addDraft[k] = b.value; };
    });
  }
  window.slAddOpen = function (on) {
    addOpen = !!on;
    if (!on) Object.keys(addDraft).forEach(k => delete addDraft[k]);
    lastSig = ''; draw();
    if (on) { const b = el('slN_name'); if (b) b.focus(); }
  };
  window.slAddSave = function () {
    if (!edits() || !window.YDDb) return;
    const v = k => s((el('slN_' + k) || {}).value);
    const street = v('street'), city = v('city');
    if (!v('name') && !street) { toast('Give a name or a street'); const b = el('slN_name'); if (b) b.focus(); return; }
    // No name from a quick call: the street stands in for one.
    const name = v('name') || 'Snow request · ' + street;
    const words = v('name') ? name.split(/\s+/) : [name];
    const nowIso = new Date().toISOString();
    const rec = { firstName: words.length > 1 ? words.slice(0, -1).join(' ') : name, lastName: words.length > 1 ? words[words.length - 1] : '',
      business: '', phone: v('phone'), mobile: '', email: v('email').toLowerCase(), street: street, city: city, state: 'WI', zip: '',
      name: name, address: oneLine(street, city, ''), tags: ['Snow Removal'], note: v('what'), source: 'hand', addedAt: nowIso, updatedAt: nowIso };
    const id = 'ld' + Date.now().toString(36);
    Promise.resolve(window.YDDb.put('customers', id, rec)).catch(e => toast('Not saved: ' + ((e && e.code) || 'error')));
    Object.keys(addDraft).forEach(k => delete addDraft[k]);
    addOpen = false; lastSig = '';
    setTimeout(draw, 50);
    if (typeof showUndo === 'function') {
      showUndo('Added ' + name + ' to the snow list', () => {
        Promise.resolve(window.YDDb.remove('customers', id)).catch(e => toast('Not taken off: ' + ((e && e.code) || 'error')));
      });
    }
  };

  // ------------------------------------------------------------ choices

  function visit(id) { const c = (YDCustomers.all() || {})[id]; return c ? (c.snowVisit || {}) : null; }
  function save(id, patch, words, undo) {
    if (!edits() || !window.YDDb) { toast('You can look at this list but not change it'); return; }
    const all = YDCustomers.all() || {};
    if (!all[id]) return;
    const now = new Date().toISOString();
    const by = (window.YDAuth && YDAuth.user && (YDAuth.user.displayName || YDAuth.user.email)) || '';
    const data = { snowVisit: patch(now, by), updatedAt: now };
    // Seen at once here; the server's copy follows (yd-customers redraws).
    all[id].snowVisit = merge(all[id].snowVisit || {}, data.snowVisit);
    Promise.resolve(window.YDDb.put('customers', id, data)).catch(e => toast('Not saved: ' + ((e && e.code) || 'error')));
    delete asking[id];
    lastSig = ''; draw();
    if (words && undo && typeof showUndo === 'function') showUndo(words, () => save(id, undo, '', null));
    else if (words) toast(words);
  }
  // A save merges, so a cleared key is written null: kept the same way here.
  function merge(a, b) {
    const out = Object.assign({}, a);
    Object.keys(b).forEach(k => {
      out[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' ? merge(a[k], b[k]) : b[k];
    });
    return out;
  }
  window.slLooked = function (id, key, on) {
    const k = safe(key);
    const was = ((visit(id) || {}).looked || {})[k] || null;
    save(id, (now, by) => ({ looked: { [k]: on ? { at: now, by: by } : null } }), on ? 'Viewed — it goes under "price them" tomorrow' : 'Back on the list to view',
      () => ({ looked: { [k]: was } }));
  };
  window.slAsk = function (id, what) {
    if (what) asking[id] = what; else delete asking[id];
    lastSig = ''; draw();
    const b = el(what === 'addr' ? 'slA_' + safe(id) : '');
    if (b) b.focus();
  };
  window.slSkip = function (id, i) {
    const why = SKIP_WHY[i] || 'Not quoting';
    save(id, (now, by) => ({ skip: { why: why, at: now, by: by } }), 'Not quoting: ' + why, () => ({ skip: null }));
  };
  window.slUnskip = function (id) { save(id, () => ({ skip: null }), 'Back on the list', null); };
  window.slQuoted = function (id) {
    save(id, (now, by) => ({ quoted: { at: now, by: by, note: '' } }), 'Marked quoted — off the list', () => ({ quoted: null }));
  };
  window.slUnquote = function (id) { save(id, () => ({ quoted: null }), 'Back on the list', null); };
  window.slNotTheirs = function (id) {
    save(id, () => ({ notQuoted: true }), 'Back on the list — that quote won’t count for them', () => ({ notQuoted: null }));
  };
  window.slFold = function (k, on) { open[k] = !!on; };
  window.slOpen = function (id) { if (typeof window.openCustomer === 'function') window.openCustomer(id); };
  window.slBid = function (jobId) {
    if (typeof switchTab === 'function') switchTab('job');
    if (typeof loadJob === 'function') loadJob(jobId);
  };
  // A street that is in several towns: the one he picks goes on the lead.
  window.slTown = function (id, key, i) {
    const c = (YDCustomers.all() || {})[id];
    if (!c || !edits()) return;
    const st = stopsOf(Object.assign({}, c, { id: id })).find(x => x.key === safe(key));
    const g = st ? geoAll()[geoKey(st)] : null;
    const t = g && g.towns && g.towns[i];
    if (!t) return;
    writeAddress(id, streetOf(c), t.city, t.zip || c.zip);
  };
  window.slAddrSave = function (id) {
    const v = k => s((el(k + safe(id)) || {}).value);
    const street = v('slA_'), city = v('slT_'), zip = v('slZ_');
    if (!/\d/.test(street)) { toast('Put the house number in the street'); const b = el('slA_' + safe(id)); if (b) b.focus(); return; }
    if (!splitStops(street, city).stops.length) { toast('That doesn\u2019t read as a street address'); return; }
    writeAddress(id, street, city, zip);
  };
  function writeAddress(id, street, city, zip) {
    if (!edits() || !window.YDDb) return;
    const c = (YDCustomers.all() || {})[id];
    if (!c) return;
    const was = { street: s(c.street), city: s(c.city), zip: s(c.zip), address: s(c.address) };
    const now = { street: street, city: city, zip: zip, state: s(c.state) || 'WI', address: oneLine(street, city, zip), updatedAt: new Date().toISOString() };
    Object.assign(c, now);
    Promise.resolve(window.YDDb.put('customers', id, now)).catch(e => toast('Not saved: ' + ((e && e.code) || 'error')));
    delete asking[id];
    lastSig = ''; draw();
    if (typeof showUndo === 'function') {
      showUndo('Address saved on ' + (c.name || 'their page'), () => {
        Object.assign(c, was);
        Promise.resolve(window.YDDb.put('customers', id, Object.assign({}, was, { updatedAt: new Date().toISOString() }))).catch(() => {});
        lastSig = ''; draw();
      });
    }
  }

  // ------------------------------------------------------------ when to draw

  let timer = null;
  function soon() { clearTimeout(timer); timer = setTimeout(draw, 150); }
  ['yd-customers', 'yd-snow-accounts', 'yd-storm-changed', 'yd-jobs-changed', 'yd-route-order'].forEach(ev => document.addEventListener(ev, soon));
  document.addEventListener('yd-auth', () => { lastSig = ''; geo = null; trip = null; tripAsked = ''; soon(); });
  // Leaving a box here draws what came in while he typed.
  document.addEventListener('focusout', e => {
    const wrap = el('snowLookWrap');
    if (pending && wrap && wrap.contains(e.target)) setTimeout(() => { if (pending) { pending = false; draw(); } }, 0);
  });
  window.addEventListener('online', soon);

  // Home's line, and its link.
  window.openSnowLook = function () {
    if (typeof switchTab === 'function') switchTab('snow');
    if (window.YDParts) YDParts.show('snow', 'quote');
    draw();
    const sec = el('snowLookSection');
    if (sec) { try { sec.scrollIntoView({ block: 'start' }); } catch (e) { /* old browser */ } }
  };
  window.YDSnowLook = {
    draw: draw,
    counts: () => {
      if (!shown && sees() && !stormOn()) shown = compile();
      if (!shown) return { look: 0, looked: 0, noAddress: 0, towns: [] };
      const towns = [], left = shown.look.filter(x => !x.lookedAt);
      left.forEach(x => { const t = townOf(x); if (t && towns.indexOf(t) === -1) towns.push(t); });
      return { look: left.length, looked: shown.looked.length, noAddress: shown.noAddress.length, towns: towns };
    },
    // For tests: the pure parts.
    _splitStops: splitStops, _houseKeys: houseKeys, _keysOfAddress: keysOfAddress, _compile: compile, _nameKeys: nameKeys,
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', soon); else soon();
})();

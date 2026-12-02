// What was bought for a job against what was quoted for it.
//
// Jonah (1 Dec 2026), on a job with 73 lines bought and 62 of them marked
// "not quoted?": "i feel like we can probably match some of this stuff so it
// doesnt all say not quoted also i want credit card processing fees matched
// to which items theyre for same with fuel surcharges. i want to be able to
// see an accurate view of what wasnt quoted for jobs that we ended up
// buying." A bought line was "not quoted?" unless most of the words of an
// order-list line were in it -- and a receipt never writes a thing the way an
// estimate does ("Washed sand" is the estimate's "Leveling / Bedding Sand",
// "Spunbound weed barrier" its landscape fabric), so nearly everything was.
// The sales tax, the card fee, the fuel surcharge and the delivery were each
// a line "not quoted" of their own. And once lines matched, six loads of
// road gravel would all have read quoted against an estimate for 6 tons of
// the 10 bought. So, for each line bought:
//   - card fees, fuel surcharges and sales tax are not things bought: each
//     is added to the lines it was charged on (spread). A fuel surcharge is
//     on what it names ("10% on forklift fee") or the line it is the percent
//     of (10% of the $53 delivery), else the delivery charges on its
//     receipt; a card fee on everything on its receipt; the tax on the lot;
//   - delivery, handling, forklift and pallet deposits are charges, not
//     materials: counted on their own, never "not quoted";
//   - a material is the estimate line that is the same Supplies item, else
//     the one written most alike (supplymatch.js likeness: plurals, trade
//     words, the word for what it is), else the one whose thing its words
//     name (within: "tahoe pavers cascade color" is the pavers), and is
//     quoted up to the amount the
//     estimate has (5% over is the yard's scale, not more bought). What goes
//     past it, or what is on no line, is on the change order when the
//     change order names it (the invoice's change-order lines, the job's
//     add-ons), else not quoted;
//   - amounts are compared only when they are in units that compare (tons
//     and hundredweights, yards and cubic feet, bags and each); a line
//     bought in other units than quoted (pavers by the layer, quoted by the
//     square foot) is quoted with no amount claimed either way.
// A job with no estimate lines and no order list has nothing to compare
// with, and nothing is marked. Plain code: no Claude call.
(function () {
  'use strict';

  const num = v => { const n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, '')); return isFinite(n) ? n : null; };
  const toCents = v => { const n = num(v); return n === null ? 0 : Math.round(n * 100); };

  // ---------------------------------------------------------- what a line is

  const TAX = /^\s*(sales\s+|use\s+)?tax(es)?\b/i;
  // Before the surcharge test: "card surcharge 3%" is a card fee. "Card"
  // only after credit/debit or right before the fee ("Card fee"), so a gift
  // card or a card table is something bought.
  const CARD_FEE = /\b(credit|debit)\s*card\b.*\b(fee|surcharge|charge)s?\b|\bcard\s+(processing\s+)?(fee|surcharge)s?\b|\bprocessing\s+fees?\b|\bconvenience\s+fees?\b/i;
  const SURCHARGE = /\bsur-?charges?\b/i;
  const CHARGE = /\b(delivery|deliveries|freight|shipping|handling|forklift|curbside|deposits?|drop[- ]off\s+fee|unload(ing)?\s+fee|crane|boom\s+truck|travel\s+fees?|service\s+fees?|trip\s+charges?)\b/i;
  function kindOf(m) {
    const t = String((m && m.item) || '');
    if (TAX.test(t)) return 'tax';
    if (CARD_FEE.test(t)) return 'fee';
    if (SURCHARGE.test(t)) return 'surcharge';
    if (CHARGE.test(t)) return 'charge';
    return 'item';
  }
  const FEELIKE = { tax: 1, fee: 1, surcharge: 1 };

  // The lines of one receipt (the part of it put on this job), or for lines
  // typed in by hand, those of one day from one place. A typed line with no
  // day and no place is a group of its own: nothing says it was bought with
  // any other.
  const groupOf = (m, i) => {
    if (m.splitId || m.receiptId) return m.splitId || m.receiptId;
    const where = String(m.location || '').toLowerCase().trim();
    return m.date || where ? 'hand|' + (m.date || '') + '|' + where : 'alone|' + i;
  };

  // `total` cents in parts as near the weights as whole cents allow, adding
  // up to it exactly (largest remainder). No weight to go by: equal parts.
  function spreadCents(total, weights) {
    const n = weights.length;
    if (!n) return [];
    const neg = total < 0, t = Math.abs(total);
    let w = weights.map(x => Math.max(0, Number(x) || 0));
    let sum = w.reduce((s, x) => s + x, 0);
    if (!(sum > 0)) { w = w.map(() => 1); sum = n; }
    const raw = w.map(x => t * x / sum), out = raw.map(Math.floor);
    let left = t - out.reduce((s, x) => s + x, 0);
    raw.map((x, i) => [x - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
    return neg ? out.map(x => -x) : out;
  }

  const sigWords = s => String(s || '').toLowerCase().replace(/[^a-z]+/g, ' ').split(' ')
    .filter(w => w.length >= 3 && ['the', 'and', 'fee', 'fees', 'charge', 'service'].indexOf(w) === -1)
    .map(w => w.replace(/(ies)$/, 'y').replace(/s$/, ''));
  // What a surcharge says it is on ("10% on forklift fee"): the lines whose
  // words those are.
  function namedTargets(text, base) {
    const at = String(text || '').match(/\bon\s+(?:the\s+|all\s+)?(.+)$/i);
    if (!at) return [];
    const want = sigWords(at[1]);
    if (!want.length) return [];
    return base.filter(b => { const have = sigWords(b.m.item); return want.every(w => have.indexOf(w) !== -1); });
  }
  const pctOf = text => { const p = String(text || '').match(/(\d+(?:\.\d+)?)\s*%/); return p ? parseFloat(p[1]) : null; };
  const near = (a, b) => Math.abs(a - b) <= Math.max(1, Math.round(Math.abs(b) * 0.005));

  // Every line with its own cents and what it carries of the tax and fees on
  // its receipt. rows[i] for list[i]: {kind, cents, allIn, tax, fee, sur,
  // onto: [{i, cents}] (a tax/fee/surcharge line: the lines it went on)}.
  function spread(list) {
    const rows = (Array.isArray(list) ? list : []).map(m => {
      const ok = m && typeof m === 'object';
      const kind = ok ? kindOf(m) : 'item';
      return { kind: kind, cents: ok ? toCents(m.price) : 0, tax: 0, fee: 0, sur: 0, onto: [], m: ok ? m : {} };
    });
    const groups = {};
    rows.forEach((r, i) => { r.i = i; const k = groupOf(r.m, i); (groups[k] = groups[k] || []).push(r); });
    Object.keys(groups).forEach(k => {
      const g = groups[k];
      const base = g.filter(r => !FEELIKE[r.kind]);
      if (!base.length) return;
      const give = (from, targets, weights, field) => {
        const parts = spreadCents(from.cents, weights);
        targets.forEach((t, j) => { if (!parts[j]) return; t[field] += parts[j]; from.onto.push({ i: t.i, cents: parts[j] }); });
      };
      // Fuel surcharges: on what they name, else on the line (or the
      // charges, or all of it) they are the percent of, else the charges.
      g.filter(r => r.kind === 'surcharge').forEach(s => {
        let to = namedTargets(s.m.item, base);
        const pct = pctOf(s.m.item);
        if (!to.length && pct) {
          const fit = base.filter(b => near(Math.round(b.cents * pct / 100), s.cents));
          // Two lines it could be the percent of: the nearest one above it
          // (a surcharge line comes after what it is on).
          if (fit.length) to = [fit.filter(b => b.i < s.i).pop() || fit[0]];
        }
        const charges = base.filter(b => b.kind === 'charge');
        if (!to.length && pct) {
          const sum = arr => arr.reduce((t, b) => t + b.cents, 0);
          if (charges.length && near(Math.round(sum(charges) * pct / 100), s.cents)) to = charges;
          else if (near(Math.round(sum(base) * pct / 100), s.cents)) to = base;
        }
        if (!to.length) to = charges.length ? charges : base;
        give(s, to, to.map(b => b.cents), 'sur');
      });
      // Card fees: on everything on the receipt, as charged.
      g.filter(r => r.kind === 'fee').forEach(f => give(f, base, base.map(b => b.cents + b.sur), 'fee'));
      // The tax: on the lot, fees and all.
      g.filter(r => r.kind === 'tax').forEach(t => give(t, base, base.map(b => b.cents + b.sur + b.fee), 'tax'));
    });
    rows.forEach(r => { r.allIn = FEELIKE[r.kind] && r.onto.length ? 0 : r.cents + r.sur + r.fee + r.tax; });
    return rows;
  }

  // ------------------------------------------------------------- amounts

  // "1.25 tons", "376 sq ft (4 pallets)", "5" -> {n, u}.
  function readQty(v, unit) {
    if (typeof v === 'number') return isFinite(v) && v > 0 ? { n: v, u: String(unit || '') } : null;
    const s = String(v == null ? '' : v).trim();
    const m = s.match(/^(\d+(?:\.\d+)?|\.\d+)\s*(.*)$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!(n > 0)) return null;
    const said = m[2].replace(/\(.*$/, '').replace(/[,;].*$/, '').trim();
    return { n: n, u: String(unit || '').trim() || said };
  }
  const unitKey = u => window.YDMatch && YDMatch.unitKey ? YDMatch.unitKey(u) : String(u || '').toLowerCase().trim().replace(/s$/, '');
  // An amount in a unit it can be added up in: tons, yards, feet, square
  // feet, gallons, days, or a count (of what, '' for each).
  const PER = { ton: ['ton', 1], lb: ['ton', 1 / 2000], cwt: ['ton', 0.05], hundredweight: ['ton', 0.05],
    yd: ['yd', 1], cuft: ['yd', 1 / 27], lf: ['ft', 1], sqft: ['sqft', 1], gal: ['gal', 1], day: ['day', 1] };
  function measure(q) {
    if (!q) return null;
    const k = unitKey(q.u);
    if (PER[k]) return { fam: PER[k][0], v: q.n * PER[k][1], what: '' };
    return { fam: 'n', v: q.n, what: k === 'each' || k === '' ? '' : k };
  }
  // Counts compare when they are counts of the same thing, or one is "each"
  // and the other a unit that is one thing (a roll, a bag, a kit) -- never
  // each against a pallet, a layer or a bundle, which hold many.
  const MANY = ['pallet', 'layer', 'bundle', 'case', 'pack', 'box', 'cube', 'skid', 'carton', 'dozen', 'set', 'lot'];
  const compares = (a, b) => !!a && !!b && a.fam === b.fam && (a.fam !== 'n' || a.what === b.what ||
    (!a.what && MANY.indexOf(b.what) === -1) || (!b.what && MANY.indexOf(a.what) === -1));
  const UNIT_WORD = { ton: ['ton', 'tons'], yd: ['yd', 'yd'], ft: ['ft', 'ft'], sqft: ['sq ft', 'sq ft'], gal: ['gal', 'gal'], day: ['day', 'days'] };
  const round2 = v => Math.round(v * 100) / 100;
  function amountWords(v, ms) {
    const n = round2(v);
    const w = UNIT_WORD[ms.fam];
    if (w) return n + ' ' + (n === 1 ? w[0] : w[1]);
    return ms.what ? n + ' ' + ms.what + (n === 1 ? '' : 's') : String(n);
  }
  const SCALE = 0.05;           // over by this much of the estimate's amount is the scale, not more bought

  // ----------------------------------------------------------- the quote

  // Dimension lumber goes by its size: "Pressure-treated 2x10x12 pine" and
  // "2x10x12 PT lumber" are the same board, whatever else each says, and
  // two estimate lines of one board ("4x4x10 wall lumber", "4x4x10 posts")
  // are one stock. '' for anything that isn't wood with three sizes.
  const WOOD = /\b(lumber|pine|cedar|fir|spruce|timbers?|boards?|posts?|pt|treated|wood|cedar-?tone|s4s|studs?|joists?|planks?)\b/i;
  function lumberKey(s) {
    const t = String(s || '');
    if (!WOOD.test(t)) return '';
    const m = t.match(/(?:^|[^\d.\/])(\d{1,2})\s*[x×]\s*(\d{1,2})\s*[x×]\s*(\d{1,2})(?![\d.\/])/i);
    return m ? m[1] + 'x' + m[2] + 'x' + m[3] : '';
  }

  // The estimate's materials, and the order list (lines made from the
  // estimate or a file, or added there): one line per thing, the estimate's
  // amount first.
  function quoteLines(job, cat) {
    const lines = [];
    const items = (cat && cat.items) || {};
    const keyOf = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const find = (sid, name) => lines.find(l => (sid && l.sids.indexOf(sid) !== -1) || (name && l.keys.indexOf(keyOf(name)) !== -1) ||
      (lumberKey(name) && l.lks.indexOf(lumberKey(name)) !== -1));
    const add = (sid, name, q, src) => {
      const nm = String(name || (sid && items[sid] && items[sid].name) || '').trim();
      if (!nm && !sid) return;
      let l = find(sid, nm);
      if (!l) { l = { n: lines.length, names: [], keys: [], sids: [], qtys: [], lks: [] }; lines.push(l); }
      const lk = lumberKey(nm);
      if (lk && l.lks.indexOf(lk) === -1) l.lks.push(lk);
      if (nm && l.keys.indexOf(keyOf(nm)) === -1) { l.names.push(nm); l.keys.push(keyOf(nm)); }
      if (sid && l.sids.indexOf(sid) === -1) l.sids.push(sid);
      const ms = measure(q);
      if (ms && ms.v > 0) { ms.src = src; l.qtys.push(ms); }
    };
    const est = job && job.estimate && Array.isArray(job.estimate.materials) ? job.estimate.materials : [];
    est.forEach(m => {
      if (!m || typeof m !== 'object') return;
      const q = num(m.qty), waste = num(m.wastePct) || 0;
      add(m.supplyId || '', m.name, q > 0 ? { n: q * (1 + waste / 100), u: m.unit || '' } : null, 'est');
    });
    (job && Array.isArray(job.orderItems) ? job.orderItems : []).forEach(o => {
      if (!o || typeof o !== 'object' || !o.name) return;
      add(o.supplyId || '', o.name, readQty(o.quantity, ''), 'order');
    });
    // What the matcher holds a bought line up to: each of the line's names on
    // its own, and its Supplies items with what each is also called. One at a
    // time, as a size in one ("Compacted Aggregate Base (6")", the depth)
    // would rule out a bought line that another ("Road gravel") is.
    lines.forEach(l => {
      l.items = l.names.map((nm, k) => ({ id: 'quoted:' + l.keys[k], name: nm, also: '' }))
        .concat(l.sids.filter(id => items[id] && items[id].name)
          .map(id => ({ id: 'quoted:supply:' + id, name: items[id].name, also: String(items[id].also || '') })));
      l.allNames = l.names.concat(l.sids.map(id => (items[id] && items[id].name) || '').filter(Boolean));
    });
    return lines;
  }

  // How much of a line was quoted, in a unit a bought amount compares with:
  // the estimate's entries for it added up (sand for the patio and sand for
  // the wall), the order list's the same, and the larger of the two -- the
  // order list is mostly the estimate again, or what was really ordered.
  function capFor(l, ms) {
    const fit = l.qtys.filter(q => compares(q, ms));
    if (!fit.length) return null;
    const unit = fit[0];
    const same = fit.filter(q => q.fam === unit.fam && q.what === unit.what);
    const sum = src => same.filter(q => q.src === src).reduce((t, q) => t + q.v, 0);
    return { fam: unit.fam, what: unit.what, v: Math.max(sum('est'), sum('order')) };
  }

  // The change orders' words: the QuickBooks invoice's change-order lines and
  // the job's add-ons.
  function changeTexts(job) {
    const out = [];
    const ref = (job && job.qbInvoiceRef) || {};
    (Array.isArray(ref.changes) ? ref.changes : []).forEach(c => { if (c) out.push([c.name, c.item, c.words].filter(Boolean).join(' ')); });
    (job && Array.isArray(job.additionalCosts) ? job.additionalCosts : []).forEach(e => { if (e) out.push([e.name, e.notes].filter(Boolean).join(' ')); });
    return out.filter(t => String(t).trim());
  }
  const saidIn = (names, texts) => !!window.YDMatch && !!YDMatch.saidIn &&
    names.some(n => n && texts.some(t => YDMatch.saidIn(n, t)));

  // Which Supplies item a bought line is: its supplier's item number or its
  // name in Supplies, else the one item it plainly is (supplymatch.js).
  // Kept until Supplies changes.
  const supplyKept = new Map();
  document.addEventListener('yd-supplies', () => supplyKept.clear());
  function supplyOf(m, cat) {
    const key = [m.vendor || m.location || '', m.itemNo || '', m.item || ''].join('|');
    if (supplyKept.has(key)) return supplyKept.get(key);
    let id = '';
    try {
      const S = window.YDSupplies;
      const vendor = m.vendor || String(m.location || '').split(' #')[0];
      const it = S && S.findSupply ? S.findSupply(vendor, m.itemNo || '', m.item || '') : null;
      if (it && it.id) id = it.id;
      else if (cat && cat.items && window.YDMatch) {
        const skip = (window.YDPricing && YDPricing.NOT_FOR_ESTIMATES) || [];
        const got = YDMatch.match({ name: String(m.item || ''), unit: String(m.unit || '') }, cat, skip, { anyUnit: true });
        if (got.sure) id = got.sure.id;
      }
    } catch (e) { id = ''; }
    supplyKept.set(key, id);
    return id;
  }

  // The estimate line a bought line is, or null.
  function lineFor(m, lines, cat, ms) {
    const sid = supplyOf(m, cat);
    if (sid) {
      const l = lines.find(x => x.sids.indexOf(sid) !== -1);
      if (l) return l;
    }
    // A board: the line of that size, and never a line of another size.
    const lk = lumberKey(m.item);
    if (lk) {
      const l = lines.find(x => x.lks.indexOf(lk) !== -1);
      if (l) return l;
    }
    const otherBoard = l => !!lk && l.lks.length > 0 && l.lks.indexOf(lk) === -1;
    if (!window.YDMatch || !YDMatch.likeness) return null;
    let best = null;
    lines.forEach(l => {
      if (otherBoard(l)) return;
      let f = null;
      l.items.forEach(it => {
        const x = YDMatch.likeness(String(m.item || ''), it);
        // The word for what it is with a third of the rest; or half of them
        // when its own word for what it is (past colours and pack words) is
        // still the estimate's: "Holland pavers charcoal" is the pavers,
        // "wall block adhesive" is not the wall block.
        const ok = x && (x.headC >= 0.7 ? x.score >= 0.3
          : x.score >= 0.5 && (!YDMatch.namesThing || YDMatch.namesThing(String(m.item || ''), it.name)));
        if (ok && (!f || x.rank > f.rank)) f = x;
      });
      if (!f) return;
      const cmp = l.qtys.some(q => compares(q, ms)) ? 1 : 0;
      if (!best || f.rank > best.rank + 1e-9 || (Math.abs(f.rank - best.rank) <= 1e-9 && cmp > best.cmp)) best = { l: l, rank: f.rank, cmp: cmp };
    });
    if (best || !YDMatch.within || severalThings(m.item)) return best ? best.l : null;
    // Read the other way: the estimate line whose thing the receipt names
    // (supplymatch.js within). Not for a line naming several things -- one
    // of them on the estimate doesn't make the rest quoted.
    lines.forEach(l => {
      if (otherBoard(l)) return;
      let f = null;
      l.items.forEach(it => {
        const x = YDMatch.within(it.name, String(m.item || ''));
        if (x && (!f || x.rank > f.rank)) f = x;
      });
      if (!f) return;
      const cmp = l.qtys.some(q => compares(q, ms)) ? 1 : 0;
      if (!best || f.rank > best.rank + 1e-9 || (Math.abs(f.rank - best.rank) <= 1e-9 && cmp > best.cmp)) best = { l: l, rank: f.rank, cmp: cmp };
    });
    return best ? best.l : null;
  }
  // "4.5yd walnut brown mulch, 2.5 ton granite boulders": a line typed for
  // several things at once (three parts, or two of two words or more).
  function severalThings(text) {
    const parts = String(text || '').split(/[,;+&]| and /i)
      .map(s => s.replace(/\([^)]*\)/g, ' ').match(/[a-z]{2,}/gi) || []).filter(w => w.length);
    return parts.length >= 3 || (parts.length === 2 && parts.every(w => w.length >= 2));
  }

  // ------------------------------------------------------------- the read

  // job: {materials, orderItems, estimate, qbInvoiceRef, additionalCosts}.
  // -> { compared, rows (one per materials line: spread()'s, and for a
  //   material: line, quoted, over (cents), to 'change'|'over', status
  //   'quoted'|'over'|'change'|'not'), lines (the estimate lines that had
  //   something bought: bought, cap, overV, ms), totals }
  function read(job) {
    const list = job && Array.isArray(job.materials) ? job.materials : [];
    const rows = spread(list);
    const cat = window.YDSupplies && YDSupplies.catalog ? YDSupplies.catalog() : null;
    const lines = quoteLines(job, cat);
    const texts = changeTexts(job);
    // Without the word matcher (an older supplymatch.js still cached) every
    // line would read "not quoted": compare nothing rather than that.
    const out = { compared: lines.length > 0 && !!(window.YDMatch && YDMatch.likeness && YDMatch.saidIn), rows: rows, lines: [],
      totals: { items: 0, quoted: 0, not: 0, over: 0, change: 0, charges: 0, twice: 0, twiceN: 0 } };
    const T = out.totals;
    rows.forEach(r => { if (r.kind === 'charge' || (FEELIKE[r.kind] && !r.onto.length)) T.charges += r.allIn; });
    const mats = rows.filter(r => r.kind === 'item');
    mats.forEach(r => { T.items += r.allIn; });
    if (!out.compared) return out;
    const date = r => String(r.m.date || '');
    const used = new Map();
    // A line he typed that is to the cent a receipt on this job, or a line of
    // one with a word in common (doubles.js, All Jobs → Costs counted twice),
    // is the same purchase again: counted, it reads as twice what was bought.
    const twice = new Map();
    try {
      if (window.YDDoubles && YDDoubles.onJob) YDDoubles.onJob(job, {}).forEach(d => { if (d.kind === 'whole' || d.kind === 'line') twice.set(d.row, d.other); });
    } catch (err) { /* without it every line is counted, as before */ }
    mats.slice().sort((a, b) => date(a) < date(b) ? -1 : date(a) > date(b) ? 1 : a.i - b.i).forEach(r => {
      // A credit or a return is money back, not something bought.
      if (!(r.allIn > 0)) { r.status = ''; r.quoted = 0; r.over = 0; r.to = ''; return; }
      if (twice.has(r.m)) {
        r.status = 'twice'; r.quoted = 0; r.over = 0; r.to = ''; r.twice = twice.get(r.m);
        T.twice += r.allIn; T.twiceN++;
        return;
      }
      const ms = measure(readQty(r.m.qty, r.m.unit));
      const l = lineFor(r.m, lines, cat, ms);
      r.line = l;
      r.quoted = r.allIn; r.over = 0; r.to = '';
      if (!l) {
        r.quoted = 0;
        r.to = saidIn([r.m.item], texts) ? 'change' : 'over';
        r.over = r.allIn;
        r.status = r.to === 'change' ? 'change' : 'not';
        return;
      }
      r.status = 'quoted';
      const cap = ms ? capFor(l, ms) : null;
      if (!cap) { r.noCompare = true; return; }
      const u = used.get(l) || { v: 0, cap: cap, rows: [] };
      if (u.cap.fam !== cap.fam || u.cap.what !== cap.what) { r.noCompare = true; return; }
      used.set(l, u);
      u.v += ms.v; u.rows.push(r); r.ms = ms;
    });
    // Past the scale, everything past the estimate's amount is over, and it
    // is what was bought last: taken from the latest lines back.
    used.forEach((u, l) => {
      const over = u.v > u.cap.v * (1 + SCALE) + 1e-9 ? u.v - u.cap.v : 0;
      let left = over;
      for (let k = u.rows.length - 1; k >= 0 && left > 1e-9; k--) {
        const r = u.rows[k];
        const overV = Math.min(r.ms.v, left);
        left -= overV;
        r.over = Math.round(r.allIn * overV / r.ms.v);
        r.quoted = r.allIn - r.over;
        r.overV = overV;
        r.to = saidIn([r.m.item].concat(l.allNames), texts) ? 'change' : 'over';
        r.status = r.to === 'change' ? 'change' : 'over';
      }
      out.lines.push({ line: l, name: l.names[0] || '', bought: u.v, cap: u.cap.v, ms: u.cap, overV: over, rows: u.rows });
    });
    mats.forEach(r => {
      T.quoted += r.quoted || 0;
      if (r.to === 'change') T.change += r.over; else if (r.to === 'over') { if (r.line) T.over += r.over; else T.not += r.over; }
    });
    return out;
  }

  // ------------------------------------------------------------- showing it

  const moneyC = c => (typeof fmtMoney === 'function' ? fmtMoney(c / 100) : '$' + (c / 100).toFixed(2));
  const e = s => (typeof esc === 'function' ? esc(String(s == null ? '' : s)) : String(s == null ? '' : s));
  const shortName = s => { const t = String(s || '').replace(/\s*\((special order|no returns)[^)]*\)/ig, '').trim(); return t.length > 60 ? t.slice(0, 57) + '…' : t; };

  // The tag beside a line of the table.
  function tagHtml(res, i) {
    if (!res || !res.compared) return '';
    const r = res.rows[i];
    if (!r || r.kind !== 'item' || !r.status || r.status === 'quoted') return '';
    if (r.status === 'not') return '<span class="change-tag" title="Not on the estimate, the order list or the change order">not quoted</span>';
    if (r.status === 'twice') {
      const o = r.twice || {};
      const said = 'Typed in by hand, and the same as ' + (o.name ? 'the ' + o.name + ' receipt' : 'a receipt') + (o.date ? ' of ' + String(o.date).slice(0, 10) : '') +
        ' on this job, so it isn’t counted again here. All Jobs → Costs counted twice takes one off.';
      return '<span class="change-tag twice" title="' + e(said) + '">on a receipt too</span>';
    }
    // Part of it quoted: how much of it wasn't, with its tax and fees.
    const part = r.quoted > 0 ? moneyC(r.over) + ' ' : '';
    if (r.status === 'change') return '<span class="change-tag co" title="Named on the change order">' + (part ? part + 'on the change order' : 'change order') + '</span>';
    return '<span class="change-tag more" title="More of it was bought than the estimate has">' + part + 'more than quoted</span>';
  }
  // Under a bought line's name: the estimate line it was matched to, when it
  // is written another way, so a wrong match can be seen ("estimate:
  // Leveling / Bedding Sand"); and when the two are in units that can't be
  // compared (pavers by the layer, quoted by the square foot), that the
  // amounts weren't.
  const keyOf = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  function matchHtml(res, i) {
    const r = res && res.compared ? res.rows[i] : null;
    if (!r || r.kind !== 'item' || !r.line || !(r.allIn > 0)) return '';
    const name = r.line.names[0] || r.line.allNames[0] || '';
    const same = r.line.allNames.some(n => keyOf(n) === keyOf(r.m.item));
    const brief = shortName(name).replace(/\s*\(.*$/, '');
    const bits = [same || !name ? '' : 'estimate: ' + (brief.length > 40 ? brief.slice(0, 38) + '…' : brief || shortName(name)),
      r.noCompare ? 'other units, amounts not compared' : ''].filter(Boolean);
    return bits.length ? '<div class="mat-onto muted">' + e(bits.join(' · ')) + '</div>' : '';
  }
  // Under a line's price: what it came to with its tax and fees; on a tax,
  // fee or surcharge line, what it went on.
  function noteHtml(res, i) {
    const r = res && res.rows[i];
    if (!r) return '';
    if (FEELIKE[r.kind]) {
      if (!r.onto.length) return '';
      const names = r.onto.map(o => shortName(res.rows[o.i].m.item));
      const all = names.join(', ');
      if (r.kind === 'tax') return '<div class="mat-onto muted">on the ' + names.length + (names.length === 1 ? ' line' : ' lines') + ' of this receipt</div>';
      const shown = names.length > 2 ? names.slice(0, 2).join(', ') + ' + ' + (names.length - 2) + ' more' : all;
      return '<div class="mat-onto muted" title="' + e(all) + '">→ on ' + e(shown) + '</div>';
    }
    if (r.allIn !== r.cents && (r.sur || r.fee || r.tax)) {
      // Its share of each, in words a phone shows (no hover there).
      const parts = [r.sur ? moneyC(r.sur) + ' fuel surcharge' : '', r.fee ? moneyC(r.fee) + ' card fee' : '', r.tax ? moneyC(r.tax) + ' tax' : ''].filter(Boolean);
      return '<div class="mat-allin muted"><b>all-in ' + e(moneyC(r.allIn)) + '</b> <span class="mat-parts">incl. ' + e(parts.join(', ')) + '</span></div>';
    }
    return '';
  }

  // The box over the table: what was bought that wasn't quoted, what went on
  // the change order, and the delivery charges.
  function boxHtml(res) {
    if (!res || !res.compared || !res.rows.some(r => r.kind === 'item')) return '';
    const T = res.totals, mats = res.rows.filter(r => r.kind === 'item');
    const notQ = T.not + T.over;
    let h = '<div class="mat-unq' + (notQ ? '' : ' ok') + '">';
    h += '<div class="mat-unq-head">' + (notQ
      ? '<b>Bought but not quoted: ' + moneyC(notQ) + '</b> <span class="muted">with their tax and fees</span>'
      : '<b>✓ Everything bought is on the estimate' + (T.change ? ' or the change order' : '') + '</b>') + '</div>';
    const items = [];
    // On no line: one entry per thing (bought twice, added up).
    const byName = {};
    mats.filter(r => r.status === 'not').forEach(r => {
      const k = String(r.m.item || '').toLowerCase().trim();
      const b = byName[k] = byName[k] || { name: r.m.item, cents: 0, n: 0, where: r.m.location || '' };
      b.cents += r.over; b.n++;
    });
    Object.keys(byName).forEach(k => {
      const b = byName[k];
      items.push({ cents: b.cents, html: '<b>' + e(shortName(b.name)) + '</b> — ' + moneyC(b.cents) +
        ' <span class="muted">· not on the estimate' + (b.n > 1 ? ' · bought ' + b.n + ' times' : b.where ? ' · ' + e(String(b.where).split(' #')[0]) : '') + '</span>' });
    });
    // More than the estimate has: one entry per estimate line, named as the
    // receipts name what went over it.
    const boughtNames = rows => {
      const out = [];
      rows.forEach(r => { const n = shortName(r.m.item); if (out.indexOf(n) === -1) out.push(n); });
      return out.join(', ');
    };
    res.lines.forEach(L => {
      const went = L.rows.filter(r => r.to === 'over' && r.over);
      const over = went.reduce((s, r) => s + r.over, 0);
      if (!over) return;
      items.push({ cents: over, html: '<b>' + e(boughtNames(went)) + '</b> — extra ' + moneyC(over) +
        ' <span class="muted">· estimate ' + e(amountWords(L.cap, L.ms)) + ', bought ' + e(amountWords(L.bought, L.ms)) +
        (keyOf(L.name) && !went.some(r => keyOf(r.m.item) === keyOf(L.name)) ? ' (on the estimate as ' + e(shortName(L.name)) + ')' : '') + '</span>' });
    });
    if (items.length) h += '<ul class="mat-unq-list">' + items.sort((a, b) => b.cents - a.cents).map(x => '<li>' + x.html + '</li>').join('') + '</ul>';
    if (T.change) {
      const went = mats.filter(r => r.to === 'change' && r.over);
      h += '<div class="mat-unq-co">On the change order: ' + moneyC(T.change) + ' <span class="muted">— ' + e(boughtNames(went)) +
        (went.some(r => r.quoted > 0) ? ' (what went past the estimate)' : '') + '</span></div>';
    }
    if (T.twiceN) h += '<div class="mat-unq-co">' + T.twiceN + (T.twiceN === 1 ? ' line typed in by hand is' : ' lines typed in by hand are') +
      ' the same as a receipt’s on this job (' + moneyC(T.twice) + ') and not counted again here. <span class="muted">All Jobs → 🔁 Costs counted twice takes ' +
      (T.twiceN === 1 ? 'it' : 'them') + ' off.</span></div>';
    h += '<div class="mat-unq-foot muted">' + (T.charges ? 'Delivery, handling and deposits: ' + moneyC(T.charges) + ', not counted as materials. ' : '') +
      'Card fees, fuel surcharges and sales tax are added to the lines they were charged on. ' +
      'Up to ' + Math.round(SCALE * 100) + '% over the estimate’s amount counts as the yard’s scale.</div>';
    return h + '</div>';
  }
  // The total not quoted, for the Total Materials tile.
  const notQuotedCents = res => res && res.compared ? res.totals.not + res.totals.over : 0;

  window.YDQuoted = { read: read, spread: spread, kindOf: kindOf, tagHtml: tagHtml, matchHtml: matchHtml, noteHtml: noteHtml, boxHtml: boxHtml,
                      notQuotedCents: notQuotedCents, readQty: readQty, measure: measure, spreadCents: spreadCents };
})();

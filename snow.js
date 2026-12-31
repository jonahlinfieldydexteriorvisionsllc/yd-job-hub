// Snow — accounts, and the groundwork the storm workflow sits on.
//
// Two collections, deliberately separate (see firestore.rules):
//
//   snowAccounts/{id}            name, address, lat/lng, trigger inches,
//                                service window, area notes  -> crew CAN read
//   snowAccounts/{id}/private/*  tier rates, labour rate, salt, phone, email
//                                                            -> owner only
//
// Firestore grants access per document and never per field, so the only way to
// let crew see the route without seeing the money is to keep them apart. The
// app mirrors that split rather than merging them and hoping the UI hides the
// right things.

(function () {
  'use strict';

  const PRICING_DOC = 'rates';          // snowAccounts/{id}/private/rates

  let accounts = {};                    // id -> public record
  let pricing = {};                     // id -> private record (owner only)
  let unsubAccounts = null;
  let loaded = false;

  // ---------------------------------------------------------------- money

  function cents(c) {
    if (typeof c !== 'number' || !isFinite(c)) return '—';
    return '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  // A blank tier inherits the next lower one, per the build spec: an account
  // priced only at 1-3 and 4-6 bills the 4-6 rate for anything deeper.
  //
  // An 'inherit' tier never carries a price of its own, even if the stored
  // record still has one. Saves are merged into the stored record, so clearing
  // the 1-3" price used to leave the old figure sitting beside 'inherit' --
  // and with nothing below 1-3 to inherit from, that stale figure was what got
  // billed while the form showed the field blank.
  function resolveTier(tiers, label) {
    const all = tiers || {};
    const seen = new Set();
    let node = all[label];
    while (node && node.mode === 'inherit' && node.from && !seen.has(label)) {
      seen.add(label);
      label = node.from;
      node = all[label];
    }
    if (!node || node.mode === 'inherit') return { mode: 'unset' };
    return node;
  }

  // The price typed against one tier, or null when it inherits -- what the
  // form shows, so it matches what resolveTier will bill.
  function ownCents(node) {
    return node && node.mode !== 'inherit' && node.cents != null ? node.cents : null;
  }

  // An extra on the account's prices that is salt charged each time it goes
  // down, and the first of them.
  // A price set for a salt-only visit itself ("Salt-only visit under 2\""
  // on a facilities contract): what a salt-only visit bills, never charged
  // on top of a plowed one.
  const isSaltOnlyExtra = x => !!x && /salt[\s-]*only/i.test(String(x.name || ''));
  const isSaltApp = x => !!x && x.per === 'application' && /salt/i.test(String(x.name || '')) && !isSaltOnlyExtra(x);
  const saltAppExtra = p => (((p && p.extras) || []).find(isSaltApp)) || null;
  // Whether the crew salt here: 'none', 'regular', 'paw', or '' when nobody
  // has said (an account from before this was asked).
  const saltKindOf = a => (a && ['none', 'regular', 'paw'].indexOf(a.saltKind) !== -1 ? a.saltKind : '');
  // Salt only when it is needed (icy or slick), not every visit: a customer
  // who asked for it so (Jonah, 30 Nov 2026: "include salt price but only
  // for as needed"). Only for a property that gets salt; his rule for the
  // rest stays salt every visit.
  const saltAsNeeded = a => !!(a && a.saltAsNeeded === true && ['regular', 'paw'].indexOf(saltKindOf(a)) !== -1);
  // A hold (vacationHolds [{from, to}], local YYYY-MM-DD dates) skips the
  // stop on those days only (storm.js onHold). The tag says which: "on hold"
  // while one covers today, "off the route from Dec 8" before the next one
  // starts (the stop is still plowed until then), nothing once they are all
  // past. It used to say "on hold" for any hold, past or still to come.
  function holdTag(a, now) {
    const holds = Array.isArray(a && a.vacationHolds) ? a.vacationHolds.filter(h => h && h.from && h.to) : [];
    if (!holds.length) return '';
    const n = now || new Date();
    const pad = x => String(x).padStart(2, '0');
    const today = n.getFullYear() + '-' + pad(n.getMonth() + 1) + '-' + pad(n.getDate());
    const words = d => { const p = String(d).split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
    const on = holds.find(h => h.from <= today && today <= h.to);
    if (on) return '<span class="snow-tag hold" title="Skipped on storms through ' + esc(words(on.to)) + '">on hold</span>';
    const next = holds.filter(h => h.from > today).sort((x, y) => (x.from < y.from ? -1 : 1))[0];
    return next ? '<span class="snow-tag hold" title="Still plowed until then">off the route from ' + esc(words(next.from)) + '</span>' : '';
  }
  // The salt badge every screen shows for an account (the Snow tab, the
  // route, a storm's stops), so the crew never salt where it isn't wanted
  // or put rock salt where only paw salt may go (Jonah, 10 Nov 2026).
  // unset: what an account nobody has said for shows -- the old small
  // "salt" when salt is on its price, and "Salt not set" for whoever can
  // change it, so it gets said.
  function saltTag(a, unset) {
    const k = saltKindOf(a);
    if (k === 'none') return '<span class="snow-tag nosalt">🚫 No salt</span>';
    const needed = saltAsNeeded(a);
    if (k === 'paw') return '<span class="snow-tag paw"' + (needed ? ' title="Paw-friendly salt only, and only if it’s icy after plowing"' : '') +
      '>🐾 Paw salt only' + (needed ? ', as needed' : '') + '</span>';
    if (k === 'regular') return needed
      ? '<span class="snow-tag salt" title="Salt only if it’s icy after plowing, not every visit">🧂 Salt as needed</span>'
      : '<span class="snow-tag salt">🧂 Salt</span>';
    if (a && a.saltApplies) return '<span class="snow-tag salt">salt</span>';
    return unset ? '<span class="snow-tag saltq" title="Edit the account and say whether it gets salt">Salt not set</span>' : '';
  }

  // Salt charged each time it goes down (an extra "per application" on the
  // account's prices: $35 a time on one driveway, $81 on a lot), in cents, or null. Paw-
  // friendly salt's price for an account that gets paw salt, when both are
  // priced.
  function saltPerApplication(id) {
    const p = pricing[id], a = accounts[id] || {};
    const list = ((p && p.extras) || []).filter(x => isSaltApp(x) && typeof x.cents === 'number' && x.cents > 0);
    if (!list.length) return null;
    const paw = x => /paw/i.test(String(x.name || ''));
    const hit = list.find(x => paw(x) === !!a.pawSalt) || list[0];
    return hit.cents;
  }

  // What a salt-only visit bills: the salt and nothing else -- no plowing,
  // no labor (Jonah, 1 Dec 2026: "salt only visits are billed for just the
  // price of salt"). A price set for a salt-only visit itself first, then
  // the salt charged each time it goes down, then the part of the visit
  // price that is salt. In cents, or null when the account has no salt price.
  function saltOnlyPrice(id) {
    const p = pricing[id], a = accounts[id] || {};
    if (!p) return null;
    const own = (p.extras || []).filter(x => isSaltOnlyExtra(x) && typeof x.cents === 'number' && x.cents > 0);
    if (own.length) {
      const paw = x => /paw/i.test(String(x.name || ''));
      return (own.find(x => paw(x) === !!a.pawSalt) || own[0]).cents;
    }
    const app = saltPerApplication(id);
    if (app) return app;
    const pr = p.pricing;
    const part = pr && pr.salt && pr.salt.included ? (pr.salt.portionCents || 0) : 0;
    return part > 0 ? part : null;
  }
  // On the salt-only route: salted on a salt-only run, when it snows under
  // 1" (his email to the snow customers, 1 Dec 2026). Only a property that
  // gets salt.
  const onSaltRoute = a => !!(a && a.saltRoute === true && ['regular', 'paw'].indexOf(saltKindOf(a)) !== -1);

  // What one visit bills. The single place this is worked out -- storm billing,
  // the route screen and the reports all call this, so they cannot disagree.
  // salted: salt went down on this visit (its pounds above 0). An account
  // charged so much each time it is salted is charged then, and only then
  // (Jonah, 10 Nov 2026: "we need that on there" -- it was recorded on the
  // account since 15 Oct and never billed).
  // opts.saltOnly: a salt-only visit (storm.js "Salt only — no plowing"):
  // its salt price alone (saltOnlyPrice), nothing when no salt went down,
  // null when the account has no salt price.
  function priceVisit(id, inches, minutesOnSite, crewSize, salted, opts) {
    const p = pricing[id];
    if (opts && opts.saltOnly) {
      const c = salted === false ? 0 : saltOnlyPrice(id);
      if (c == null) return null;
      return { plowCents: 0, saltCents: c, saltAppCents: c, laborCents: 0, manHours: 0, totalCents: c, saltOnly: true };
    }
    if (!p || !p.pricing) return null;
    const pr = p.pricing;

    let base = 0;
    if (pr.mode === 'tieredPlusPerInch' && pr.perInch && inches > pr.perInch.aboveInches) {
      // So much an inch on top of the price for the depth it starts over:
      // the 1–3" price for "each inch beyond 3", the 3–6" price for "each
      // additional inch over 6" (Jonah's snow bids, 16 Oct 2026) -- an 8"
      // clear there is the 3–6" price and two inches, never less than 6".
      const above = pr.perInch.aboveInches;
      const from = resolveTier(pr.tiers, above <= 3 ? '1-3' : above <= 6 ? '4-6' : above <= 9 ? '6+' : '9+');
      // Rounded to whole cents: depths come in half inches, and $12.25 an inch
      // over half an inch is 612.5 cents -- a total no invoice line can show,
      // so the printed lines stopped adding up to the stored total.
      base = (from.cents || 0) +
             Math.round((pr.perInch.cents || 0) * (inches - pr.perInch.aboveInches));
    } else {
      const label = inches <= 3 ? '1-3' : inches <= 6 ? '4-6' : inches <= 9 ? '6+' : '9+';
      base = resolveTier(pr.tiers, label).cents || 0;
    }

    // Salt is carved OUT of the base, not added to it: for these accounts the
    // agreed rate already includes it. Showing it separately is what lets salt
    // revenue be seen at all.
    const salt = pr.salt && pr.salt.included ? (pr.salt.portionCents || 0) : 0;

    // Labour is per man-hour, so crew size multiplies it. Accounts with no
    // labour rate bill the flat tier however long the night takes.
    //
    // The hours are rounded to two decimals BEFORE being multiplied, because
    // that rounded figure is what gets printed on the customer's invoice. Work
    // it out the other way and the line does not add up on its face: 95 minutes
    // with two crew shows as 3.17 hours at $25, which a customer reads as
    // $79.25, while the exact arithmetic gives $79.17. The eight pence does not
    // matter; an invoice whose own multiplication is wrong does.
    //
    // The multiplying is done in whole hundredths of an hour. 0.57 x 2550 in
    // floating point is 1453.4999..., which rounded to $14.53 where the
    // invoice's own 0.57 hours at $25.50 reads $14.54; 57 x 2550 / 100 is
    // exactly 1453.5 and rounds the way the printed line does.
    const hundredths = p.laborRateCents
      ? Math.round((minutesOnSite || 0) / 60 * (crewSize || 1) * 100)
      : 0;
    const manHours = hundredths / 100;
    const labor = p.laborRateCents ? Math.round(hundredths * p.laborRateCents / 100) : 0;

    // On top of the visit's price, never carved out of it: it is charged
    // only on visits that were salted.
    const perApp = salted ? (saltPerApplication(id) || 0) : 0;
    // Salt carved out of the visit's price comes off a visit marked as not
    // salted ("Didn't salt this time"), the same as salt charged each time.
    // Not known (an older caller passing nothing): billed as before.
    const unsalted = salted === false ? salt : 0;

    return { plowCents: base - salt, saltCents: salt - unsalted + perApp, saltAppCents: perApp, laborCents: labor,
             manHours: manHours, totalCents: base - unsalted + labor + perApp };
  }

  // ---------------------------------------------------------------- render

  function priceSummary(id) {
    const p = pricing[id];
    if (!p || !p.pricing) return '';
    const pr = p.pricing;
    const first = resolveTier(pr.tiers, '1-3');
    let s = cents(first.cents);
    // An imported record can say per-inch with no per-inch amount; one such
    // record used to stop the whole account list drawing.
    if (pr.mode === 'tieredPlusPerInch' && pr.perInch) {
      // Over 6": the 3–6" price is part of it too.
      const second = resolveTier(pr.tiers, '4-6');
      if (pr.perInch.aboveInches > 3 && second.cents && second.cents !== first.cents) s += ' / ' + cents(second.cents);
      s += ' + ' + cents(pr.perInch.cents) + '/in over ' + pr.perInch.aboveInches + '"';
    } else {
      const second = resolveTier(pr.tiers, '4-6');
      if (second.cents && second.cents !== first.cents) s += ' / ' + cents(second.cents);
    }
    s += p.laborRateCents ? ' + ' + cents(p.laborRateCents) + '/man-hr' : ' · no hourly';
    // Salt as its own price (Jonah, 10 Nov 2026: "i do want the salt price
    // visible as a separate price for the client in job hub").
    const app = saltAppExtra(p);
    if (app) s += ' · ' + (/paw/i.test(String(app.name || '')) ? 'paw salt ' : 'salt ') + cents(app.cents) + ' each time';
    else if (pr.salt && pr.salt.included && pr.salt.portionCents) s += ' · ' + cents(pr.salt.portionCents) + ' of it salt';
    return s;
  }

  // What one clear brings in across every active account, for a 1-3" storm
  // and a 4-6" one (Jonah, 7 Oct 2026: "total income per clear for 1-3 &
  // total income for a 4-6"). Worked out by priceVisit, as storm billing is,
  // so the two cannot disagree. An account counts only if a storm that deep
  // takes it (its trigger depth). Per-inch accounts bill 4" and 6" differently,
  // so 4-6 can be a range; hourly labour is on top of these and only noted.
  function clearTotals() {
    const ids = Object.keys(accounts).filter(id => accounts[id].active !== false);
    const at = inches => {
      let sum = 0, n = 0;
      ids.forEach(id => {
        if ((accounts[id].minTriggerInches || 1) > inches) return;
        const p = priceVisit(id, inches, 0, 1);
        if (p && p.totalCents > 0) { sum += p.totalCents; n++; }
      });
      return { sum: sum, n: n };
    };
    return {
      low: at(3), four: at(4), six: at(6),
      hourly: ids.filter(id => pricing[id] && pricing[id].laborRateCents).length,
      unpriced: ids.filter(id => !(pricing[id] && pricing[id].pricing)).length,
    };
  }
  function totalsHtml() {
    const t = clearTotals();
    if (!t.low.n && !t.six.n) return '';
    const card = (label, value, sub) => '<div class="summary-card accent-top"><div class="summary-label">' + label + '</div>' +
      '<div class="summary-value">' + value + '</div><div class="snow-tot-sub">' + sub + '</div></div>';
    const deep = t.four.sum === t.six.sum ? cents(t.six.sum) : cents(Math.min(t.four.sum, t.six.sum)) + '–' + cents(Math.max(t.four.sum, t.six.sum));
    const notes = [];
    if (t.hourly) notes.push('+ hourly labour on ' + t.hourly + ' account' + (t.hourly === 1 ? '' : 's') + ' (billed by time on site)');
    if (t.unpriced) notes.push(t.unpriced + ' active account' + (t.unpriced === 1 ? ' has' : 's have') + ' no price yet');
    return '<div class="dash-totals snow-totals">' +
        card('Every 1–3" clear', cents(t.low.sum), t.low.n + ' account' + (t.low.n === 1 ? '' : 's')) +
        card('Every 4–6" clear', deep, t.six.n + ' account' + (t.six.n === 1 ? '' : 's') + (t.four.sum !== t.six.sum ? ' · 4" to 6"' : '')) +
      '</div>' +
      (notes.length ? '<div class="hint snow-tot-note">' + esc(notes.join(' · ')) + '</div>' : '');
  }

  function safeId(s) { return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, ''); }

  // Customer prices and contact details: Snow, or Billing -- a storm cannot
  // be billed without the prices. The rules allow exactly the same.
  // Each account's prices: their own switch (Your Crew → access → Snow
  // prices), never just Snow access -- an admin who runs the route and the
  // storms sees the route, not what each place pays (Jonah, 10 Nov 2026:
  // "make sure the crew cant see the price for each location just the
  // route"). Billing sees them too: a storm can't be billed without them.
  // firestore.rules says the same for snowAccounts/{id}/private.
  const seesSnowPrices = () => ydCan('snowPrices', 'see') || ydCan('billing', 'see');

  // An address typed whole into the one box already carries its town after
  // a comma ("12 Main St, Anytown, WI"); adding the town again showed it twice.
  function townSaid(a) {
    const town = String(a.town || '').trim().toLowerCase();
    const rest = String(a.address || '').split(',').slice(1).join(',').toLowerCase();
    return !!town && rest.indexOf(town) !== -1;
  }
  // The address in one line, the town added only where it is not there yet.
  function addressShown(a) {
    const addr = String(a.address || '').trim();
    return a.street || !a.town || townSaid(a) ? addr : addr + (addr ? ', ' : '') + a.town;
  }

  function mapsLink(a) {
    const q = encodeURIComponent(
      (a.lat && a.lng) ? (a.lat + ',' + a.lng) : (a.street || townSaid(a)) ? a.address : (a.address + ', ' + (a.town || '') + ' WI'));
    return 'https://maps.google.com/?q=' + q;
  }

  function render() {
    const wrap = document.getElementById('snowAccountsWrap');
    if (!wrap) return;
    const ids = Object.keys(accounts).sort((x, y) =>
      (accounts[x].name || '').localeCompare(accounts[y].name || ''));

    const badge = document.getElementById('snowCountBadge');
    if (badge) badge.textContent = ids.length ? ids.length + ' accounts' : '';

    if (!ids.length) {
      wrap.innerHTML = loaded
        ? '<p class="empty-msg">No snow accounts yet.</p>'
        : '<p class="empty-msg">Loading…</p>';
      return;
    }

    // Prices are for whoever has the Snow prices switch (or bills it).
    // Editing is Snow: change AND the prices: the form saves the price boxes,
    // so without them it could only refuse (editSnowAccount).
    const seesPrices = seesSnowPrices();
    const edits = ydCan('snow', 'change') && seesPrices;
    // Each account's place on the route the next storm takes -- the route
    // bar's numbers. None for one off the route (switched off, on hold).
    const place = {};
    if (window.YDStorm && YDStorm.buildRoute) {
      try {
        YDStorm.buildRoute(accounts, 99, YDStorm.startPoint(), YDStorm.routeOrder())
          .forEach((r, i) => { place[r.accountId] = i + 1; });
      } catch (e) { /* the list still draws without the numbers */ }
    }
    // In that order, so the numbers run 1, 2, 3 (by name they read as a
    // mix-up); any off the route after them, by name.
    const stop = id => place[id] || Infinity;
    ids.sort((x, y) => (stop(x) - stop(y)) || 0);

    wrap.innerHTML = (seesPrices ? totalsHtml() : '') + (window.YDSnowMap ? YDSnowMap.draftAllLine() : '') + ids.map(id => {
      const a = accounts[id];
      // The id lets search (search.js) land on exactly this card.
      return '<div class="snow-card' + (a.active === false ? ' inactive' : '') + '" id="sa-' + String(id).replace(/[^A-Za-z0-9_-]/g, '') + '">' +
        '<div class="snow-card-head">' +
          (place[id] ? '<span class="snow-route-n" title="Stop ' + place[id] + ' on the route">' + place[id] + '</span>' : '') +
          '<span class="snow-name">' + esc(a.name) + '</span>' +
          (a.type === 'commercial' ? '<span class="snow-tag commercial">commercial</span>' : '') +
          saltTag(a, edits) +
          (a.minTriggerInches > 1 ? '<span class="snow-tag trigger">' + a.minTriggerInches + '"+ only</span>' : '') +
          // Gone back to during a storm (storm.js Go back box).
          (a.reclear === true ? '<span class="snow-tag keepopen" title="Kept open during a storm: the crew goes back each time it reaches its trigger">↩ keep open</span>' : '') +
          (onSaltRoute(a) ? '<span class="snow-tag saltroute" title="Salted on a salt-only run, when it snows under 1 inch">salt-only route</span>' : '') +
          (a.lat == null ? '<span class="snow-tag nolocation" title="Not found on the map yet, so it goes at the end of the route">no location</span>' : '') +
          holdTag(a) +
          // No map knows the address: place it by hand (pinplace.js).
          (ydCan('snow', 'change') && a.lat == null && window.YDPin ? '<button class="btn btn-sm snow-edit" onclick="snowPin(\'' + safeId(id) + '\')">📍 Place the pin</button>' : '') +
          // There was no way to change an account once it was added.
          (edits ? '<button class="btn btn-sm snow-edit" onclick="editSnowAccount(\'' + safeId(id) + '\')">Edit</button>' : '') +
        '</div>' +
        '<a class="snow-addr" href="' + mapsLink(a) + '" target="_blank" rel="noopener">' +
          // An address typed in its parts already ends with its town.
          esc(addressShown(a)) +
          '<span class="snow-go">open in maps</span>' +
        '</a>' +
        contactHtml(id) +
        (a.areaNotes ? '<div class="snow-notes">' + esc(a.areaNotes) + '</div>' : '') +
        // The property's bird's-eye map (snowmap.js): draw, open, or check Claude's draft.
        (window.YDSnowMap ? YDSnowMap.cardLine(id, a) : '') +
        (seesPrices ? '<div class="snow-price">' + esc(priceSummary(id)) + '</div>' : '') +
        // Its winters on his old spreadsheet, to look back at (snowpast.js).
        (seesPrices && window.YDSnowPast ? YDSnowPast.cardLine(id) : '') +
        (a.driveSqFt ? '<div class="snow-sq">' + a.driveSqFt + ' sq ft drive' +
          (a.walkSqFt ? ' · ' + a.walkSqFt + ' sq ft walks' : '') + '</div>' : '') +
      '</div>';
    }).join('');
    // The route bar above follows the accounts (snowroute.js).
    if (window.YDSnowRoute) YDSnowRoute.refresh();
  }

  // ---------------------------------------------------------------- loading

  async function start() {
    if (unsubAccounts) return;
    const db = window.YDDb;
    if (!db || !db.watch) return;

    unsubAccounts = db.watch('snowAccounts', (changes, meta) => {
      changes.forEach(c => {
        if (c.type === 'removed') delete accounts[c.id];
        else accounts[c.id] = c.data;
      });
      loaded = true;
      render();
      // Search (search.js) reads the accounts again when they change.
      document.dispatchEvent(new CustomEvent('yd-snow-accounts'));
      loadPricing();          // only the owner will get anything back
      // Only once the server's copy is in: a stale cached one might list as
      // unlocated an account another device has already found.
      if (meta && meta.fromCache === false) setTimeout(locateMissing, 1500);
    }, () => { loaded = true; render(); });
  }

  // Pricing lives in a subcollection per account, so it is fetched per account
  // rather than watched. Crew are refused by the rules and simply see no
  // prices -- which is the intended outcome, not an error.
  //
  // All at once rather than one after another (each read waits on the
  // network, and a few dozen in a row held the prices back for seconds), and
  // one run at a time: the accounts watch calls this on every change, and two
  // runs side by side fetched every price twice. Accounts that arrive while a
  // run is going are picked up by one more run when it finishes.
  let pricingRun = null;      // the fetch under way, if any
  let pricingAgain = false;   // asked for again while it was running
  const readEmpty = {};       // account -> read, and it has no private half
  function loadPricing() {
    if (!seesSnowPrices() || !window.YDDb) return;
    if (pricingRun) { pricingAgain = true; return; }
    const ids = Object.keys(accounts).filter(id => !pricing[id]);
    if (!ids.length) return;
    // Prices that come back after a sign-out belong to the person before.
    const key = authKey;
    pricingRun = Promise.all(ids.map(id =>
      Promise.resolve(window.YDDb.get('snowAccounts/' + id + '/private', PRICING_DOC))
        .then(d => { if (authKey !== key) return; if (d) pricing[id] = d; else readEmpty[id] = true; },
              () => { /* not permitted, or offline -- leave prices blank */ })))
      .then(() => {
        pricingRun = null;
        const again = pricingAgain;
        pricingAgain = false;
        if (authKey === key) { render(); document.dispatchEvent(new CustomEvent('yd-snow-pricing')); }
        if (again) loadPricing();
      });
  }

  // ---------------------------------------------------------------- exports

  // Fetch these accounts' pricing again, fresh. Closing a storm calls this so
  // the bill is worked out from the prices as they stand now -- not from
  // whatever happened to be loaded when the app opened, which might be
  // nothing yet, or a price since changed on another device. A read (unlike a
  // write) settles from the local cache when there is no signal.
  async function refreshPricing(ids) {
    if (!seesSnowPrices() || !window.YDDb) return;
    await Promise.all(ids.map(async id => {
      try {
        const d = await window.YDDb.get('snowAccounts/' + id + '/private', PRICING_DOC);
        if (d) pricing[id] = d;
      } catch (e) { /* offline with nothing cached -- reported by the caller */ }
    }));
  }

  // ---------------------------------------------------- reaching the customer
  //
  // Jonah (31 Dec 2026): "make client contact info available for [the crew
  // lead] on job hub for all clients." The Customers tab had it; a snow
  // property's card and its stop during a storm did not, which is where it
  // is wanted. From the account's private half, else the customer record it
  // is tied to. Whoever may read neither gets nothing (firestore.rules).
  function contactOf(id) {
    const p = pricing[id] || {}, a = accounts[id] || {};
    const c = (a.customerId && window.YDCustomers && ydCan('contacts', 'see') && YDCustomers.all()[a.customerId]) || {};
    const s = v => String(v == null ? '' : v).trim();
    const phones = [p.phone, p.phone2, c.mobile, c.phone].map(s).filter(Boolean);
    const seen = {};
    return {
      phones: phones.filter(x => { const k = x.replace(/\D/g, '').slice(-10); return k.length >= 7 && !seen[k] && (seen[k] = true); }).slice(0, 2),
      email: s(p.email) || s(c.email),
    };
  }
  function contactHtml(id) {
    const c = contactOf(id);
    if (!c.phones.length && !c.email) return '';
    return '<div class="snow-contact">' +
      c.phones.map(p => '<a class="btn btn-sm" href="tel:' + esc(p.replace(/[^0-9+]/g, '')) + '">📞 ' + esc(p) + '</a>').join('') +
      (c.phones[0] ? '<a class="btn btn-sm" href="sms:' + esc(c.phones[0].replace(/[^0-9+]/g, '')) + '">💬 Text</a>' : '') +
      (c.email ? '<a class="btn btn-sm" href="mailto:' + esc(c.email.split(/[,;\s]+/)[0]) + '">✉️ ' + esc(c.email) + '</a>' : '') +
    '</div>';
  }

  // One email to every snow customer (Jonah, 31 Dec 2026: "one click on the
  // snow tab and it opens a draft in gmail with every snow client on bcc").
  // Every active account's email, once each, on BCC so nobody sees anybody
  // else's. One whose service has ended -- on hold to the end of the season
  // -- is left out, and said. A computer opens Gmail itself on the account
  // signed in here; a phone hands it to its mail app. Nothing is sent.
  const mails = () => seesSnowPrices();
  function mailList() {
    const out = { to: [], none: [], ended: [], waiting: 0 };
    const now = new Date(), two = n => String(n).padStart(2, '0');
    const t = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate());
    // The end of this winter: 1 April, next year's once this one's has gone.
    const spring = (t.slice(5) < '04-01' ? now.getFullYear() : now.getFullYear() + 1) + '-04-01';
    Object.keys(accounts).forEach(id => {
      const a = accounts[id];
      if (!a || a.active === false) return;
      if ((Array.isArray(a.vacationHolds) ? a.vacationHolds : []).some(h => h && h.from <= t && h.to >= spring)) { out.ended.push(a.name || id); return; }
      if (!pricing[id] && !readEmpty[id] && !contactOf(id).email) { out.waiting++; return; }
      const list = contactOf(id).email.toLowerCase().split(/[,;\s]+/).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      if (!list.length) out.none.push(a.name || id);
      list.forEach(e => { if (out.to.indexOf(e) === -1) out.to.push(e); });
    });
    return out;
  }
  window.snowEmailAll = function () {
    if (!mails()) return;
    const m = mailList();
    // Never a list with somebody quietly missing.
    if (m.waiting) { loadPricing(); showToast('Still reading ' + m.waiting + ' customer' + (m.waiting === 1 ? '’s' : 's’') + ' email — try again in a moment'); return; }
    if (!m.to.length) { showToast('No snow customer has an email yet'); return; }
    const me = (window.YDAuth && YDAuth.user && YDAuth.user.email) || '';
    const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (phone) location.href = 'mailto:?bcc=' + m.to.map(encodeURIComponent).join(',');
    else {
      const w = window.open('https://mail.google.com/mail/?' + (me ? 'authuser=' + encodeURIComponent(me) + '&' : '') +
        'view=cm&fs=1&tf=1&bcc=' + encodeURIComponent(m.to.join(',')), '_blank');
      if (!w) { showToast('The browser stopped the new tab — allow pop-ups for Job Hub, then try again', 7000); return; }
      try { w.opener = null; } catch (e) { /* Gmail's tab, not ours */ }
    }
    showToast('Email opened with ' + m.to.length + ' on BCC' +
      (m.none.length ? ' · no email for ' + m.none.join(', ') : '') +
      (m.ended.length ? ' · left out, service ended: ' + m.ended.join(', ') : ''), 9000);
  };

  window.YDSnow = {
    contactHtml: contactHtml, mails: mails, mailList: mailList,
    accounts: () => accounts,
    pricing: () => pricing,
    refreshPricing,
    priceVisit,
    saltPerApplication,
    saltOnlyPrice,
    onSaltRoute,
    saltKindOf,
    saltAsNeeded,
    saltTag,
    resolveTier,
    render,
    addressShown,
  };
  // The route numbers on the cards follow an order set by hand, and the
  // route start once it has been read (storm.js says both).
  document.addEventListener('yd-route-order', () => { if (loaded) render(); });

  // ---------------------------------------------------------------- adding

  // The address is the only thing typed that the app can turn into more: the
  // town, the map position, which weather area it falls in, and its place in
  // the driving order all come from geocoding it. So it is looked up on save
  // rather than asking anyone to type coordinates.
  //
  // OpenStreetMap's geocoder is used because it can be called from the browser.
  // The Census one is more precise for US addresses but refuses browser calls;
  // checked against it on four real addresses, this agreed to within 8 metres
  // on three and 46 on the fourth -- far inside what routing and weather need.
  // Street types get abbreviated on a spreadsheet and the geocoder does not
  // always understand them. "123 Oak Tr" can find nothing where "…Trail"
  // finds it immediately, and Jonah's own sheet writes street types short,
  // so without this an address typed the way he writes it saves with no
  // location and then quietly never appears on a route.
  const STREET_TYPES = {
    tr: 'Trail', trl: 'Trail', trail: 'Trail', cir: 'Circle', crcl: 'Circle', circle: 'Circle',
    rd: 'Road', road: 'Road', dr: 'Drive', drive: 'Drive', st: 'Street', street: 'Street',
    ave: 'Avenue', av: 'Avenue', avenue: 'Avenue', ln: 'Lane', lane: 'Lane',
    ct: 'Court', court: 'Court', blvd: 'Boulevard', boulevard: 'Boulevard',
    pl: 'Place', place: 'Place', ter: 'Terrace', terr: 'Terrace', terrace: 'Terrace',
    pkwy: 'Parkway', pky: 'Parkway', parkway: 'Parkway', hwy: 'Highway', highway: 'Highway',
    sq: 'Square', cres: 'Crescent', pt: 'Point', hts: 'Heights', way: 'Way', pass: 'Pass',
    run: 'Run', path: 'Path', xing: 'Crossing', cv: 'Cove', loop: 'Loop',
  };
  const streetType = w => STREET_TYPES[String(w || '').replace(/\.$/, '').toLowerCase()] || null;

  // Towns around Madison and Monroe, longest first so "Sun Prairie" is
  // matched whole. Used to spot a town typed straight after the street with
  // no comma.
  const AREA_TOWNS = ['Shorewood Hills', 'Cottage Grove', 'Maple Bluff', 'Cross Plains', 'Mount Horeb',
    'Mt Horeb', 'New Glarus', 'Black Earth', 'Sun Prairie', 'Belleville', 'Evansville', 'Mazomanie',
    'Monticello', 'Middleton', 'Fitchburg', 'Stoughton', 'McFarland', 'Deerfield', 'Waunakee',
    'Brodhead', 'Brooklyn', 'DeForest', 'Madison', 'Marshall', 'Windsor', 'Monona', 'Oregon',
    'Verona', 'Albany', 'Monroe', 'Paoli', 'Juda'];

  // Splits a typed address into street, town and ZIP. People type them every
  // which way. A real one typed as "123 Oak Tr Madison, WI  53713" (no comma
  // between the street and the town) was saved with no location, because all
  // of "Oak Tr Madison" was searched for as the street name.
  function splitAddress(input) {
    let s = String(input || '').replace(/\s+/g, ' ').trim();
    let zip = null;
    const z = s.match(/\b(\d{5})(?:-\d{4})?\s*$/);
    if (z) { zip = z[1]; s = s.slice(0, z.index); }
    s = s.replace(/[,\s]*\b(WI|Wis|Wisc|Wisconsin)\.?[,\s]*$/i, '').replace(/[,\s]+$/, '');
    // An apartment or unit number only confuses the map search.
    s = s.replace(/[,\s]+(apt|unit|ste|suite|#)\.?\s*[\w-]+/i, '');

    const parts = s.split(',').map(p => p.trim()).filter(Boolean);
    let street = parts[0] || '';
    let town = parts.length > 1 ? parts[parts.length - 1] : null;
    if (!town) {
      // A known town on the end -- as long as what is left still looks like
      // a street ("N1234 County Rd X Monroe" yes; "456 W Monroe" is a street).
      const low = street.toLowerCase();
      const known = AREA_TOWNS.find(t => low.endsWith(' ' + t.toLowerCase()));
      const left = known ? street.slice(0, street.length - known.length).trim() : '';
      const leftWords = left.split(' ');
      if (known && (leftWords.length >= 3 || (leftWords.length === 2 && streetType(leftWords[1])))) {
        town = known;
        street = left;
      }
    }
    if (!town) {
      // Otherwise the town is whatever follows the last street type: in
      // "123 Main St Lodi", everything after "St". Never when what follows
      // holds a number or another street type ("123 Ridge Rd"), or starts
      // with a county highway letter ("N1234 County Rd PB").
      const words = street.split(' ');
      for (let i = words.length - 2; i >= 1; i--) {
        const rest = words.slice(i + 1);
        if (streetType(words[i]) && !/^[A-Z]{1,2}$/.test(rest[0]) &&
            !rest.some(w => /\d/.test(w) || streetType(w))) {
          street = words.slice(0, i + 1).join(' ');
          town = rest.join(' ');
          break;
        }
      }
    }
    return { street: street, town: town, zip: zip };
  }

  // Only a TRAILING abbreviation is expanded: "45 St Marys Dr" must keep
  // its "St" as Saint rather than becoming "Street Marys Drive".
  function expandStreetType(s) {
    const words = s.trim().split(/\s+/);
    if (words.length < 2) return null;
    const last = words[words.length - 1];
    const full = streetType(last);
    if (!full || full.toLowerCase() === last.toLowerCase()) return null;
    return words.slice(0, -1).join(' ') + ' ' + full;
  }

  const WORK_TOWNS = ['Madison', 'Middleton', 'Verona', 'Fitchburg', 'Waunakee', 'Monroe'];

  // OpenStreetMap answers a street it only half knows with the first road of
  // that name anywhere in the state: a new Fitchburg street came back as one
  // in Green Bay (9 Nov 2026) and put a customer 125 miles off the route. A
  // match is kept only when it is where the address says: its ZIP is the one
  // asked; or its town is and no ZIP says otherwise; or it is within
  // FAR_MILES of the middle of that ZIP or town. The same rule as the
  // server's (functions/geo.py, which says why): keep the two the same.
  const FAR_MILES = 15;
  const PLACE_KEYS = ['city', 'town', 'village', 'hamlet', 'municipality', 'suburb', 'city_district'];
  const fiveOf = z => { const m = String(z || '').match(/\d{5}/); return m ? m[0] : ''; };
  const fivesOf = z => String(z || '').match(/\d{5}/g) || [];   // '53711;53713': a road in two
  const placeOf = s => String(s || '').toLowerCase().replace(/^\s*(city|town|village)\s+of\s+/, '').replace(/[^a-z]/g, '');
  const osmUrl = params => 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams(params);
  const osmWait = () => new Promise(r => setTimeout(r, 1100));   // their policy: 1 request/sec
  function milesApart(aLat, aLng, bLat, bLng) {
    const rad = d => d * Math.PI / 180;
    const h = Math.sin(rad(bLat - aLat) / 2) ** 2 +
      Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
  }
  // The middle of the ZIP (or, with none, the town), or null when the map
  // has neither. Nominatim's own ZIP search finds nothing; a line of text
  // does. No answer at all throws: "couldn't check" must not read as "no
  // such address", or the account isn't looked up again this visit.
  async function middleOf(town, zip) {
    const lines = [];
    if (zip) lines.push(zip + ', WI');
    if (town) lines.push(town + ', WI');
    for (const q of lines) {
      await osmWait();
      const j = await fetch(osmUrl({ q: q, countrycodes: 'us', format: 'json', limit: '1' })).then(r => r.json());
      if (j && j.length) return [+j[0].lat, +j[0].lon];
    }
    return null;
  }
  // OpenStreetMap's road is the street asked for: it fills a name it doesn't
  // know with the nearest that looks like it ("1 New Way" came back as New
  // Washburn Way, miles off). Each direction and type in one spelling, and a
  // direction or type the address left off doesn't count. The same as
  // geo.py _same_road.
  const DIRS = { n: 'n', north: 'n', s: 's', south: 's', e: 'e', east: 'e', w: 'w', west: 'w', ne: 'ne', northeast: 'ne',
    nw: 'nw', northwest: 'nw', se: 'se', southeast: 'se', sw: 'sw', southwest: 'sw' };
  const DIR_SET = new Set(Object.values(DIRS));
  const TYPE_SET = new Set(Object.values(STREET_TYPES).map(t => t.toLowerCase()));
  // A highway, county trunk or state road is written a dozen ways ("Hwy 69",
  // "CTH X", "County Road X"): its name isn't compared.
  const HIGHWAY = /\b(hwy|highway|sth|cth|ush|county|state|route|rte|us|wis|wi)\b|\bwi-\d/i;
  function roadWords(s, numbered) {
    let words = String(s || '').replace(/\s*(#|\b(apt|unit|ste|suite|lot|bldg)\b\.?).*$/i, '')
      .split(/\s+/).map(w => w.replace(/^[.,]+|[.,]+$/g, '').toLowerCase()).filter(Boolean);
    if (numbered && words.length > 1 && /^[nsew]?\d+(-\d+)?[a-z]?$/i.test(words[0])) words = words.slice(1);
    return words.map(w => DIRS[w] || (streetType(w) ? streetType(w).toLowerCase() : w));
  }
  function roadCore(words) {
    let w = words.slice();
    if (w.length > 1 && DIR_SET.has(w[0])) w = w.slice(1);
    if (w.length > 1 && DIR_SET.has(w[w.length - 1])) w = w.slice(0, -1);
    if (w.length > 1 && TYPE_SET.has(w[w.length - 1])) w = w.slice(0, -1);
    return w.join(' ');
  }
  function sameRoad(street, road) {
    if (!road || !street || HIGHWAY.test(street) || HIGHWAY.test(road)) return true;
    const a = roadWords(street, true), b = roadWords(road, false);
    if (a.join(' ') === b.join(' ')) return true;
    // A direction or type left off is fine; two that disagree are two
    // streets (North and South Main Street; Park St isn't Park Ave).
    for (const i of [0, -1]) {
      const x = a[i < 0 ? a.length - 1 : 0], y = b[i < 0 ? b.length - 1 : 0];
      if (DIR_SET.has(x) && DIR_SET.has(y) && x !== y) return false;
    }
    const ta = a.length > 1 && DIR_SET.has(a[a.length - 1]) ? a.slice(0, -1) : a;
    const tb = b.length > 1 && DIR_SET.has(b[b.length - 1]) ? b.slice(0, -1) : b;
    const xa = ta[ta.length - 1], xb = tb[tb.length - 1];
    if (TYPE_SET.has(xa) && TYPE_SET.has(xb) && xa !== xb) return false;
    return roadCore(a) === roadCore(b);
  }
  // The first of OpenStreetMap's matches that sits where the address says, or
  // null. `middles` keeps each town's middle for the rest of one lookup.
  async function whereAsked(list, town, zip, middles, street) {
    const wantTown = placeOf(town);
    for (const h of list || []) {
      const ad = h.address || {};
      if (ad['ISO3166-2-lvl4'] && !/-WI$/i.test(ad['ISO3166-2-lvl4'])) continue;
      if (!sameRoad(street, ad.road)) continue;
      const zips = fivesOf(ad.postcode);
      let fits = (!!zip && zips.indexOf(zip) !== -1) ||
        (!!wantTown && !(zip && zips.length) && PLACE_KEYS.some(k => placeOf(ad[k]) === wantTown));
      if (!fits) {
        const key = (zip || '') + '|' + wantTown;
        if (!(key in middles)) middles[key] = await middleOf(town, zip);
        const mid = middles[key];
        fits = !!mid && milesApart(+h.lat, +h.lon, mid[0], mid[1]) <= FAR_MILES;
      }
      if (fits) return h;
      console.warn('[snow] passed over OpenStreetMap\'s', h.display_name, '— not in', town || '', zip || '');
    }
    return null;
  }

  // Returns { geo, reached }: geo is null when nothing matched, and reached
  // says whether the map service answered at all -- "no signal" and "no such
  // address" need different words on the form.
  async function locate(input, townHint) {
    const a = splitAddress(input);
    const hint = townHint || a.town;
    const expanded = expandStreetType(a.street);
    // Spelled out first: the geocoder knows "Trail" far better than "Tr".
    const spellings = expanded ? [expanded, a.street] : [a.street];

    // The ZIP first -- it is on every mailing address and, unlike the town,
    // does not trip over a "Madison" mailing address that sits in Fitchburg.
    // Then any town given. Only with no ZIP is it worth guessing among the
    // towns YD actually works, and then only the spelled-out street: each
    // try costs a second, and a miss used to take twenty.
    const places = [];
    if (a.zip) places.push({ postalcode: a.zip });
    if (hint) places.push({ city: hint });
    if (!a.zip) {
      WORK_TOWNS.filter(t => !hint || t.toLowerCase() !== hint.toLowerCase())
        .forEach(t => places.push({ city: t, guess: true }));
    }

    let reached = false;
    let unsure = false;                 // a match that couldn't be checked: not "not found"
    let first = true;
    const zip = fiveOf(a.zip);
    const middles = {};
    const found = (h, town) => {
      const ad = h.address || {};
      return { reached: true, geo: {
        lat: +h.lat, lng: +h.lon,
        town: ad.city || ad.town || ad.village || ad.hamlet || town || hint || null,
        matched: h.display_name,
      } };
    };
    for (const p of places) {
      const where = Object.assign({}, p);
      delete where.guess;
      for (const spelling of (p.guess ? spellings.slice(0, 1) : spellings)) {
        if (!first) await osmWait();
        first = false;
        const url = osmUrl(Object.assign({
          street: spelling, state: 'WI', country: 'USA', format: 'json', limit: '5', addressdetails: '1',
        }, where));
        let j = null;
        try {
          j = await fetch(url).then(r => r.json());
          reached = true;
        } catch (e) { continue; /* try the next spelling or town */ }
        // A guessed town is the town asked for that try: with no ZIP to go
        // on, a match elsewhere is a guess gone wrong.
        let h = null;
        try { h = await whereAsked(j, where.city || hint, zip, middles, a.street); } catch (e) { unsure = true; continue; }
        if (h) return found(h, where.city);
      }
    }
    // Last, the whole thing as one line of text, the way a person would
    // type it into a map -- it copes with a few things the itemised search
    // does not, such as a town the map files under another name.
    if (reached && (zip || hint)) {
      await osmWait();
      const line = [spellings[0], hint, 'WI ' + (a.zip || '')].filter(Boolean).join(', ').trim();
      try {
        const j = await fetch(osmUrl({
          q: line, countrycodes: 'us', format: 'json', limit: '5', addressdetails: '1',
        })).then(r => r.json());
        const h = await whereAsked((j || []).filter(x => /wisconsin/i.test((x.address || {}).state || '')), hint, zip, middles, a.street);
        if (h) return found(h, null);
      } catch (e) { unsure = true; }
    }
    return { reached: reached && !unsure, geo: null };
  }

  // A contact turned into a snow account (prospects.js): the form filled from
  // a name and a one-line address, split into the boxes.
  window.fillSnowFormFrom = function (p) {
    const set = (f, v) => { const n = document.getElementById(f); if (n && v) n.value = v; };
    const nm = (p.firstName || p.lastName || p.business) ? { first: p.firstName, last: p.lastName, business: p.business } : splitName(p.name);
    set('sfFirst', nm.first); set('sfLast', nm.last); set('sfBusiness', nm.business);
    const ad = partsOf({ address: p.address || '' });
    set('sfStreet', ad.street); set('sfCity', ad.city); set('sfZip', ad.zip);
    set('sfPhone', p.phone); set('sfEmail', p.email); set('sfNotes', p.note);
  };

  // An address typed in its parts. The server looks it up (geo.py): the US
  // Census geocoder there finds Wisconsin's rural fire numbers -- "N1234
  // County Rd X" -- that OpenStreetMap has only the road for, and it cannot
  // be asked from a browser. With no answer from the server (no signal, or
  // signed out of it) the browser's own OpenStreetMap search is the fallback.
  async function locateParts(p) {
    const line = oneLine(p);
    if (window.YDClaude && window.YDClaude.available && window.YDClaude.available() && navigator.onLine) {
      try {
        const r = await window.YDClaude.post('/geo/find', { street: p.street, city: p.city, state: p.state, zip: p.zip });
        if (r && r.found && r.geo) {
          return { reached: true, geo: { lat: r.geo.lat, lng: r.geo.lng, town: p.city || r.geo.town || null,
                                         matched: r.geo.matched || line } };
        }
        if (r && r.found === false) return { reached: true, geo: null };
      } catch (e) { /* fall back to the browser's own search */ }
    }
    return locate(line, p.city || null);
  }

  // "123 Oak St, Madison, WI 53711" from its parts.
  function oneLine(p) {
    const tail = [p.state, p.zip].filter(Boolean).join(' ');
    return [p.street, p.city, tail].map(s => String(s || '').trim()).filter(Boolean).join(', ');
  }

  // Accounts saved before the address and name had boxes of their own are
  // split when opened, so editing one fills the boxes rather than starting
  // them blank.
  function partsOf(a) {
    if (!a) return { street: '', city: '', state: 'WI', zip: '' };
    if (a.street) return { street: a.street, city: a.city || a.town || '', state: a.state || 'WI', zip: a.zip || '' };
    const s = splitAddress(a.address || '');
    return { street: s.street || '', city: s.town || a.town || '', state: 'WI', zip: s.zip || '' };
  }
  // A one-line address in its boxes, for whatever else is filled from one
  // (a contact started as a bid, prospects.js).
  window.addressParts = line => partsOf({ address: line || '' });
  function namesOf(a) {
    if (!a) return { first: '', last: '', business: '' };
    if (a.firstName || a.lastName || a.business) return { first: a.firstName || '', last: a.lastName || '', business: a.business || '' };
    // A commercial account is a business; otherwise app.js splitName decides
    // (two or three words read as a person's name).
    if (a.type === 'commercial') return { first: '', last: '', business: String(a.name || '') };
    return splitName(a.name);
  }

  const val = id => (document.getElementById(id) || {}).value || '';
  const checked = id => !!(document.getElementById(id) || {}).checked;
  const money = id => {
    const n = parseFloat(String(val(id)).replace(/[$,\s]/g, ''));
    return isNaN(n) ? null : Math.round(n * 100);
  };

  let editingId = null;
  // The address the form last failed to find. Pressing Save again with the
  // same address keeps it without a location; changing it looks again.
  let unfound = null;
  // Goes up every time the form opens or closes, so a save still waiting on
  // the address lookup can tell it is no longer the form on screen.
  let formSeq = 0;
  // An address as words, punctuation and the state aside, for "has it moved?"
  const placeKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter(w => w && w !== 'wi' && w !== 'wisconsin').join(' ');
  const GEO_HINT = 'The town and map location are worked out for you when you save.';

  // Shared: an address typed as one line, looked up the way accounts are --
  // the server's Census lookup first (rural fire numbers), then the browser's
  // own OpenStreetMap search. The route's starting yard uses it (storm.js).
  window.YDSnowGeocode = async function (line, townHint) {
    const p = partsOf({ address: line || '' });
    if (!p.city && townHint) p.city = townHint;
    return (await locateParts(p)).geo;
  };

  // The pin window for one account (pinplace.js), starting from its point.
  window.snowPin = function (id) {
    const a = accounts[id];
    if (!a || !window.YDPin) return;
    const p = partsOf(a);
    window.YDPin.open({ kind: 'snow', id: id, name: a.name || 'This account', address: addressShown(a),
      street: p.street, city: p.city, zip: p.zip, lat: a.lat, lng: a.lng });
  };

  window.openSnowForm = function (id) {
    formSeq++;
    editingId = id || null;
    unfound = null;
    const a = id ? accounts[id] : null;
    const p = id ? pricing[id] : null;
    document.getElementById('snowFormTitle').textContent = a ? 'Edit Snow Account' : 'Add Snow Account';
    const hint = document.getElementById('sfGeoHint');
    hint.classList.remove('bad');
    hint.textContent = a && a.lat == null
      ? 'This address has not been found on the map yet. Check the street name and house number, then save.'
      : (a && a.geocodedAs ? 'On the map as: ' + a.geocodedAs : GEO_HINT);
    // A saved account's pin can be placed, or moved, by hand: a map can know
    // the street and still put the house in the wrong spot.
    if (a && id && window.YDPin && ydCan('snow', 'change')) {
      hint.insertAdjacentHTML('beforeend', ' <button type="button" class="link-btn" onclick="snowPin(\'' + safeId(id) + '\')">📍 ' +
        (a.lat == null ? 'Place' : 'Move') + ' the pin</button>');
    }
    const btn = document.getElementById('sfSaveBtn');
    btn.disabled = false;
    btn.textContent = 'Save account';

    const set = (el, v) => { const n = document.getElementById(el); if (n) n.value = v == null ? '' : v; };
    const tick = (el, v) => { const n = document.getElementById(el); if (n) n.checked = !!v; };
    const dollars = c => (c == null ? '' : (c / 100).toString());

    const nm = namesOf(a), ad = partsOf(a);
    set('sfFirst', nm.first); set('sfLast', nm.last); set('sfBusiness', nm.business);
    set('sfSite', a && a.site);
    set('sfStreet', ad.street); set('sfCity', ad.city); set('sfState', ad.state || 'WI'); set('sfZip', ad.zip);
    set('sfType', (a && a.type) || 'residential');
    set('sfPhone', p && p.phone); set('sfEmail', p && p.email);
    set('sfNotes', a && a.areaNotes);
    set('sfTrigger', String((a && a.minTriggerInches) || 1));
    set('sfWindow', (a && a.serviceWindow) || 'standard');
    tick('sfReclear', a && a.reclear === true);
    set('sfDrive', a && a.driveSqFt); set('sfWalk', a && a.walkSqFt);

    const pr = p && p.pricing;
    const t = pr && pr.tiers;
    set('sfT13', t && dollars(ownCents(t['1-3'])));
    set('sfT46', t && dollars(ownCents(t['4-6'])));
    set('sfT6',  t && dollars(ownCents(t['6+'])));
    set('sfT9',  t && dollars(ownCents(t['9+'])));
    tick('sfPerInchOn', pr && pr.mode === 'tieredPlusPerInch');
    set('sfPerInchAmt', pr && pr.perInch && dollars(pr.perInch.cents));
    set('sfPerInchAbove', pr && pr.perInch && pr.perInch.aboveInches);
    set('sfLabor', p && dollars(p.laborRateCents));
    tick('sfNoLabor', !!(p && p.laborRateCents === null));
    tick('sfSaltOn', !!(pr && pr.salt && pr.salt.included));
    set('sfSaltAmt', pr && pr.salt && dollars(pr.salt.portionCents));
    // Salt: none, ordinary or paw-friendly, as the crew are told on the
    // route -- left unset ('') on an account nobody has said for yet.
    set('sfSaltKind', saltKindOf(a));
    tick('sfSaltAsNeeded', !!(a && a.saltAsNeeded === true));
    tick('sfSaltRoute', !!(a && a.saltRoute === true));
    // How their bills go (snowbills.js).
    set('sfBillOn', p && p.billOn === 'site' ? 'site' : '');
    set('sfBillSite', p && p.billSite);
    tick('sfNoTrip', !!(p && p.noTrip === true));
    const app = saltAppExtra(p);
    set('sfSaltApp', app && dollars(app.cents));

    snowFormToggle();
    document.getElementById('snowFormModal').classList.add('active');
  };

  // The prices are fetched apart from the account, and saving writes whatever
  // the form's price boxes hold. Opened before they arrived, a save would
  // blank the customer's prices -- so they are fetched first, and with no
  // copy to be had (no signal, nothing cached) the form is not opened.
  window.editSnowAccount = async function (id) {
    if (!accounts[id]) return;
    // Saving writes the price boxes, so a form opened without them would
    // blank the account's prices: changing an account needs its prices.
    if (!seesSnowPrices()) { showToast('Changing an account needs Snow prices access — ask Jonah'); return; }
    if (!pricing[id]) {
      try {
        const d = await window.YDDb.get('snowAccounts/' + id + '/private', PRICING_DOC);
        if (d) pricing[id] = d;      // none at all: the form starts blank, nothing to lose
      } catch (e) {
        showToast('This account\'s prices have not loaded yet — try again with signal');
        return;
      }
    }
    openSnowForm(id);
  };

  window.closeSnowForm = function () {
    formSeq++;
    document.getElementById('snowFormModal').classList.remove('active');
    editingId = null;
  };

  window.sfSaltKind = function (kind) {
    const box = document.getElementById('sfSaltKind');
    if (box) box.value = kind;
    // No salt: "only when needed" goes with it, so picking salt again later
    // doesn't bring back a tick nobody sees now.
    const needed = document.getElementById('sfSaltAsNeeded');
    if (needed && kind === 'none') needed.checked = false;
    const route = document.getElementById('sfSaltRoute');
    if (route && kind === 'none') route.checked = false;
    snowFormToggle();
  };

  window.snowFormToggle = function () {
    document.getElementById('sfPerInchRow').hidden = !checked('sfPerInchOn');
    const siteRow = document.getElementById('sfBillSiteRow');
    if (siteRow) siteRow.hidden = val('sfBillOn') !== 'site';
    document.getElementById('sfSaltRow').hidden = !checked('sfSaltOn');
    const kind = val('sfSaltKind');
    document.querySelectorAll('.sf-salt-kind').forEach(b => {
      const on = b.getAttribute('data-kind') === kind;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const charge = document.getElementById('sfSaltCharge');
    if (charge) charge.hidden = !(kind === 'regular' || kind === 'paw');
    const hint = document.getElementById('sfSaltHint');
    const needed = checked('sfSaltAsNeeded');
    if (hint) hint.textContent = kind === 'none' ? 'The crew see “🚫 No salt” on this stop and aren’t asked for salt.'
      : kind === 'paw' ? (needed ? 'The crew see “🐾 Paw salt only, as needed”: paw salt only if it’s icy after plowing.'
        : 'The crew see “🐾 Paw salt only” on this stop, and put it down every visit.')
      : kind === 'regular' ? (needed ? 'The crew see “🧂 Salt as needed”: salt only if it’s icy after plowing.'
        : 'The crew see “🧂 Salt” on this stop, and salt it every visit.')
      : 'Not set yet: pick one, so the crew know whether to salt here.';
    const noLabor = checked('sfNoLabor');
    document.getElementById('sfLabor').disabled = noLabor;
    document.getElementById('sfNoLaborHint').hidden = !noLabor;
  };

  window.saveSnowForm = async function () {
    const btn = document.getElementById('sfSaveBtn');
    const firstName = val('sfFirst').trim(), lastName = val('sfLast').trim(), business = val('sfBusiness').trim();
    // Which of a customer's properties this is, when they have several, each
    // its own stop (Nov 2026: one business's three lots on one estimate).
    const site = val('sfSite').trim();
    // The name shown everywhere: the business, or the person -- and the
    // property after it, so the stops can be told apart on the route.
    const who = business || [firstName, lastName].filter(Boolean).join(' ');
    const name = who && site ? who + ' — ' + site : who;
    const parts = { street: val('sfStreet').trim(), city: val('sfCity').trim(),
                    state: (val('sfState').trim() || 'WI').toUpperCase(), zip: val('sfZip').trim() };
    const address = oneLine(parts);
    if (!who)     { showToast('Give the customer a first and last name, or a business name'); return; }
    if (!parts.street) { showToast('A street address is needed — the route and weather depend on it'); return; }
    if (!parts.city && !parts.zip) { showToast('Add the city or the ZIP so the address can be found'); return; }

    // Everything else on the form is read now, before the address lookup:
    // the lookup can take ten seconds, and the form can be closed -- or
    // opened on another account -- in the meantime (see formSeq below).
    const form = {
      type: val('sfType'), trigger: parseInt(val('sfTrigger'), 10) || 1, window: val('sfWindow'), reclear: checked('sfReclear'),
      notes: val('sfNotes').trim(), drive: parseInt(val('sfDrive'), 10) || null, walk: parseInt(val('sfWalk'), 10) || null,
      saltOn: checked('sfSaltOn'), phone: val('sfPhone').trim(), email: val('sfEmail').trim().toLowerCase(),
      labor: checked('sfNoLabor') ? null : money('sfLabor'), perInchOn: checked('sfPerInchOn'),
      t13: money('sfT13'), t46: money('sfT46'), t6: money('sfT6'), t9: money('sfT9'),
      perInchAmt: money('sfPerInchAmt'), perInchAbove: parseInt(val('sfPerInchAbove'), 10) || 3, saltAmt: money('sfSaltAmt'),
      saltKind: val('sfSaltKind'), saltApp: money('sfSaltApp'), saltAsNeeded: checked('sfSaltAsNeeded'), saltRoute: checked('sfSaltRoute'),
      billOn: val('sfBillOn') === 'site' ? 'site' : '', billSite: val('sfBillSite').trim().slice(0, 120),
      noTrip: checked('sfNoTrip'),
    };
    const mySeq = formSeq;

    btn.disabled = true;
    btn.textContent = 'Finding the address…';

    // Two accounts named the same thing produced the same id, and the second
    // silently replaced the first. Jonah's own sheet has one customer with two
    // properties at different addresses, so this is not hypothetical -- adding the second
    // would have erased the first with no warning at all.
    let id = editingId;
    if (!id) {
      const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'account';
      // Before the accounts have loaded (an offline cold start) there is no
      // telling whether the name is taken, and a merge onto a same-named
      // customer would overwrite their address and prices: a unique tail then.
      id = loaded ? base : base + '-' + Date.now().toString(36);
      let n = 2;
      while (accounts[id]) id = base + '-' + (n++);
      if (id !== base) console.info('[snow] "' + name + '" already exists; saving as ' + id);
    }
    const existing = editingId ? accounts[editingId] : null;

    // Only look the address up when it is new or has changed -- no point
    // hitting the geocoder to re-confirm something already known. Compared
    // word by word: an account saved before the address had boxes reads
    // "123 Oak Tr Madison, WI 53713" and comes back from the boxes as
    // "123 Oak Tr, Madison, WI 53713" -- the same place, and treating it as a
    // move threw away its map position whenever the lookup then failed.
    const moved = !existing || placeKey(existing.address) !== placeKey(address);
    let geo = null;
    if ((moved || existing.lat == null) && unfound !== address) {
      const found = await locateParts(parts);
      if (formSeq !== mySeq) {
        showToast('Not saved — the form was closed while the address was being looked up');
        return;
      }
      geo = found.geo;
      if (!geo) {
        // The form used to close at once and say only "saved", so the warning
        // written here was never seen -- the first anyone knew was a "no
        // location" tag on the card. Stay open and say what happened.
        unfound = address;
        const hint = document.getElementById('sfGeoHint');
        hint.classList.add('bad');
        hint.textContent = found.reached
          ? 'That address could not be found on the map. Check the street name and house number. ' +
            'Press Save again to keep it anyway — it will not appear on a route until it is found.'
          : 'No signal, so the address could not be looked up. Press Save again to keep it for now — ' +
            'it is looked up again the next time the app is open with signal.';
        btn.disabled = false;
        btn.textContent = 'Save without a location';
        return;
      }
    }

    btn.textContent = 'Saving…';

    // A changed address that could not be found must not keep the OLD
    // address's map position: the route would send the crew to the old house.
    const kept = k => (!moved && existing[k] != null ? existing[k] : null);
    const pub = {
      name: name,
      firstName: firstName, lastName: lastName, business: business, site: site,
      address: address,
      street: parts.street, city: parts.city, state: parts.state, zip: parts.zip,
      town: geo ? geo.town : (parts.city || kept('town')),
      lat: geo ? geo.lat : kept('lat'),
      lng: geo ? geo.lng : kept('lng'),
      geocodedAs: geo ? geo.matched : kept('geocodedAs'),
      type: form.type,
      active: existing ? existing.active !== false : true,
      season: (existing && existing.season) || seasonNow(),
      minTriggerInches: form.trigger,
      serviceWindow: form.window,
      // Kept open during a storm: gone back to each time it reaches its
      // trigger (storm.js Go back box). Public -- the crew's screen reads it.
      reclear: !!form.reclear,
      areaNotes: form.notes,
      vacationHolds: (existing && existing.vacationHolds) || [],
      driveSqFt: form.drive,
      walkSqFt: form.walk,
      // Whether the crew salt here, and with what (storm.js shows it on the
      // stop). Not said yet: as before, salt on the price means salt.
      saltApplies: form.saltKind ? form.saltKind !== 'none' : !!(form.saltOn || form.saltApp),
      saltKind: form.saltKind || null,
      pawSalt: form.saltKind === 'paw',
      // Salt only when it is needed: only said for a property that gets salt.
      saltAsNeeded: (form.saltKind === 'regular' || form.saltKind === 'paw') && !!form.saltAsNeeded,
      // On the salt-only route (a salt-only run takes it): public, as the
      // route is the crew's.
      saltRoute: (form.saltKind === 'regular' || form.saltKind === 'paw') && !!form.saltRoute,
    };
    // No salt means nothing charged for it.
    const salts = form.saltKind !== 'none';

    // cents is written as null on an inheriting tier, not left out: the save
    // is merged into the stored record, so leaving it out kept the old price.
    const tierOrInherit = (c, below) =>
      c === null ? { mode: 'inherit', from: below, cents: null } : { mode: 'flat', cents: c };
    const priv = {
      phone: form.phone,
      email: form.email,
      // Billed on the customer's own website (a facilities company's): never on
      // a QuickBooks snow bill (snowbills.js). Written every save, as null
      // when not: the save is merged, and a key left out kept the old one.
      billOn: form.billOn || null,
      billSite: form.billOn ? (form.billSite || null) : null,
      // No trip charge when the crew find it already cleared (storm.js):
      // true, or null -- written every save, for the same reason.
      noTrip: form.noTrip ? true : null,
      laborRateCents: form.labor,
      pricing: {
        mode: form.perInchOn ? 'tieredPlusPerInch' : 'tiered',
        tiers: {
          '1-3': tierOrInherit(form.t13, null),
          '4-6': tierOrInherit(form.t46, '1-3'),
          '6+':  tierOrInherit(form.t6, '4-6'),
          '9+':  tierOrInherit(form.t9, '6+'),
        },
        perInch: form.perInchOn ? { cents: form.perInchAmt || 0, aboveInches: form.perInchAbove } : null,
        salt: {
          included: salts && form.saltOn,
          portionCents: salts && form.saltOn ? (form.saltAmt || 0) : 0,
          perBagCents: null,
        },
      },
    };
    // Salt charged each time it goes down: the form's one, in place of any
    // before it; every other extra on the account kept as it was. Written
    // only when the account's prices are here to keep them from: an array is
    // stored whole, so writing it from nothing would wipe the rest.
    if (!existing || pricing[id]) {
      priv.extras = ((existing && pricing[id] && pricing[id].extras) || []).filter(x => !isSaltApp(x))
        .concat(salts && form.saltApp ? [{ name: form.saltKind === 'paw' ? 'Salt — paw-friendly' : 'Salt',
                                          cents: form.saltApp, per: 'application' }] : []);
    }

    // Both halves together: an account with an address but no pricing would
    // quietly bill nothing. Not awaited -- the write lands locally at once and
    // reaches the server when there is signal, so saving never hangs.
    Promise.resolve(window.YDDb.putMany([
      ['snowAccounts', id, pub],
      ['snowAccounts/' + id + '/private', PRICING_DOC, priv],
    ])).catch(e => console.warn('[snow] account not yet on the server:', e.code || e.message));
    logRates(name, id, existing ? pricing[id] : null, priv, !existing);
    pricing[id] = priv;
    accounts[id] = pub;
    render();
    closeSnowForm();
    showToast(geo ? (name + ' saved — on the map in ' + (geo.town || 'Wisconsin'))
      : (pub.lat == null ? name + ' saved without a location' : name + ' saved'));
    btn.disabled = false;
    btn.textContent = 'Save account';
  };

  // Who changed what (changelog.js): each of an account's prices this save
  // changed, one line apiece. An account whose old prices this device never
  // read says nothing rather than guess what they were.
  function snowPrices(p) {
    const C = window.YDChangeLog;
    const pr = (p && p.pricing) || {};
    const tiers = pr.tiers || {};
    const tier = k => {
      const t = tiers[k];
      if (!t) return 'not set';
      return t.mode === 'inherit' || typeof t.cents !== 'number' ? 'same as the tier below' : C.money(t.cents);
    };
    const out = { 'Visit 1–3"': tier('1-3'), 'Visit 4–6"': tier('4-6'), 'Visit 6"+': tier('6+'), 'Visit 9"+': tier('9+') };
    out['Each inch above'] = pr.perInch && typeof pr.perInch.cents === 'number'
      ? C.money(pr.perInch.cents) + ' over ' + (pr.perInch.aboveInches || 0) + '"' : 'off';
    out['Salt'] = pr.salt && pr.salt.included ? C.money(pr.salt.portionCents || 0) : 'off';
    const app = saltAppExtra(p);
    out['Salt each time'] = app ? C.money(app.cents) : 'off';
    out['Labor rate per hour'] = typeof (p && p.laborRateCents) === 'number' ? C.money(p.laborRateCents) : 'not set';
    out['Billed'] = p && p.billOn === 'site' ? 'on their own website' + (p.billSite ? ' (' + p.billSite + ')' : '') : 'QuickBooks, every two weeks';
    out['Trip charge when already cleared'] = p && p.noTrip === true ? 'none' : 'yes';
    return out;
  }
  function logRates(name, id, was, now, isNew) {
    const C = window.YDChangeLog;
    if (!C || (!was && !isNew)) return;
    const a = was ? snowPrices(was) : {}, b = snowPrices(now);
    const lines = Object.keys(b).filter(k => a[k] !== b[k] && !(isNew && /^(not set|off|same as the tier below)$/.test(b[k])))
      .map(k => ({ area: 'price', access: 'snow', kind: 'snow', what: 'Snow — ' + name, field: k,
                   before: isNew ? 'new account' : a[k], after: b[k], ref: { path: 'snowAccounts', id: id } }));
    if (lines.length) C.add(lines);
  }

  // A snow season runs through the winter, so it is named for both years:
  // from July on it is this year's, before July last year's.
  function seasonNow() {
    const d = new Date();
    const y = d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1;
    return y + '-' + String(y + 1).slice(2);
  }

  // An account saved with no location -- no signal at the time, or an address
  // the map could not read -- is looked up again when the owner has the app
  // open, so it finds its way onto the route without anyone remembering to.
  // Each address is tried once per visit; no signal leaves it for next time.
  const triedAddress = {};
  let locating = false;
  async function locateMissing() {
    if (locating || !ydCan('snow', 'change') || !window.YDDb) return;
    const todo = Object.keys(accounts).filter(id =>
      accounts[id].lat == null && accounts[id].address && triedAddress[id] !== accounts[id].address);
    if (!todo.length) return;
    locating = true;
    try {
      for (const id of todo) {
        const address = accounts[id].address;
        triedAddress[id] = address;
        // Through the server's Census lookup, which finds what OpenStreetMap
        // could not when these were first saved.
        const found = await locateParts(partsOf(accounts[id]));
        if (!found.reached) { delete triedAddress[id]; break; }
        // Edited while it was being looked up: the new address is its own job.
        if (found.geo && accounts[id] && accounts[id].address === address && accounts[id].lat == null) {
          const fix = { town: found.geo.town, lat: found.geo.lat, lng: found.geo.lng, geocodedAs: found.geo.matched };
          Object.assign(accounts[id], fix);
          Promise.resolve(window.YDDb.put('snowAccounts', id, fix))
            .catch(e => console.warn('[snow] location not yet on the server:', e.code || e.message));
          render();
        }
        await new Promise(r => setTimeout(r, 1100));
      }
    } finally {
      locating = false;
    }
  }
  window.addEventListener('online', () => setTimeout(locateMissing, 2000));

  // Signing out does not reload the page. Without dropping the watch and the
  // data, the next person to sign in on the same phone would never get a
  // fresh listener -- and would still have the owner's pricing in memory.
  let authKey = null;
  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    const key = a.mode === 'cloud' && a.user ? (a.key || a.user.uid + ':' + a.role) : null;
    if (key !== authKey) {
      if (unsubAccounts) { try { unsubAccounts(); } catch (err) {} unsubAccounts = null; }
      accounts = {}; pricing = {}; loaded = false;
      authKey = key;
    }
    if (key) start(); else render();
    const add = document.getElementById('snowAddBtn');
    // A new account is mostly its prices: the same rule as Edit.
    if (add) add.hidden = !(ydCan('snow', 'change') && seesSnowPrices());
    const mail = document.getElementById('snowMailBtn');
    if (mail) mail.hidden = !mails();
  });
})();

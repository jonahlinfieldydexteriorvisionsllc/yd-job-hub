// Receipts -- a tab of its own: the ones to sort, then every one so far.
//
// The server reads the owner's email every half hour (functions/receipts.py)
// and writes each purchase it finds to receipts/{id}: the store, the date,
// every line, the tax and the total, and a job it thinks the purchase is for
// when the delivery address or a name on the order says so. This screen is
// where each one is sorted: to a job, a vehicle, shop overhead, office
// overhead, property overhead, LLC overhead, equipment, equipment
// maintenance, a subcontractor, a loan payment, personal --
// or set aside, with a note saying why (PLACE_LIST below). Tags on the whole
// receipt (a rebate to claim, a warranty...) come on top of that (RECEIPT_TAGS).
// What is no receipt at all is kept apart: a bill not paid yet waits under
// Invoices to pay until it is, and anything can be marked 🚫 Not a receipt,
// which teaches the email reader to pass mail like it over (rcNotReceipt).
//
// "Add to job" puts the ticked lines into that job's materials (its Costs),
// one materials line per receipt line, plus that job's share of the sales
// tax, so the job carries what was actually paid. The lines go in through
// YDSync.patchJob -- the same road a board move takes -- so this device's
// copy, the cloud and the crew's job list all follow, and a job open in the
// form keeps what is being typed into it. Every line carries the receipt's id
// and the split's id, which is what makes Undo exact.
//
// An order is nearly always for one job, so that is the whole screen: pick
// the job, Add to job, and every line goes on. For the odd order that covers
// two, "Split across jobs" brings up a tick box per line: add some lines to
// one job, the rest to another. Tax is shared out by value, and the last
// split takes whatever cent is left so the jobs add up to the receipt exactly.

(function () {
  'use strict';

  const el = id => document.getElementById(id);
  const safeId = s => String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '');
  const endpoint = () => ((window.YD_CONFIG || {}).claudeEndpoint || '').replace(/\/+$/, '');
  const money = c => fmtMoney((Number(c) || 0) / 100);
  const me = () => (window.YDAuth && window.YDAuth.user) || null;

  let receipts = {};          // id -> record: everything below, put together (settle)
  // Not the whole collection, which only ever grows (review, 12 Oct 2026):
  // live, every receipt still to sort and every one dated from the 1st of
  // January last year -- this year's books and last year's, and the year
  // back that Subcontractors and the Equipment pages read. Older ones are
  // asked for once, when someone searches All receipts or asks for them.
  let toSort = {};            // id -> record, status 'new' (live)
  let recent = {};            // id -> record, dated from `since` (live)
  let older = {};             // id -> record, dated before `since` (read once, loadOlder)
  let since = '';             // 'YYYY-01-01', last year's
  let olderState = '';        // '' not read, 'loading', 'done', 'failed'
  let toSortHeard = false, recentHeard = false;
  let state = null;           // settings/receipts: when email was last read
  let unsubs = [];
  let loaded = false;
  let checking = false;
  let deferred = false;       // a redraw held back while something is being chosen
  const ticked = {};          // receipt id -> Set of line indexes, once changed by hand
  const chosen = {};          // receipt id -> job id picked
  const splitting = {};       // receipt id -> true once "Split across jobs" is pressed
  const PULL_PAGE = 20;       // the year's pulled receipts shown at a time (pulledHtml)
  let pullShown = 0;          // how many of them are shown; 0 = folded

  const KIND = {
    materials: 'Materials', plants: 'Plants', dump_and_disposal: 'Dump & disposal',
    equipment_and_repairs: 'Equipment & repairs', fuel: 'Fuel', tools: 'Tools', rental: 'Rental',
    subcontractor: 'Subcontractor', vehicle: 'Vehicle', office_and_software: 'Office & software',
    insurance: 'Insurance', utilities_and_phone: 'Utilities & phone', loan_payment: 'Loan payment', travel: 'Travel',
    company: 'Company costs', marketing: 'Marketing', snow: 'Snow (salt, ice melt)', card_payment: 'Credit card payment',
    other: 'Other',
  };
  // Why a receipt was set aside, in the words of the old pick list. Only read
  // back now: since 13 Oct `skipWhy` is the note typed when it was set aside
  // (Jonah: "when something is selected to be set aside have an area to add
  // a note for why"). 'overhead' (before 9 Oct) and 'subcontractor' (before
  // 13 Oct) were really places -- read back as the shop and Subcontractors
  // (stages.js RECEIPT_LEGACY_PLACE, legacyPlace below) -- and 'personal' is
  // a place too. The words live in stages.js, which reads a receipt's one
  // status from them.
  const WHY = window.YDStages.RECEIPT_WHY;
  // Offered under the note box; anything else can be typed.
  const WHY_IDEAS = ['Already entered', 'Not a purchase', 'Duplicate of another receipt', 'Returned / refunded'];

  // Where a receipt goes (Jonah, 9 Oct 2026: "sort receipts ... by vehicle/
  // job/shop overhead/office overhead/personal"). Each split says where its
  // lines went (`to`); one with no `to` went to a job, as all did before.
  // The first choice comes from what Claude already said the purchase was
  // (`kind`, read with the receipt -- no extra call): fuel to a vehicle,
  // repairs and upkeep to equipment maintenance, office things to the
  // office, tools to the shop, the rest a job.
  //
  // A subcontractor's bill is a place of its own (Jonah, 13 Oct 2026: "sub
  // bills should have its own category"): a split `to: 'sub'` naming them
  // (`subId` when they are set up under Subcontractors, subs.js). "Set
  // aside" is the last choice: not a place -- nothing set aside counts
  // anywhere ("anything set aside clearly doesnt have a category and doesnt
  // matter") -- but chosen the same way, with a note for why.
  //
  // Jonah, 21 Oct 2026: "add tag for receipts for personal and one for
  // property overhead. personal receipts dont get deleted". Property
  // overhead is a cost of the business like the shop and the office.
  // Personal is a place a receipt is KEPT in (it used to be deleted), but it
  // is off the books: never in the month totals, never sent to QuickBooks
  // (stages.js RECEIPT_OFF_BOOKS, which says which places those are).
  //
  // Jonah, 22 Oct 2026: "add loan payments as a tag for receipts". A loan
  // payment (a truck or a machine) is the business's money, counted under
  // its own name ("Loan payments" in a month's totals), filed by the
  // lender's name, and sent on to QuickBooks like any receipt (Jonah,
  // 10 Nov 2026: "loan payments should still go to quickbooks"; it was held
  // back before, on Claude's own reasoning). One the email reader reads as
  // a loan payment comes with this place already picked.
  //
  // Jonah, 27 Oct 2026: "add receipt tag for travel" -- a hotel, a flight,
  // parking or meals on a business trip. A business cost like the others,
  // counted under its own name and sent to QuickBooks as usual.
  //
  // Jonah, 28 Oct 2026: "I need a tag thats LLC Overhead" (what the company
  // itself costs), "equipment this is where receipts for equipment
  // purchases go" (renewing a trailer's plates too) "and a separate one for
  // maintenance on equipment. like air filters". Business costs like the
  // shop and the office. Upkeep the reader reads as equipment & repairs
  // (oil, filters -- receipts.py kind_of) starts on Equipment maintenance.
  //
  // Jonah, 29 Oct 2026: accountant, bookkeeper and tax-prep bills "start on
  // LLC overhead by themselves" -- the reader's `company` kind -- and "there
  // should be a marketing tag": ads, the website, signs, flyers and branded
  // clothing ("I want to not have a million tags"), the reader's `marketing`.
  // A business cost like the others, sent to QuickBooks as usual.
  //
  // Jonah, 30 Oct 2026: "make snow tag for receipts. all rock salt receipts
  // can be auto sorted into snow." Salt and ice melt for the plowing accounts
  // are the snow side's cost, not a job's: the reader's `snow` kind starts
  // on ❄️ Snow, and an emailed one is filed there by itself
  // (receipts.py _file_place; ⋯ → Undo puts it back to sort).
  //
  // Jonah, 30 Oct 2026: "all receipts from airlines or for hotel bookings or
  // bus tickets should be automarked as travel" -- filed under ✈️ Travel by
  // the email reader the same way, even a trip it read as his own.
  //
  // Jonah, 11 Nov 2026: "credit card payments are receipts and should have
  // their own tag in job hub". Paying off the business's credit card (the
  // card company's "We've received your payment" / "Your payment of $X is
  // scheduled") had been dropped by the email reader as no purchase; now it
  // is kept and filed under 💳 Credit card payment by itself (receipts.py
  // CARD_KIND), and sent to QuickBooks like any receipt. Off the books like
  // Personal (stages.js RECEIPT_OFF_BOOKS): what was bought on the card is
  // counted from each store's own receipt, so the payment is counted nowhere
  // again -- only under its own filter.
  //
  // Every place is one row here -- its chip on a card, its name, its filter
  // under All receipts and its name in a month's totals -- so another place
  // is one more row, and every list below follows.
  const PLACE_LIST = [
    { id: 'job', chip: '📋 Job', name: 'Job', view: '📋 Jobs', total: 'Jobs' },
    { id: 'vehicle', chip: '🚚 Vehicle', name: 'Vehicle', view: '🚚 Vehicles', total: 'Vehicles' },
    { id: 'shop', chip: '🏠 Shop overhead', name: 'Shop overhead', view: '🏠 Shop', total: 'Shop' },
    { id: 'office', chip: '🗂 Office overhead', name: 'Office overhead', view: '🗂 Office', total: 'Office' },
    { id: 'property', chip: '🌳 Property overhead', name: 'Property overhead', view: '🌳 Property', total: 'Property' },
    { id: 'llc', chip: '🏢 LLC overhead', name: 'LLC overhead', view: '🏢 LLC', total: 'LLC overhead' },
    { id: 'equipment', chip: '🚜 Equipment', name: 'Equipment', view: '🚜 Equipment', total: 'Equipment' },
    { id: 'upkeep', chip: '🔧 Equipment maintenance', name: 'Equipment maintenance', view: '🔧 Maintenance', total: 'Equipment maintenance' },
    { id: 'travel', chip: '✈️ Travel', name: 'Travel', view: '✈️ Travel', total: 'Travel' },
    { id: 'marketing', chip: '📣 Marketing', name: 'Marketing', view: '📣 Marketing', total: 'Marketing' },
    // Food and drinks for the crew (Jonah, 9 Nov 2026): split off a
    // receipt by themselves (splitOff, below).
    { id: 'amenity', chip: '☕ Crew amenities', name: 'Crew amenities', view: '☕ Crew amenities', total: 'Crew amenities' },
    { id: 'snow', chip: '❄️ Snow', name: 'Snow', view: '❄️ Snow', total: 'Snow' },
    { id: 'sub', chip: '🤝 Subcontractor', name: 'Subcontractor', view: '🤝 Subcontractors', total: 'Subcontractors' },
    { id: 'loan', chip: '🏦 Loan payment', name: 'Loan payment', view: '🏦 Loans', total: 'Loan payments' },
    { id: 'card', chip: '💳 Credit card payment', name: 'Credit card payment', view: '💳 Card payments', total: 'Credit card payments' },
    { id: 'personal', chip: '👤 Personal', name: 'Personal', view: '👤 Personal', total: 'Personal' },
  ];
  // (A phone that picked up this file before the new stages.js, on one bar
  // of signal, still knows Personal and paying the card are off the books.)
  const offBooks = id => (window.YDStages.RECEIPT_OFF_BOOKS || ['personal', 'card']).indexOf(id) !== -1;
  const DEST = PLACE_LIST.map(p => [p.id, p.chip]).concat([['aside', '🗄 Set aside']]);
  const DEST_NAME = PLACE_LIST.reduce((o, p) => (o[p.id] = p.name, o), { aside: 'Set aside' });
  const DEST_OF_KIND = { fuel: 'vehicle', vehicle: 'vehicle', equipment_and_repairs: 'upkeep',
    office_and_software: 'office', utilities_and_phone: 'office', insurance: 'office', tools: 'shop',
    loan_payment: 'loan', travel: 'travel', company: 'llc', marketing: 'marketing', snow: 'snow',
    card_payment: 'card' };
  const destOf = s => s.to || 'job';
  const dest = {};            // receipt id -> where it is going, once picked
  const chosenGear = {};      // receipt id -> vehicle picked
  const chosenSub = {};       // receipt id -> subcontractor picked ('' = by the store's name)
  const asideWhy = {};        // receipt id -> the note typed so far for setting it aside
  // The subcontractor whose bill this looks like (subs.js: their "match"
  // words in the store's name). Only the owner has the list.
  const subMatch = r => (window.YDSubs && YDSubs.subFor ? YDSubs.subFor(r) : null);
  const subsKnown = () => (window.YDSubs && YDSubs.list ? YDSubs.list() : []);
  // A subcontractor doing a line of a job bills for that job (subs.js
  // jobsDoneBy): the jobs going they do lines of, and the one it goes on.
  // Only for what would otherwise be their bill: materials they sell go by
  // the usual rules.
  const subsBill = r => r.kind === 'subcontractor' ||
    (r.kind !== 'materials' && r.kind !== 'plants' && r.kind !== 'loan_payment' && r.kind !== 'card_payment' &&
      !!subMatch(r));
  const subJobs = r => (subsBill(r) && window.YDSubs && YDSubs.jobsFor ? YDSubs.jobsFor(r) : []);
  const subJob = r => (subsBill(r) && window.YDSubs && YDSubs.jobFor ? YDSubs.jobFor(r) : '');
  // The job a card starts on: the one picked, else the one the reader
  // matched, else the job a subcontractor's line is on.
  const startJob = (rid, r) => chosen[rid] != null ? chosen[rid] : ((r.suggest && r.suggest.jobId) || subJob(r) || '');
  function defaultDest(r) {
    // A bill from one of his subcontractors is theirs (Jonah, 29 Oct 2026:
    // their receipts "should auto go to subcontractor"), whoever
    // Claude thought it was for and whatever job's address it names -- unless
    // they do a line of a job, when it is that job's (9 Nov 2026). A
    // subcontractor that also sells materials keeps those for the jobs
    // (receipts.py SUB_GOODS).
    if (subsBill(r)) return subJobs(r).length ? 'job' : 'sub';
    // A flight, a hotel or a bus ticket is Travel whoever the trip was for
    // (Jonah, 30 Oct 2026: "all receipts from airlines or for hotel bookings
    // or bus tickets should be automarked as travel"; receipts.py is_travel)
    // -- a photo of one sent in from a job included.
    if (r.kind === 'travel') return 'travel';
    // Paying off the credit card (11 Nov 2026), whoever it was read as for.
    if (r.kind === 'card_payment') return 'card';
    // A store one of his Monthly bills says where to put. The email reader
    // files those itself (receipts.py _file_place); this is the chip on one
    // that was put back to sort, or marked paid by hand.
    const billed = window.YDMonthlyBills && YDMonthlyBills.placeFor ? YDMonthlyBills.placeFor(r) : '';
    if (billed) return billed;
    // Nothing on it but food and drinks (lunch or drinks for the crew), and
    // not a household's: Crew amenities, whatever job it was bought on.
    if (r.whose !== 'personal' && allLinesOff(r) === 'amenity') return 'amenity';
    if (r.suggest && r.suggest.jobId) return 'job';
    // Claude read it as clearly a household's (a photo still to sort --
    // the email reader files those itself, functions/receipts.py) -- but a
    // loan payment starts on Loan payment, his home's included (Jonah,
    // 10 Nov 2026: "Send them too"; receipts.py _file_personal).
    if (r.whose === 'personal' && r.kind !== 'loan_payment') return 'personal';
    return DEST_OF_KIND[r.kind] || 'job';
  }
  // The vehicles and machines on the Equipment tab, vehicles first.
  function gearList() {
    if (!window.YDEquipment || !ydCan('equipment', 'see')) return [];
    const cm = YDEquipment.countsMiles || (() => false);
    return Object.values(YDEquipment.all() || {}).filter(g => g && g.id)
      .sort((a, b) => (cm(b) - cm(a)) || String(a.name || '').localeCompare(String(b.name || '')));
  }

  // Jonah, 10 Nov 2026: "whenever a receipt is entered for service for a
  // vehicle odometer needs to be entered". A receipt put on a vehicle that
  // counts miles, for anything but fuel, carries what the odometer said:
  // `odometer` (+ odometerAt, odometerBy) on its vehicle line in `splits`,
  // which every way of filing writes already -- so no new field on the
  // receipt. Asked when a vehicle is picked for a photo (rcForPick), when one
  // is filed on a vehicle by hand (assignHtml), and, while still missing,
  // under "Odometer needed" on the Receipts tab, the truck's page and Home.
  // The truck's own miles move up to it (equipment.js milesFromReceipt).
  // Receipts dated before November are never asked: nobody knows those now.
  const ODOMETER_FROM = '2026-11-01';
  const ODO_MAX = 2000000;
  const odoDraft = {};         // receipt id (or 'new_' + id) + split -> the reading typed so far
  const SKIP_ODO = '__skip';   // in odoDraft: "Not a service" was tapped while filing
  // A machine in Equipment's Vehicles group (a trailer counts miles but has
  // no odometer), judged by the same rule for the owner, from the machines,
  // and for crew, from the crew's list (settings/public.equipmentList).
  function milesVehicle(id) {
    if (!id || !window.YDEquipment || !YDEquipment.categoryOf) return false;
    const g = (YDEquipment.all() || {})[id] || (publicGear && publicGear[id]);
    return !!g && YDEquipment.categoryOf(g) === 'vehicle';
  }
  // What the read called it: a repair, parts or upkeep (and what it couldn't
  // tell) is a service; fuel, insurance, a plate renewal and the like aren't.
  const ODO_KINDS = ['vehicle', 'equipment_and_repairs', 'other'];
  // Whether this receipt is one the odometer is asked for at all.
  const odoAsked = r => !!r && ODO_KINDS.indexOf(r.kind || 'other') !== -1 &&
    String(r.date || r.createdAt || '').slice(0, 10) >= ODOMETER_FROM;
  // Its vehicle lines still without a reading -- filed, or part filed, only.
  // One marked "Not a service" (odometerSkip) is never asked again.
  function odoMissing(r) {
    if (!odoAsked(r) || ['filed', 'tosort'].indexOf(stageOf(r).id) === -1) return [];
    return (r.splits || []).filter(s => s && s.to === 'vehicle' && s.odometer == null && !s.odometerSkip &&
      milesVehicle(s.equipmentId));
  }
  // "144,491", "144491 mi" -> 144491; anything else -> null.
  function readOdo(v) {
    const t = String(v == null ? '' : v).replace(/[,\s]|mi(les)?$/gi, '');
    if (!/^\d+$/.test(t)) return null;
    const n = Number(t);
    return n > 0 && n <= ODO_MAX ? n : null;
  }
  const fmtMiles = n => Number(n).toLocaleString('en-US');
  // The truck's miles up to the reading (only forward; equipment.js
  // milesFromReceipt): 'moved' | 'far' | 'lower', or '' when this device
  // couldn't (Equipment not loaded, or no Equipment change) -- then the line
  // keeps no `odometerToTruck` and odoSweep, on a device that can, does it
  // later. Marked once taken, so a reading never goes to the truck twice
  // (a mistyped one would undo his fix of the miles on Equipment).
  const truckMiles = (equipmentId, n) =>
    (window.YDEquipment && YDEquipment.milesFromReceipt ? YDEquipment.milesFromReceipt(equipmentId, n) : '') || '';
  const truckWords = res => res === 'far'
    ? ' (far past its last reading, so its miles on Equipment were left — change them there if it’s right)' : '';
  function odoSweep() {
    if (!sorts() || !ydCan('equipment', 'change') || !window.YDEquipment || !YDEquipment.milesFromReceipt) return;
    const gear = YDEquipment.all() || {};
    allReceipts().forEach(r => {
      let changed = false;
      const splits = (r.splits || []).map(s => {
        if (!s || s.to !== 'vehicle' || s.odometer == null || s.odometerToTruck || !gear[s.equipmentId]) return s;
        const res = truckMiles(s.equipmentId, s.odometer);
        if (!res) return s;
        changed = true;
        return Object.assign({}, s, { odometerToTruck: res });
      });
      if (!changed) return;
      receipts[r.id] = Object.assign({}, receipts[r.id], { splits });
      write(r.id, { splits });
    });
  }
  let odoSweepTimer = 0;
  const odoSweepSoon = () => { clearTimeout(odoSweepTimer); odoSweepTimer = setTimeout(odoSweep, 3000); };
  document.addEventListener('yd-receipts', odoSweepSoon);
  // Equipment arriving decides which lines need a reading (milesVehicle):
  // the list at the top is drawn again then.
  document.addEventListener('yd-equipment-changed', () => { odoSweepSoon(); redraw(); });

  const sees = () => typeof ydCan === 'function' && ydCan('jobs', 'see');
  const sorts = () => typeof ydCan === 'function' && ydCan('jobs', 'change');

  // ------------------------------------------------------------ the record

  // Which lines already sit on a job, and on which.
  function splitOf(r) {
    const at = {};
    (r.splits || []).forEach(s => (s.lines || []).forEach(i => { at[i] = s; }));
    return at;
  }
  function freeLines(r) {
    const at = splitOf(r);
    return (r.lines || []).map((_, i) => i).filter(i => !at[i]);
  }
  // Split up, either because it was asked for or because part of it is
  // already on a job.
  function isSplit(rid, r) {
    return !!splitting[rid] || (r.splits || []).length > 0;
  }
  function tickedLines(rid, r) {
    const free = freeLines(r);
    return ticked[rid] && isSplit(rid, r) ? free.filter(i => ticked[rid].has(i)) : free;
  }
  // The jobs a receipt can be put on, open ones first. Left out: lost bids,
  // jobs marked to be taken off (a second copy of a job) and ones in Recently
  // deleted -- a long list of dead entries is what he scrolled past on every
  // card (`dead`: a card's picker leaves them out, but still shows the one
  // that card's receipt points at -- the job Claude suggested, the one picked).
  // Jobs finished more than two months ago come after the recently finished.
  function jobsList() {
    const order = { inprogress: 0, booked: 1, quoting: 2, complete: 3 };
    const oldBefore = Date.now() - 60 * 864e5;
    return (typeof loadAllJobs === 'function' ? loadAllJobs() : [])
      .filter(j => j && j._id)
      .map(j => {
        const status = normStatus(j.jobStatus, j), done = status === 'complete' ? new Date(j.completedAt || '').getTime() : NaN;
        return { id: j._id, name: (j.customerName || '').trim() || 'Untitled job', est: String(j.estimateNumber || '').trim(),
          status: status, rank: order[status] + (done < oldBefore ? 1 : 0),
          dead: !!(j.deletedAt || j.removeWhy || (status === 'quoting' && j.bidStage === 'lost')),
          parts: pickParts(j, sees()) };
      })
      .sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
  }
  // The customer, then the job's estimate #, its price and its stage
  // (app.js jobPickParts): "Pat Smith · #1234 · $9,850.00 · In progress".
  // An older app.js without it: the number alone, as before.
  function pickParts(d, withPrice) {
    if (typeof jobPickParts === 'function') return jobPickParts(d, withPrice);
    const est = String((d && d.estimateNumber) || '').trim();
    return est ? ['#' + est] : [];
  }
  function jobLabel(j) {
    return [j.name].concat(j.parts || []).join(' · ');
  }

  // ------------------------------------------------------------ writing

  // A receipt's ONE status (Jonah, 15 Oct 2026): To sort -> Filed (a job, a
  // vehicle, the shop, the office, a subcontractor) -- or Set aside, with the
  // reason. stages.js reads it (YDStages.receipt); the stored words stay
  // 'new' / 'done' / 'skipped', which the server's queries and the rules ask
  // for. A change of status now also says who made it and when
  // (statusChange) -- only when it IS a change: a few more lines put on a job
  // from a receipt still to sort leave it as it was.
  const stageOf = r => window.YDStages.receipt(r);
  const toSortNow = r => !!r && stageOf(r).id === 'tosort';
  // A bill not paid yet (Invoices to pay), and one marked Not a receipt:
  // their own stored words (stages.js), neither of them a cost.
  const TO_PAY = window.YDStages.RECEIPT_TO_PAY || 'topay';
  const NOT_RECEIPT = window.YDStages.RECEIPT_NOT || 'notreceipt';
  const toPayNow = r => !!r && stageOf(r).id === 'topay';
  const notReceiptNow = r => !!r && stageOf(r).id === 'notreceipt';
  // What the 🚫 button says. A bill plainly is "not a receipt" until it's
  // paid, so those words on a bill read as true of every real one -- and a tap
  // teaches the reader to pass over that store's mail (Jonah, 3 Nov 2026:
  // "why do invoices to pay have a not a receipt button"; he had tapped it on
  // real bills). On a bill the button asks the question it really asks.
  const notWord = r => (toPayNow(r) || (!!r && r.docType === 'invoice')) ? 'Not a bill' : 'Not a receipt';
  // To sort and from the new mail -- not from the year's pull (pulledHtml).
  const newToSort = r => toSortNow(r) && !r.pulled;
  function moved(r, patch, who) {
    if (patch.status && (r && r.status) !== patch.status) patch.statusChange = window.YDStages.stamp(patch.status, who);
    return patch;
  }
  // Put by itself (a photo sent in for a job): said so, rather than as the
  // person whose device happened to do it.
  const BY_ITSELF = { uid: '', name: 'Job Hub' };

  // Not awaited: a write only settles when the server answers, and a truck
  // with no signal would sit frozen. Firestore holds it until then.
  //
  // Who moved its status goes in a write of its own, after the sorting: the
  // rules that allow it may reach the server a minute after this code does
  // (or be rolled back), and a refused stamp must never take the sorting
  // down with it -- a receipt whose lines went onto a job but which stayed
  // "to sort" would be added twice. Lost, the stamp is only a date missing.
  function write(rid, data) {
    const stamp = data.statusChange;
    delete data.statusChange;
    data.updatedAt = new Date().toISOString();
    data.updatedBy = (me() || {}).uid || '';
    Promise.resolve(window.YDDb.put('receipts', rid, data)).catch(e => {
      if (e && e.code === 'permission-denied') showToast('Not saved — not allowed');
      else console.warn('[receipts] not yet on the server:', (e && e.code) || e);
    });
    if (stamp) {
      Promise.resolve(window.YDDb.put('receipts', rid, { statusChange: stamp }))
        .catch(e => console.warn('[receipts] who moved it not saved:', (e && e.code) || e));
    }
  }

  // Change one job's materials (and its Materials to Order list) by a
  // function, wherever that job is: through patchJob for the stored copy,
  // and -- when it is open in the form with unsaved typing -- in the form too,
  // so its next save keeps the change.
  function changeJob(jobId, matFn, orderFn) {
    let job;
    try { job = JSON.parse(readJobBlob(jobId) || 'null'); } catch (e) { job = null; }
    if (!job) { showToast('That job is not on this device yet'); return null; }
    const openWithEdits = jobId === currentJobId && dirty;
    const patch = { materials: matFn(job.materials || []) };
    if (orderFn) patch.orderItems = orderFn(job.orderItems || []);
    if (!window.YDSync || !YDSync.patchJob(jobId, patch)) {
      showToast('Could not change that job');
      return null;
    }
    if (openWithEdits) {
      materials = matFn(materials); renderMaterials();
      if (orderFn) { orderItems = orderFn(orderItems); renderOrderList(); }
    }
    return Object.assign(job, patch);
  }

  // Ticks "ordered" on the Materials to Order items this split's lines are,
  // noting the order and what was paid for each (Jonah, 26 Oct 2026: "mark
  // which items are on the receipt as purchased and update the price of the
  // items to exactly what was spent"): the same Supplies item when both say
  // which, else the same words (app.js sameMaterial: plain word matching, no
  // Claude). Each receipt line ticks one item -- a second line of the same
  // thing (two loads of topsoil) adds to what that item cost. `lines`:
  // [{name, sid, cents}]. Undo takes back only the ticks it made.
  function tickOrdered(list, lines, info) {
    const paid = {};
    lines.forEach(l => {
      const fits = it => l.sid && it.supplyId ? it.supplyId === l.sid : sameMaterial(it.name, l.name);
      // A line marked not bought (app.js orderNotBought) was bought after
      // all -- but another line of the same thing still to order comes first.
      const ks = list.map((it, k) => k).filter(k => !list[k].ordered && fits(list[k]))
        .sort((a, b) => (list[a].notBought ? 1 : 0) - (list[b].notBought ? 1 : 0) || a - b);
      if (!ks.length) return;
      const k = ks.find(x => !(x in paid));
      const at = k === undefined ? ks[0] : k;
      paid[at] = (paid[at] || 0) + (Number(l.cents) || 0);
    });
    // A "didn't buy it" the receipt took off is kept beside the tick, so an
    // Undo puts it back as it was.
    return list.map((it, k) => k in paid
      ? Object.assign({}, it, { ordered: true, orderNo: info.orderNo, orderedFrom: info.vendor,
        orderReceiptId: info.rid, orderSplitId: info.sid, paidCents: paid[k], notBought: null,
        notBoughtWas: it.notBought || null })
      : it);
  }
  function untickOrdered(list, sid) {
    return list.map(it => it.orderSplitId === sid
      ? Object.assign({}, it, { ordered: false, orderNo: null, orderedFrom: null, orderReceiptId: null, orderSplitId: null,
        paidCents: null, notBought: it.notBoughtWas || null, notBoughtWas: null })
      : it);
  }
  // Which Supplies item a receipt line is (its supplier's item number, or its
  // name), or ''.
  function supplyOf(r, l) {
    const S = window.YDSupplies;
    const it = S && S.findSupply ? S.findSupply(r.vendor, l.itemNo, l.name) : null;
    return (it && it.id) || '';
  }

  // ------------------------------------------------------------ actions

  window.rcTick = function (rid, i, on) {
    const r = receipts[rid];
    if (!r) return;
    if (!ticked[rid]) ticked[rid] = new Set(freeLines(r));
    if (on) ticked[rid].add(i); else ticked[rid].delete(i);
    redraw();
  };

  window.rcPickJob = function (rid, jobId) {
    chosen[rid] = jobId;
  };

  window.rcSplit = function (rid, on) {
    if (on) splitting[rid] = true; else { delete splitting[rid]; delete ticked[rid]; }
    redraw(true);
  };
  window.rcDest = function (rid, to) {
    if (!DEST_NAME[to]) return;
    dest[rid] = to;
    redraw(true);
    // Set aside asks for its note at once.
    if (to === 'aside') { const box = el('rcWhy_' + rid); if (box) box.focus(); }
  };
  window.rcPickGear = function (rid, id) { chosenGear[rid] = id; };
  window.rcPickSub = function (rid, id) { chosenSub[rid] = id; };
  // Kept as it is typed, so a redraw (a receipt arriving) never loses it.
  window.rcWhyTyped = function (rid, text) { asideWhy[rid] = text; };

  // The ticked lines (all of them, when not split up) and their share of
  // the sales tax: by value, the last share taking whatever cent is left so
  // the shares add up to the receipt exactly.
  function portion(rid, r) {
    // A receipt with no lines at all (the email gave no total either) goes
    // whole: the old "Something else…" list was the only way to move one.
    if (!(r.lines || []).length && !(r.splits || []).length) {
      return { free: [], idxs: [], lines: [], part: Math.max(0, (r.totalCents || 0) - (r.taxCents || 0)),
        tax: r.taxCents || 0, last: true };
    }
    const free = freeLines(r);
    const idxs = tickedLines(rid, r);
    if (!idxs.length) { showToast('Tick at least one line'); return null; }
    const lines = r.lines || [];
    const all = lines.reduce((s, l) => s + (l.cents || 0), 0);
    const part = idxs.reduce((s, i) => s + (lines[i].cents || 0), 0);
    const last = idxs.length === free.length;
    const taxSoFar = (r.splits || []).reduce((s, x) => s + (x.taxCents || 0), 0);
    const tax = last ? (r.taxCents || 0) - taxSoFar
      : (all ? Math.round((r.taxCents || 0) * part / all) : 0);
    return { free, idxs, lines, part, tax, last };
  }

  // ------------------------------------- dividing a receipt by its lines
  //
  // Jonah, 9 Nov 2026: "claude should be learning so it can start doing more
  // itself. i want claude to learn how to divide items on receipts. like any
  // receipts with food on them or drinks those items go into "crew amenity"
  // or whatever automatically." Plain code, no Claude call (code over
  // Claude): when a receipt is filed anywhere for the business (a job, a
  // vehicle, the shop...), its food and drink lines go to Crew amenities on
  // their own first (a gas station's snacks off the fuel, a Menards
  // receipt's water off the job), and the rest goes where it was going.
  //
  // It learns from him, in settings/receiptLearn.lines {key: {to, n, at, by,
  // name}}, a line's words with sizes and numbers off (lineKey):
  //  - lines he ticks and files to Crew amenities are food from then on (a
  //    whole receipt filed there by hand teaches its lines once it's twice);
  //  - a line the words call food that he ticks onto a job (or anywhere
  //    else), or takes back off Crew amenities with Undo, is never split off
  //    again ('keep');
  //  - lines he divides off a receipt by hand to the shop, the office, the
  //    property, the LLC, equipment, its upkeep or marketing go there by
  //    themselves once he has done the same twice (LEARN_TWICE) -- so one
  //    odd pick is never repeated on every receipt after.
  // Never on a household's receipt (groceries stay Personal), a trip's
  // (a meal away is Travel), a subcontractor's bill or a loan payment; and
  // never when he ticks the lines himself: what he picks is what goes.
  // The server divides a receipt it files itself (rock salt under Snow,
  // say) the same way: FOOD, NOT_FOOD, lineKey, lineOff, NO_DIVIDING,
  // LEARN_PLACES and LEARN_TWICE are copied in functions/receipts.py --
  // KEEP THE SAME.
  const FOOD = /\b(coffee|espresso|latte|cappuccino|tea|lemonade|juice|soda|pop|cola|coke|pepsi|sprite|mtn dew|mountain dew|dr\.? ?pepper|gatorade|powerade|body ?armor|propel|vitamin ?water|red ?bull|monster|rockstar|celsius|5[- ]?hour|energy drinks?|sports drinks?|water|smartwater|dasani|aquafina|milk|chips|doritos|cheetos|fritos|takis|lay'?s|pringles|oreos?|roller grill|cheese sticks?|pretzels?|popcorn|candy|snickers|reese'?s|m ?& ?m'?s|skittles|twix|kit ?kat|gum|jerky|slim ?jim|beef sticks?|meat sticks?|granola|protein bars?|clif bars?|sandwich(es)?|burgers?|pizza|tacos?|burritos?|hot ?dogs?|donuts?|doughnuts?|glazers?|muffins?|cookies?|bagels?|breakfast|lunch|dinner|meals?|snacks?|fries|nuggets|bananas?|fruit|trail mix|peanuts|cashews|sunflower seeds|ice|string cheese|yogurt|food)\b/i;
  // Words that make a line something else, whatever food word is in it:
  // grass seed, ice melt, a water heater, plant food, wood chips, bone meal,
  // a pizza oven for an outdoor kitchen, ice-and-water shield...
  const NOT_FOOD = /\b((grass|lawn|bird|wildflower|vegetable|garden|clover|rye|fescue|bluegrass)\s+seeds?|seed|ice ?melt\w*|melter|services?|utilit(y|ies)|bills?|fees?|barrels?|soda ash|baking soda|monster truck|scraper|chopper|shield|membrane|underlayment|heater|\w*proof\w*|softener|filters?|hose|sprayer|watering|plant|dog food|dog treats?|pet food|cat food|cat litter|fish food|fertili[sz]er|drain\w*|pipe|line|main|valve|meter|timer|feature|based|resist\w*|repell\w*|sealer|deer|weed\w*|pump|tank|wire|paint|trees?|shrubs?|bush(es)?|pop[- ]?ups?|emitters?|rivets?|amazon prime|membership|oven|peel|(?<!roller )grill|smoker|griddle|rotisserie|(wood|stone|limestone|lime|rock|clear|marble|granite|bark|cedar|rubber|mulch|trap|pea|lava|dyed|decorative|colored|playground|red|white|black|brown)\s+chips?|(bone|blood|feather|kelp|gluten|corn|fish)\s+meal)\b/i;
  const LEARN_PLACES = ['amenity', 'shop', 'office', 'property', 'llc', 'equipment', 'upkeep', 'marketing'];
  const LEARN_TWICE = 2;
  // Where the rest of a receipt can go without its lines being divided.
  const NO_DIVIDING = ['personal', 'travel', 'sub', 'loan', 'card', 'aside'];
  let learnedLines = {};
  let learnedAt = 0, learnedAsk = null;
  // Read at most every 2 minutes (what another device learned reaches this
  // one that soon); a sort by itself waits for it (autoSort), so a line he
  // said to leave alone is never split off just after launch.
  function readLearned() {
    if (Date.now() - learnedAt < 2 * 60 * 1000 || !window.YDDb || !sorts()) return learnedAsk || Promise.resolve();
    learnedAt = Date.now();
    learnedAsk = Promise.resolve(window.YDDb.get('settings', LEARN_DOC)).then(d => {
      if (d && d.lines && typeof d.lines === 'object') learnedLines = Object.assign({}, d.lines, pendingLearned);
    }).catch(() => { learnedAt = 0; });
    return learnedAsk;
  }
  const pendingLearned = {};
  // A line's words, without sizes, counts, prices or numbers: "RED BULL
  // 16OZ 4PK" and "Red Bull 12 oz" are the same thing to learn.
  function lineKey(name) {
    return String(name || '').toLowerCase()
      .replace(/\d+([./]\d+)?\s*(oz|fl|ct|pk|pack|lbs?|ml|l|gal|in|ft|qt|pt|ea|each|count|x)?\b/g, ' ')
      .replace(/[^a-z& ]+/g, ' ').split(/\s+/).filter(w => w.length > 1).slice(0, 6).join(' ').slice(0, 60);
  }
  // Where one line goes by itself, or '' to stay with the receipt: what he
  // taught first, then Claude's read of the line as food or drink (`food`,
  // on receipts read from 27 Nov 2026: a gas station's "FTN DRK 32OZ" or
  // "HOT SPOT" that no word list knows), then the words. KEEP THE SAME as
  // functions/receipts.py line_off, which divides the receipts the server
  // files itself.
  function lineOff(l) {
    const name = String((l && l.name) || '');
    const k = learnedLines[lineKey(name)];
    if (k && k.to === 'keep') return '';
    if (k && LEARN_PLACES.indexOf(k.to) !== -1 && ((k.to === 'amenity' && k.hand) || (k.n || 0) >= LEARN_TWICE)) return k.to;
    if (l && l.food === true) return 'amenity';
    return FOOD.test(name) && !NOT_FOOD.test(name) ? 'amenity' : '';
  }
  // The one place every free line goes by itself, or ''.
  function allLinesOff(r) {
    readLearned();
    const lines = r.lines || [], free = freeLines(r);
    if (!free.length || r.kind === 'travel') return '';
    const to = lineOff(lines[free[0]]);
    return to && free.every(i => lineOff(lines[i]) === to) ? to : '';
  }
  // The lines that go elsewhere by themselves, split off before the rest is
  // filed to `to`. Hands back the receipt with those splits on it (written
  // with the caller's own write), the words for its toast, and `none` when
  // nothing is left for `to`.
  // `only`: just the lines that go to that one place (foodSweep).
  function splitOff(rid, r, to, auto, only) {
    const same = { r: r, said: '', none: false };
    if (NO_DIVIDING.indexOf(to) !== -1 || r.whose === 'personal' || r.kind === 'travel') return same;
    if (splitting[rid] && ticked[rid] && ticked[rid].size) return same;
    const lines = r.lines || [], free = freeLines(r);
    if (!free.length) return same;
    readLearned();
    const groups = {};
    free.forEach(i => {
      const p = lineOff(lines[i]);
      if (p && p !== to && (!only || p === only)) (groups[p] = groups[p] || []).push(i);
    });
    const places = Object.keys(groups);
    if (!places.length) return same;
    const moving = places.reduce((n, p) => n + groups[p].length, 0);
    const none = moving === free.length;
    // Nothing would be left for where he picked by hand: his pick stands.
    if (none && !auto && dest[rid] === to) return same;
    const all = lines.reduce((s, l) => s + (l.cents || 0), 0);
    const taxSoFar = (r.splits || []).reduce((s, x) => s + (x.taxCents || 0), 0);
    let taxGiven = 0;
    const at = new Date().toISOString(), by = (me() || {}).uid || '';
    const added = places.map((p, n) => {
      const idxs = groups[p];
      const part = idxs.reduce((s, i) => s + (lines[i].cents || 0), 0);
      // By value; the last share takes the cent left when nothing stays.
      const tax = none && n === places.length - 1 ? (r.taxCents || 0) - taxSoFar - taxGiven
        : (all ? Math.round((r.taxCents || 0) * part / all) : 0);
      taxGiven += tax;
      return { id: 'sp' + Date.now().toString(36) + uid() + n, to: p, lines: idxs, cents: part, taxCents: tax,
        at, by, auto: true, byRule: 'lines', name: DEST_NAME[p] };
    });
    const said = added.map(s => s.lines.length + (s.to === 'amenity' ? ' food & drink line' : ' line') +
      (s.lines.length === 1 ? '' : 's') + ' (' + money(s.cents + s.taxCents) + ') → ' + s.name).join(' · ');
    return { r: Object.assign({}, r, { splits: (r.splits || []).concat(added) }), said, none };
  }
  // ---- food off a receipt still waiting to be sorted
  //
  // Jonah, 23 Dec 2026: "receipts sorter should be able to auto sort any food
  // items on receipts to crew amenities". The food only came off when a
  // receipt was filed (splitOff), so one waiting in To sort kept it, and one
  // of nothing but food still waited for a tap. Now the food goes by itself:
  // the rest stays to sort, and a receipt of only food is filed.
  //
  // Left alone: a household's receipt and the places never divided; bills
  // (a water bill is no drink), and orders a later email may still fill in
  // (receipts.py _save does that only while nothing is sorted); one on its
  // way somewhere by itself (autoSort divides it there); one with his note
  // on it; one he is working on; one he took back (rcUndo); one that may be
  // in twice, or whose lines don't make its total; and the year's pull.
  const FOOD_SETTLE_MS = 3 * 60 * 1000;   // the server may still be placing it
  const FOOD_NOT_DOCS = ['invoice', 'order_confirmation', 'shipping_notice', 'ready_for_pickup', 'person_payment'];
  const FOOD_NOT_KINDS = ['travel', 'loan_payment', 'card_payment', 'utilities_and_phone', 'office_and_software',
    'insurance', 'company', 'marketing'];
  function maybeTwin(rid, r) {
    const day = d => Date.parse(String(d || '').slice(0, 10) + 'T12:00:00Z');
    const word = v => String(v || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] || '';
    return Object.keys(receipts).some(id => {
      const x = receipts[id];
      return id !== rid && x && !notReceiptNow(x) && x.totalCents === r.totalCents && word(x.vendor) === word(r.vendor) &&
        !(Math.abs(day(x.date) - day(r.date)) > 3 * 864e5);
    });
  }
  function foodWaits(rid, r) {
    if (!r || r.pulled || r.unread || !toSortNow(r) || (r.splits || []).length || !(r.lines || []).length) return false;
    if (r.whose === 'personal' || FOOD_NOT_DOCS.indexOf(r.docType) !== -1 || FOOD_NOT_KINDS.indexOf(r.kind) !== -1) return false;
    if (r.auto && (r.auto.state === 'ready' || r.auto.state === 'adding')) return false;
    if (r.sentFor && NO_DIVIDING.indexOf(r.sentFor.to) !== -1) return false;
    if ((r.statusChange || {}).handBack || (r.note && r.note.text)) return false;
    if (subsBill(r) || (window.YDMonthlyBills && YDMonthlyBills.placeFor && YDMonthlyBills.placeFor(r))) return false;
    const sum = r.lines.reduce((t, l) => t + (l.cents || 0), 0) + (r.taxCents || 0);
    if (!(r.totalCents > 0) || Math.abs(sum - r.totalCents) > 2 || maybeTwin(rid, r)) return false;
    return r.lines.some(l => lineOff(l) === 'amenity');
  }
  const handsOn = rid => !!(leaving[rid] || splitting[rid] || ticked[rid] || dest[rid] || chosen[rid] != null);
  const foodTried = {};       // refused by the server: not asked again this visit
  let foodTimer = 0, foodBusy = false;
  function foodSoon(ms) { clearTimeout(foodTimer); foodTimer = setTimeout(foodSweep, ms || 4000); }
  async function foodSweep() {
    if (foodBusy) { foodSoon(); return; }
    if (!sorts() || !loaded || !window.YDDb || !window.YDDb.transact || navigator.onLine === false) return;
    foodBusy = true;
    try {
      // What he said to leave alone must be known first (readLearned).
      await readLearned();
      if (!learnedAt) return;
      const said = [];
      let wait = 0;
      for (const rid of Object.keys(receipts)) {
        if (foodTried[rid] || handsOn(rid) || !foodWaits(rid, receipts[rid])) continue;
        const age = Date.now() - Date.parse(receipts[rid].createdAt || 0);
        if (age < FOOD_SETTLE_MS) { wait = Math.max(wait, FOOD_SETTLE_MS - age); continue; }
        let patch = null, off = null;
        try {
          // On the receipt as the server has it: two devices, or someone
          // sorting it this minute, never both write it.
          await window.YDDb.transact([['receipts', rid]], ([d]) => {
            patch = off = null;
            if (!d || handsOn(rid) || !foodWaits(rid, d)) return [null];
            off = splitOff(rid, d, '', true, 'amenity');
            if (!off.said) return [null];
            patch = { splits: off.r.splits, status: off.none ? 'done' : 'new',
              updatedAt: new Date().toISOString(), updatedBy: (me() || {}).uid || '' };
            return [patch];
          });
        } catch (e) {
          if (e && e.code === 'permission-denied') foodTried[rid] = true;
          console.warn('[receipts] food not split off:', (e && e.code) || e);
          continue;
        }
        // Signed out, or deleted, meanwhile: the server has it.
        const was = receipts[rid];
        if (!patch || !was) continue;
        receipts[rid] = Object.assign({}, was, patch);
        // Who moved it, in a write of its own (write, above).
        if (off.none) write(rid, { statusChange: window.YDStages.stamp('done', BY_ITSELF) });
        said.push((was.vendor || 'Receipt') + ': ' + off.said);
      }
      if (said.length) {
        showToast('🧾 ' + (said.length === 1 ? said[0] : 'Food & drinks off ' + said.length + ' receipts → Crew amenities'), 5000);
        redraw(true);
      }
      if (wait) foodSoon(wait + 1000);
    } finally { foodBusy = false; }
  }
  // Every line went elsewhere by itself: the receipt is done with that.
  function finishSplitOff(rid, r, off, auto) {
    const patch = moved(receipts[rid] || r, Object.assign({ splits: off.r.splits, status: 'done' }, auto ? { auto } : {}),
      auto ? BY_ITSELF : null);
    receipts[rid] = Object.assign({}, off.r, patch);
    delete ticked[rid]; delete chosen[rid];
    write(rid, Object.assign({}, patch));
    showToast('🧾 ' + (r.vendor || 'Receipt') + ': ' + off.said, 5000);
    redraw(true);
    return [];
  }
  // What he did by hand, kept for next time. `hand`: the lines he ticked
  // himself (null when he filed the whole receipt).
  function learnLines(r, idxs, to, hand) {
    const lines = r.lines || [], put = {};
    const at = new Date().toISOString(), by = (me() || {}).uid || '';
    idxs.forEach(i => {
      const l = lines[i], key = l && lineKey(l.name);
      if (!key) return;
      const was = learnedLines[key];
      let rec = null;
      if (to === 'amenity') rec = { to: 'amenity', n: was && was.to === 'amenity' ? (was.n || 1) + 1 : 1, hand: !!hand || !!(was && was.to === 'amenity' && was.hand) };
      else if (hand && LEARN_PLACES.indexOf(to) !== -1) rec = { to, n: was && was.to === to ? (was.n || 1) + 1 : 1 };
      else if (hand && lineOff(l)) rec = { to: 'keep', n: 1 };
      if (rec) put[key] = Object.assign(rec, { at, by, name: String(l.name || '').slice(0, 80) });
    });
    saveLearned(put, at);
  }
  // Lines taken back off Crew amenities with Undo: the ones that went there
  // by their words or by what it learned are kept with the receipt from
  // now on (a wrong pick of his own is undone the same way).
  function unlearnAmenity(r, idxs) {
    const lines = r.lines || [], put = {};
    const at = new Date().toISOString(), by = (me() || {}).uid || '';
    idxs.forEach(i => {
      const l = lines[i], key = l && lineKey(l.name);
      if (key && lineOff(l) === 'amenity') put[key] = { to: 'keep', n: 1, at, by, name: String(l.name || '').slice(0, 80) };
    });
    saveLearned(put, at);
  }
  function saveLearned(put, at) {
    if (!Object.keys(put).length) return;
    Object.assign(learnedLines, put); Object.assign(pendingLearned, put);
    Promise.resolve(window.YDDb.put('settings', LEARN_DOC, { lines: put, updatedAt: at }))
      .then(() => { Object.keys(put).forEach(k => { delete pendingLearned[k]; }); })
      .catch(e => console.warn('[receipts] how a receipt was divided not yet on the server:', (e && e.code) || e));
  }

  // A vehicle, the shop, the office, the property, a subcontractor or
  // Personal: kept on the receipt, nothing changes on a job. The vehicle's
  // own page lists what was sorted to it (equipment.js receiptsHtml).
  // `given`: where a photo was sent in for (autoSort), instead of what is
  // picked on the card; `auto`: what to note on the receipt then.
  // `whole`: never divided by its lines (a monthly bill: a water utility's
  // "Water service" is not a drink).
  function assignElsewhere(rid, r, to, given, auto, whole) {
    let target = given || null;
    if (target) {
      // Already said.
    } else if (to === 'vehicle') {
      const id = chosenGear[rid];
      const g = id && gearList().find(x => x.id === id);
      if (!g) { showToast('Pick the vehicle first'); return false; }
      target = { equipmentId: g.id, name: g.name || 'Vehicle' };
      // A service on a vehicle: what the odometer said goes with it.
      if (odoAsked(r) && milesVehicle(g.id)) {
        const said = odoDraft['new_' + rid];
        const n = readOdo(said);
        const stamp = { odometerAt: new Date().toISOString(), odometerBy: (me() || {}).uid || '' };
        if (said === SKIP_ODO) Object.assign(target, { odometerSkip: true }, stamp);
        else if (n == null) {
          showToast('Type what the odometer said at the service — or tap Not a service');
          const b = el('rcOdoNew_' + rid); if (b) b.focus();
          return false;
        } else Object.assign(target, { odometer: n }, stamp);
      }
    } else if (to === 'sub') {
      // One set up under Subcontractors (subs.js reads its bills by subId),
      // else by the store's name -- an admin has no list, and subs.js still
      // finds theirs by name.
      const id = chosenSub[rid] != null ? chosenSub[rid] : ((subMatch(r) || {}).id || '');
      const s = id && subsKnown().find(x => x.id === id);
      target = s ? { subId: s.id, name: s.name || r.vendor || 'Subcontractor' }
        : { name: (r.vendor || '').trim() || 'Subcontractor' };
    } else if (to === 'loan') {
      // By the lender's name, so the truck's loan and the machine's are told
      // apart in the list.
      target = { name: (r.vendor || '').trim() || DEST_NAME.loan };
    } else {
      target = { name: DEST_NAME[to] };
    }
    const hand = !auto && splitting[rid] && ticked[rid] && ticked[rid].size ? true : null;
    const off = whole ? { r: r, said: '', none: false } : splitOff(rid, r, to, auto);
    r = off.r;
    if (off.none) return !!finishSplitOff(rid, r, off, auto);
    const p = portion(rid, r);
    if (!p) { if (target.odometerSkip) delete odoDraft['new_' + rid]; return false; }
    if (!auto) learnLines(r, p.idxs, to, hand);
    // The reading to the truck's miles, once, as the line is made.
    let odoRes = '';
    if (to === 'vehicle' && target.odometer != null) {
      odoRes = truckMiles(target.equipmentId, target.odometer);
      if (odoRes) target = Object.assign({}, target, { odometerToTruck: odoRes });
    }
    const splits = (r.splits || []).concat([Object.assign({
      id: 'sp' + Date.now().toString(36) + uid(), to: to, lines: p.idxs, cents: p.part, taxCents: p.tax,
      at: new Date().toISOString(), by: (me() || {}).uid || '',
    }, auto ? { auto: true } : {}, target)]);
    const status = p.last ? 'done' : (r.status === 'skipped' ? 'skipped' : 'new');
    const patch = moved(r, Object.assign({ splits, status }, auto ? { auto } : {}), auto ? BY_ITSELF : null);
    receipts[rid] = Object.assign({}, r, patch);
    delete ticked[rid];
    write(rid, Object.assign({}, patch));
    let odoSaid = '';
    if (to === 'vehicle' && (target.odometer != null || target.odometerSkip)) {
      delete odoDraft['new_' + rid];
      if (target.odometer != null) odoSaid = ' · ' + fmtMiles(target.odometer) + ' miles' + truckWords(odoRes);
    }
    showToast((auto ? '🧾 ' + (r.vendor || 'Receipt') + ' ' : '') + money(p.part + p.tax) + ' → ' + target.name +
      (auto ? ' (sent in for it)' : '') + odoSaid + (off.said ? ' · ' + off.said : ''), off.said || odoSaid ? 5000 : undefined);
    redraw(true);
    return true;
  }

  window.rcAssign = function (rid) {
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    const r = receipts[rid];
    if (!r) return;
    const to = dest[rid] || defaultDest(r);
    if (to === 'aside') { setAside(rid, r); return; }
    if (to !== 'job') { assignElsewhere(rid, r, to); return; }
    const jobId = startJob(rid, r);
    if (!jobId) { showToast('Pick the job first'); return; }
    addToJob(rid, r, jobId, null);
  };

  // The lines (the ticked ones, else all that are left) and their tax onto
  // a job's materials. The button above and a photo sent in for the job
  // (autoSort, `auto` = what to note on the receipt) both come here, so a
  // line added by itself is exactly the line the button would have added.
  // Returns the lines' indexes, or null when nothing was added.
  // The lines typed by hand that the rows a receipt is adding repeat: one to
  // the cent what they all come to, else one to the cent a row of them with a
  // word in common, each row taking off one typed line at most (two typed
  // loads of the same topsoil are two loads, and one receipt line is one of
  // them). Close in date, and never one he said is real (doubles.js).
  // Returns `off`, those typed lines, and `rows`, the rows to add, each marked
  // with the typed line it took off (twinOffWhole on all of them when it was
  // the whole, else twinOffLine on the row it repeated): with its twin gone,
  // the receipt must never be read as another typed line's repeat (doubles.js).
  function typedRepeats(list, add, date) {
    const c = v => Math.round((parseFloat(v) || 0) * 100);
    const days = (a, b) => Math.abs(Math.round((new Date(String(a).slice(0, 10) + 'T12:00:00') - new Date(String(b).slice(0, 10) + 'T12:00:00')) / 864e5));
    const typed = (list || []).filter(m => m && !m.receiptId && !m.notDouble && c(m.price) > 0);
    const total = add.reduce((t, a) => t + c(a.price), 0);
    const whole = typed.find(m => c(m.price) === total && days(m.date, date) <= 14);
    if (whole) return { off: [whole], rows: add.map(a => Object.assign({}, a, { twinOffWhole: whole.id || 'typed' })) };
    const words = s => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
    const rows = add.map(a => Object.assign({}, a)), off = [];
    typed.forEach(m => {
      if (days(m.date, date) > 7) return;
      const a = rows.find(x => !x.twinOffLine && c(x.price) === c(m.price) && words(x.item).some(w => words(m.item).indexOf(w) !== -1));
      if (a) { a.twinOffLine = m.id || 'typed'; off.push(m); }
    });
    return { off, rows };
  }
  function addToJob(rid, r, jobId, auto) {
    const hand = !auto && splitting[rid] && ticked[rid] && ticked[rid].size ? true : null;
    const off = splitOff(rid, r, 'job', auto);
    r = off.r;
    if (off.none) return finishSplitOff(rid, r, off, auto);
    const p = portion(rid, r);
    if (!p) return null;
    if (!auto) learnLines(r, p.idxs, 'job', hand);
    const { idxs, lines, part, tax, last } = p;

    const sid = 'sp' + Date.now().toString(36) + uid();
    const from = (r.vendor || 'Receipt') + (r.orderNo ? ' #' + r.orderNo : '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : localYMD();
    // Every detail the receipt has goes with the line: the order, the
    // supplier's item number, the unit price, and the email it came from.
    const more = { vendor: r.vendor || '', orderNo: r.orderNo || '', link: r.link || '',
      receiptId: rid, splitId: sid };
    const add = idxs.map(i => {
      const l = lines[i];
      return Object.assign({ id: uid(), item: l.name || 'Item', date, location: from,
        price: ((l.cents || 0) / 100).toFixed(2), qty: l.qty ? String(l.qty) : '', unit: l.unit || '',
        itemNo: l.itemNo || '', unitPrice: l.unitCents ? (l.unitCents / 100).toFixed(2) : '' }, more);
    });
    if (!idxs.length && part) add.push(Object.assign({ id: uid(), item: r.summary || r.vendor || 'Purchase', date,
      location: from, price: (part / 100).toFixed(2), qty: '', unit: '', itemNo: '', unitPrice: '' }, more));
    if (tax) add.push(Object.assign({ id: uid(), item: 'Sales tax', date, location: from,
      price: (tax / 100).toFixed(2), qty: '', unit: '', itemNo: '', unitPrice: '' }, more));

    let ticks = 0, typedOff = [];
    const job = changeJob(jobId, list => {
      // A line he typed for this same order comes off: the receipt says it
      // better, and both left on would count the cost twice (doubles.js).
      const rep = typedRepeats(list, add, date);
      typedOff = rep.off;
      const off = new Set(typedOff.map(m => m.id));
      return list.filter(m => !off.has(m.id)).concat(rep.rows);
    }, list => {
      const out = tickOrdered(list, idxs.map(i => ({ name: lines[i].name, sid: supplyOf(r, lines[i]), cents: lines[i].cents })),
        { orderNo: r.orderNo || '', vendor: r.vendor || '', rid, sid });
      ticks = out.filter((it, i) => it !== list[i]).length;
      return out;
    });
    if (!job) return null;
    // A product on these lines that Supplies doesn't have goes in now, so
    // the price check below and the next estimate both find it. The lines are
    // on the job by here: nothing in this may stop the receipt being marked,
    // or a second try would put them on again.
    const S = window.YDSupplies;
    let isNew = [];
    try {
      if (S && S.boughtOnJob) isNew = S.boughtOnJob(r.vendor, idxs.map(i => lines[i]), { orderNo: r.orderNo, date });
    } catch (e) { console.warn('[receipts] new items not added to Supplies:', (e && e.code) || e); }
    const newWords = isNew.length === 1 ? String(isNew[0]).slice(0, 60) + ' added to Supplies'
      : isNew.length ? isNew.length + ' new items added to Supplies' : '';
    const splits = (r.splits || []).concat([Object.assign({
      id: sid, to: 'job', jobId, jobName: (job.customerName || '').trim() || 'Untitled job',
      est: String(job.estimateNumber || '').trim(), lines: idxs, cents: part, taxCents: tax,
      at: new Date().toISOString(), by: (me() || {}).uid || '',
    }, auto ? { auto: true } : {}, typedOff.length ? { typedOff: typedOff } : {})]);
    const status = last ? 'done' : (r.status === 'skipped' ? 'skipped' : 'new');
    const patch = moved(r, Object.assign({ splits, status }, auto ? { auto } : {}), auto ? BY_ITSELF : null);
    // Shown at once rather than when the server echoes it back.
    receipts[rid] = Object.assign({}, r, patch);
    delete ticked[rid]; delete chosen[rid];
    write(rid, Object.assign({}, patch));
    showToast((auto ? '🧾 ' + (r.vendor || 'Receipt') + ': ' : '') +
      add.length + ' line' + (add.length === 1 ? '' : 's') + ' (' + money(part + tax) + ') added to ' +
      splits[splits.length - 1].jobName + (auto ? ' — ' + (auto.said || 'sent in for it') : '') +
      (ticks ? ' · ' + ticks + ' ticked on Materials to Order' : '') +
      (typedOff.length ? ' · the typed line it repeats came off' : '') +
      (off.said ? ' · ' + off.said : '') +
      (newWords ? ' · ' + newWords : ''), auto || newWords || off.said ? 5000 : undefined);
    redraw(true);
    // After the toast has had its moment (its own words would replace it):
    // any price that is not the price list's, to Supplies → Prices to check.
    // Here so a receipt that sorted itself gets the check too.
    setTimeout(() => checkPrices(rid, r, idxs, splits[splits.length - 1].jobName), newWords ? 5200 : 400);
    return idxs;
  }

  // ------------------------------------------- a photo sent in for a job
  //
  // A receipt photo sent from a job (or by someone clocked into one) whose
  // read the server found clean -- every line with a quantity and a price,
  // the lines and tax making the total, nothing like it already in -- comes
  // with auto.state 'ready' (functions/receipts.py). The first device that
  // sorts receipts and sees it puts it on the job through addToJob above,
  // the same as pressing Add to job: its Costs get every line and the tax,
  // and ⋯ → Undo takes it back off. Anything the server was unsure of is
  // 'needs', with why, and waits in To sort for a person.
  //
  // Two of Jonah's devices may see it at once: it is claimed first, in one
  // step on the server (YDDb.transact), so only one of them adds it. A
  // transaction needs signal; with none, it waits for the next look.
  //
  // A note gone through at the end of the week (functions/receiptnotes.py)
  // comes the same way, `sentFor.from` 'note', with the receipt's `lines`
  // for the job: only those go on it, and what the note filed elsewhere
  // (its other lines, already split off on the server) stays as it is.
  // receipt id -> the `auto.at` of the ask this device is on (or has done).
  // Kept by that stamp, not just "done it": a later note pass asks again
  // with a new one, and must be taken up without a reload.
  const autoBusy = {};
  const autoStamp = r => String((r && r.auto && r.auto.at) || '-');
  const noteLines = r => !!(r && r.sentFor && r.sentFor.from === 'note' && Array.isArray(r.sentFor.lines));
  const autoReady = r => !!(r && toSortNow(r) && (!(r.splits || []).length || noteLines(r)) && r.auto && r.auto.state === 'ready');
  function autoSoon() {
    if (!sorts() || !loaded || !window.YDDb || !window.YDDb.transact) return;
    Object.keys(receipts).forEach(id => {
      if (autoReady(receipts[id]) && autoBusy[id] !== autoStamp(receipts[id]) && !leaving[id]) autoSort(id);
    });
  }
  async function autoSort(rid) {
    const r = receipts[rid];
    const f = (r && r.sentFor) || {};
    // The job reaches this device on its own; until then, the next look.
    if (f.to === 'job' && !readJobBlob(f.jobId)) return;
    if (navigator.onLine === false) return;
    autoBusy[rid] = autoStamp(r);
    try { await readLearned(); } catch (e) { /* the words alone, then */ }
    const uidNow = (me() || {}).uid || '', at = new Date().toISOString();
    let claimed = false;
    try {
      await window.YDDb.transact([['receipts', rid]], ([d]) => {
        claimed = autoReady(d);
        return [claimed ? { auto: Object.assign({}, d.auto, { state: 'adding', by: uidNow, at }) } : null];
      });
    } catch (e) {
      // No signal after all: looked at again later. Refused outright: not
      // asked again and again this visit -- a person sorts it.
      if (!(e && e.code === 'permission-denied')) delete autoBusy[rid];
      return;
    }
    if (!claimed) return;
    const byNote = noteLines(receipts[rid] || r);
    const fresh = byNote ? Object.assign({}, receipts[rid] || r)
      : Object.assign({}, receipts[rid] || r, { splits: [], status: 'new' });
    // Every line, whatever was ticked on this screen meanwhile -- or, from a
    // note, the lines it named that are still free.
    delete ticked[rid]; delete splitting[rid];
    if (byNote && (fresh.lines || []).length) {
      const free = freeLines(fresh);
      ticked[rid] = new Set(f.lines.filter(i => free.indexOf(i) !== -1));
      splitting[rid] = true;
    }
    const done = { state: 'done', why: '', by: uidNow, at: new Date().toISOString() };
    let ok;
    if (byNote && ticked[rid] && !ticked[rid].size) ok = false;
    else if (f.to === 'job') ok = !!addToJob(rid, fresh, f.jobId, done);
    else if (f.to && f.to !== 'job' && DEST_NAME[f.to] && f.to !== 'aside') {
      // The odometer typed in when the photo was taken goes on with it.
      const odo = f.to === 'vehicle' ? readOdo(f.odometer) : null;
      // A subcontractor or a loan is told apart by the store's name
      // (assignElsewhere works it out); every other place by its own.
      ok = assignElsewhere(rid, fresh, f.to, f.to === 'vehicle'
        ? Object.assign({ equipmentId: f.equipmentId || '', name: f.name || 'Vehicle' },
            odo != null ? { odometer: odo, odometerAt: f.at || at, odometerBy: f.by || '' } : {})
        : f.to === 'sub' || f.to === 'loan' ? null : { name: f.name || DEST_NAME[f.to] }, done);
    }
    delete splitting[rid];
    if (!ok) {
      // Nothing ticked for a person to start from (the note's lines were all
      // filed already): they tick what they want themselves.
      delete ticked[rid];
      const auto = { state: 'needs', why: 'it could not be put on ' + (f.jobName || f.name || 'it') + ' by itself', by: uidNow, at };
      receipts[rid] = Object.assign({}, receipts[rid] || r, { auto });
      write(rid, { auto });
      redraw(true);
    }
  }
  // What the card says about a photo sent in for somewhere: where, by whom,
  // and -- when it is waiting for a person -- why.
  const STUCK_MS = 10 * 60 * 1000;
  function sentForHtml(r) {
    const f = r.sentFor, a = r.auto || {};
    if (!f || !toSortNow(r)) return '';
    // "Just take it": nowhere said, left to Job Hub.
    if (!f.to) {
      const by = f.byName ? esc(f.byName) + ' ' : '';
      return a.state === 'needs' && a.why ? '<div class="rc-needs"><b>Needs you:</b> ' + esc(a.why) +
        '<div class="rc-needs-for">Sent in' + (by ? ' by ' + by.trim() : '') + ' with “Just take it”</div></div>' : '';
    }
    const where = f.to === 'job' ? (f.jobName ? '<b>' + esc(f.jobName) + '</b>' : 'a job')
      : '<b>' + esc(f.name || DEST_NAME[f.to] || '') + '</b>';
    // Your note said where (functions/receiptnotes.py), not a photo.
    const who = f.from === 'note' ? 'Your note says it goes on ' : f.from === 'address' ? 'Delivered to ' : f.byName ? esc(f.byName) + ' sent it in for ' : 'Sent in for ';
    // Claimed by a device that then went quiet (closed mid-way): a person's.
    const stuck = a.state === 'adding' && Date.now() - new Date(a.at || 0).getTime() > STUCK_MS;
    if (a.state === 'ready' || (a.state === 'adding' && !stuck)) {
      return '<div class="rc-suggest">' + who + where + ' — adding it by itself…</div>';
    }
    if (a.state === 'needs' || stuck || (f.to && !a.state)) {
      return '<div class="rc-needs"><b>Needs you:</b> ' + esc(stuck ? 'it was being added on another device that stopped — check it' : (a.why || 'check it')) +
        '<div class="rc-needs-for">' + who + where + '</div></div>';
    }
    return '';
  }
  const needsYou = r => !!(r && toSortNow(r) && r.auto && (r.auto.state === 'needs' ||
    (r.auto.state === 'adding' && Date.now() - new Date(r.auto.at || 0).getTime() > STUCK_MS)));

  // ------------------------------------------------- the price list follows
  //
  // A line on a receipt that is one of our supplies (its supplier's item
  // number, or its name) and cost something different from the price list
  // goes to Prices to check (checkPrices, below) -- Jonah (6 Oct 2026): never
  // changed without him. What the estimates are priced from then stays what
  // he actually pays.
  const wordsOf = s => ' ' + String(s || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ')
    .map(w => /(x|ch|sh|ss)es$/.test(w) ? w.slice(0, -2) : /[^s]s$/.test(w) ? w.slice(0, -1) : w).join(' ') + ' ';
  const EACH = [' ', ' each ', ' ea ', ' unit ', ' piece ', ' pc '];
  function priceChanges(r, idxs) {
    const S = window.YDSupplies;
    if (!S || !S.findSupply || !ydCan('supplies', 'change')) return [];
    const cat = S.catalog();
    const year = /^\d{4}/.test(r.date || '') ? parseInt(r.date, 10) : new Date().getFullYear();
    const out = [], seen = {};
    idxs.forEach(i => {
      const l = (r.lines || [])[i] || {};
      const it = S.findSupply(r.vendor, l.itemNo, l.name);
      if (!it || seen[it.id]) return;
      const pr = cat.prices[it.id] || {};
      const qty = parseFloat(l.qty);
      const each = l.unitCents > 0 ? l.unitCents : (qty > 0 && l.cents > 0 ? Math.round(l.cents / qty) : null);
      if (!(each > 0) || each === pr.cents) return;
      // A unit on the receipt that isn't what the price is per (a pallet of
      // something priced by the sq ft) would put a nonsense price in.
      const per = String(pr.per || it.unit || '');
      const got = wordsOf(l.unit), want = wordsOf(per);
      const same = got === want || (EACH.indexOf(got) !== -1 && EACH.indexOf(want) !== -1);
      if (l.unit && !same) return;
      seen[it.id] = true;
      out.push({ id: it.id, name: it.name, from: typeof pr.cents === 'number' ? pr.cents : null, to: each,
                 per: per, year: year, unsure: !l.unit && EACH.indexOf(want) === -1 });
    });
    return out;
  }
  // A price on a receipt that is not the price list's goes to Supplies →
  // Prices to check, for a look before estimates use it (Jonah, 26 Oct 2026:
  // "when numbers dont line up they should be submitted for review so i can
  // ensure there wasnt a mistake made"). It was a question there and then,
  // which a year of old receipts would have asked a hundred times. It waits
  // on the item's own price (supplyPrices `check`, supplies.js); a newer
  // receipt's check is never replaced by an older one's.
  function checkPrices(rid, r, idxs, where) {
    const ch = priceChanges(r, idxs);
    if (!ch.length) return;
    const prices = window.YDSupplies.catalog().prices;
    let n = 0, failed = 0;
    ch.forEach(c => {
      const was = (prices[c.id] || {}).check;
      if (was && was.date && r.date && r.date < was.date) return;
      n++;
      Promise.resolve(window.YDDb.put('supplyPrices', c.id, { check: {
        cents: c.to, per: c.per || '', year: c.year, from: c.from, unsure: !!c.unsure, receiptId: rid,
        vendor: r.vendor || '', orderNo: r.orderNo || '', date: r.date || '', where: where || '', link: r.link || '',
        at: new Date().toISOString(), by: (me() || {}).uid || '',
      } })).catch(e => {
        if (!failed++) showToast(e && e.code === 'permission-denied' ? 'Price check not saved — not allowed' : 'Price check not on the server yet');
      });
    });
    if (n) showToast('💲 ' + n + ' price' + (n === 1 ? '' : 's') + ' on this receipt differ from the price list — Supplies → Prices to check', 5000);
  }

  window.rcUndo = async function (rid, sid) {
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    let r = receipts[rid];
    let s = r && (r.splits || []).find(x => x.id === sid);
    if (!s) return;
    const onJob = destOf(s) === 'job';
    if (!(await ydConfirm('', { title: 'Take these lines back off ' + (onJob ? s.jobName : s.name || DEST_NAME[destOf(s)]) + '?', ok: 'Take them off' }))) return;
    // The receipt as it is now -- it may have changed while the question was open.
    r = receipts[rid];
    s = r && (r.splits || []).find(x => x.id === sid);
    if (!s) return;
    // A job deleted since has nothing left to take back; nothing else was
    // ever written anywhere but the receipt.
    if (onJob && readJobBlob(s.jobId)) {
      // What it took off when it went on comes back with it (typedRepeats).
      if (!changeJob(s.jobId, list => list.filter(m => !(m.receiptId === rid && m.splitId === sid)).concat(s.typedOff || []),
        list => untickOrdered(list, sid))) return;
    }
    const splits = (r.splits || []).filter(x => x.id !== sid);
    const status = r.status === 'skipped' ? 'skipped' : 'new';
    const patch = moved(r, { splits, status });
    // Food and drinks taken back off Crew amenities: not food, from now on
    // (learnLines). Its lines are free again, to tick onto the job.
    if (destOf(s) === 'amenity') unlearnAmenity(r, s.lines || []);
    // Said on the stamp: a later email about it must not file it again
    // (receipts.py _put_back_by_hand). Stamped even when its status stays as
    // it was: the last of a part-sorted receipt coming off.
    if (status === 'new' && !splits.length) patch.statusChange = Object.assign(patch.statusChange || window.YDStages.stamp(status), { handBack: true });
    receipts[rid] = Object.assign({}, r, patch);
    write(rid, Object.assign({}, patch));
    redraw(true);
  };

  // Deleting a receipt only removes it from the hub: the email stays in Gmail,
  // and the server remembers it has read that email, so it never comes back.
  // Lines already put on a job stay on the job. The owner's alone (rules).
  const owner = () => !!(window.YDAuth && window.YDAuth.isOwner);
  function drop(ids) {
    ids.forEach(id => {
      delete receipts[id]; delete toSort[id]; delete recent[id]; delete older[id];
      delete ticked[id]; delete chosen[id]; delete splitting[id];
    });
    Promise.resolve(window.YDDb.removeMany(ids.map(id => ['receipts', id])))
      .catch(e => console.warn('[receipts] not deleted:', (e && e.code) || e));
    redraw(true);
  }
  // What went anywhere but a job -- a vehicle, the shop, the office, the
  // property, a subcontractor, Personal -- is kept on the receipt and
  // nowhere else (a vehicle's page, Subcontractors and the month totals
  // read it from here); so is a receipt set aside as overhead, as a
  // subcontractor's bill or as personal, before those were places.
  const HELD_HERE = PLACE_LIST.map(p => p.id).filter(id => id !== 'job');
  const legacyPlace = r => stageOf(r).legacy || '';
  function heldNames(r) {
    const legacy = legacyPlace(r);
    return (r.splits || []).filter(s => HELD_HERE.indexOf(destOf(s)) !== -1)
      .map(s => s.name || DEST_NAME[destOf(s)])
      .concat(legacy ? [legacy === 'sub' ? 'a subcontractor' : DEST_NAME[legacy]] : [])
      .filter((n, i, a) => a.indexOf(n) === i);
  }
  const heldHere = r => heldNames(r).length > 0;
  // Set aside: skipped, and not one of the old reasons that were really a
  // place (stages.js). It counts nowhere.
  const isAside = r => stageOf(r).id === 'aside';
  // What "Delete all set aside" may take: set aside, and holding nothing the
  // books need (a subcontractor's bill is never set aside now; an old one is
  // a place, above) -- nor anything personal, which is kept.
  const deletableAside = r => isAside(r) && !heldHere(r);

  // 🗑 Delete sits on every receipt (Jonah, 21 Oct 2026: "there should be a
  // delete button not just a set aside button"; it used to hide behind ⋯).
  // One tap, then a few seconds of Undo (app.js showUndo: "a quicker, kinder
  // answer to a slip than 'Are you sure?'"). Only the app's server can make
  // a receipt, so one deleted can never be put back by the app: nothing is
  // deleted until the Undo has run out -- until then it is only off the
  // screen (`leaving`). Closing the app in that time lets it go; signing out
  // keeps it. A receipt holding what went somewhere other than a job asks
  // first as well: that part lives nowhere else.
  const UNDO_MS = 8000;
  const leaving = {};         // receipt id -> true while its Undo is on screen
  let leavingBatch = null;    // { ids, timer } of the delete whose Undo is showing
  function flushLeaving() {
    const b = leavingBatch;
    if (!b) return;
    leavingBatch = null;
    clearTimeout(b.timer);
    const ids = b.ids.filter(id => leaving[id]);
    ids.forEach(id => { delete leaving[id]; });
    if (ids.length) drop(ids);
  }
  function forgetLeaving() {
    if (leavingBatch) clearTimeout(leavingBatch.timer);
    leavingBatch = null;
    Object.keys(leaving).forEach(id => { delete leaving[id]; });
  }
  function dropSoon(ids, say) {
    // A second delete replaces the first one's bar, and its Undo with it.
    flushLeaving();
    if (!ids.length) return;
    const b = { ids: ids.slice(), timer: null };
    ids.forEach(id => { leaving[id] = true; delete ticked[id]; delete chosen[id]; delete splitting[id]; });
    b.timer = setTimeout(() => { if (leavingBatch === b) flushLeaving(); }, UNDO_MS);
    leavingBatch = b;
    const back = () => {
      if (leavingBatch !== b) return;
      leavingBatch = null;
      clearTimeout(b.timer);
      b.ids.forEach(id => { delete leaving[id]; });
      redraw(true);
    };
    if (typeof showUndo === 'function') showUndo(say, back, UNDO_MS); else showToast(say);
    redraw(true);
  }
  window.addEventListener('pagehide', flushLeaving);

  window.rcDelete = async function (rid) {
    const r = receipts[rid];
    if (!r || !owner() || leaving[rid]) return;
    if (heldHere(r) && !(await ydConfirm('What went to ' + heldNames(r).join(', ') +
        ' is kept on this receipt and nowhere else, so it comes out of those totals. The email stays in Gmail.',
        { title: 'Delete this ' + (r.vendor || '') + ' receipt from the hub?', ok: 'Delete', danger: true }))) return;
    if (!receipts[rid] || leaving[rid]) return;
    const onJobs = (r.splits || []).some(s => destOf(s) === 'job');
    dropSoon([rid], '🗑 ' + (r.vendor || 'Receipt') + ' ' + money(r.totalCents) + ' deleted' +
      (onJobs ? ' — its lines stay on the jobs' : ''));
  };
  window.rcDeleteAside = async function () {
    const ids = allReceipts().filter(deletableAside).map(r => r.id);
    if (!ids.length || !owner()) return;
    if (!(await ydConfirm('Their emails stay in Gmail.', { title: 'Delete all ' + ids.length + ' set-aside receipts from the hub?', ok: 'Delete them', danger: true }))) return;
    const still = ids.filter(id => receipts[id] && !leaving[id]);
    dropSoon(still, '🗑 ' + still.length + ' set-aside receipt' + (still.length === 1 ? '' : 's') + ' deleted');
  };

  // The note, as typed: never one of the old reasons' own words, which are
  // read back as places ("overhead" would count as the shop).
  function cleanWhy(text) {
    let why = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (WHY[why]) why = why.charAt(0).toUpperCase() + why.slice(1);
    return why;
  }
  // "Set aside" picked on a receipt: the whole of what is left of it, with
  // the note for why. Asked for, not required.
  async function setAside(rid, r) {
    const box = el('rcWhy_' + rid);
    const why = cleanWhy(asideWhy[rid] != null ? asideWhy[rid] : (box ? box.value : ''));
    if (!why && !(await ydConfirm('A few words now save wondering later.', { title: 'Set it aside without a note for why?', ok: 'Set it aside', cancel: 'Add a note' }))) {
      const b = el('rcWhy_' + rid); if (b) b.focus(); return;
    }
    if (!receipts[rid]) return;
    r = receipts[rid];
    const patch = moved(r, { status: 'skipped', skipWhy: why, skippedBy: (me() || {}).uid || '' });
    receipts[rid] = Object.assign({}, r, patch);
    delete asideWhy[rid]; delete dest[rid]; delete ticked[rid]; delete splitting[rid];
    write(rid, Object.assign({}, patch));
    showToast('Set aside — All receipts → Set aside has it');
    redraw(true);
  }
  // Changing the note on one already set aside.
  window.rcAsideWhy = async function (rid) {
    let r = receipts[rid];
    if (!r || !isAside(r)) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    const was = r.skippedBy === 'claude' ? '' : (WHY[r.skipWhy] || r.skipWhy || '');
    const got = await ydPrompt('', was, { title: 'Why is it set aside?', ok: 'Save' });
    if (got === null) return;
    r = receipts[rid];
    if (!r) return;
    const why = cleanWhy(got);
    // One Claude set aside as personal says so instead of a note; once a
    // person writes why, the note is what shows.
    const patch = r.skippedBy === 'claude' ? { skipWhy: why, skippedBy: (me() || {}).uid || '' } : { skipWhy: why };
    receipts[rid] = Object.assign({}, r, patch);
    write(rid, patch);
    renderHistory();
  };

  window.rcPutBack = function (rid) {
    const r = receipts[rid];
    if (!r) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    if (notReceiptNow(r)) { notBack(rid, true); return; }
    const status = freeLines(r).length ? 'new' : 'done';
    const patch = moved(r, { status, skipWhy: '', skippedBy: '' });
    receipts[rid] = Object.assign({}, r, patch);
    write(rid, Object.assign({}, patch));
    redraw(true);
  };

  // ------------------------------------------------- not a receipt
  //
  // Jonah, 26 Oct 2026: "you keep pulling things that arent receipts. I want
  // you to learn from the recceipts I mark as not receipts. so add a 'not
  // receipt' tag." 🚫 Not a receipt on any receipt with nothing put anywhere
  // yet (lines already on a job come off first, ⋯ → Undo): it leaves To
  // sort and every total, is never sent to QuickBooks, and waits under All
  // receipts → 🚫 Not receipts, where Put back undoes it.
  //
  // And it teaches the email reader, in plain code: each of its emails --
  // the sender (the store's domain, or the whole address for gmail and the
  // like) and the subject's shape (every word with a digit in it one "#") --
  // goes in settings/receiptLearn, and mail like it is passed over unread
  // from then on (functions/receipts.py _learned). The latest are also shown
  // to the call that sorts the mail, so Claude learns from them too. Undone
  // (Put back), the receipt's id comes off its patterns, and a pattern with
  // no receipt left counts no more: one wrong mark is undone by undoing it.
  //
  // Never too wide: a pattern that other receipts here also have (a store's
  // "Order confirmation" marked because it was a $0 order) is only shown to
  // Claude as an example, never skipped by code -- so a real receipt like
  // it is never passed over unread.
  const LEARN_DOC = 'receiptLearn';
  // Keep these three the same as receipts.py FREE_MAIL, sender_key and
  // subject_shape. The server works the sender and shape out again from the
  // From and Subject kept here; these are for the check above and the key.
  const FREE_MAIL = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com',
    'me.com', 'live.com', 'msn.com', 'comcast.net', 'att.net', 'charter.net'];
  function senderKey(from) {
    const m = /<([^>]+)>/.exec(String(from || ''));
    const addr = (m ? m[1] : String(from || '')).trim().toLowerCase();
    if (addr.indexOf('@') === -1) return '';
    const domain = addr.split('@').pop();
    if (FREE_MAIL.indexOf(domain) !== -1) return addr.replace(/\//g, '_').slice(0, 200);
    return domain.split('.').slice(-2).join('.').replace(/\//g, '_');
  }
  function subjectShape(subject) {
    let s = String(subject || '').replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, '').toLowerCase();
    s = s.split(/\s+/).filter(Boolean).map(w => /[0-9]/.test(w) ? '#' : w).join(' ');
    s = s.replace(/[^a-z#]+/g, ' ').split(/\s+/).filter(Boolean).join(' ').replace(/#(\s+#)+/g, '#');
    return s.trim().slice(0, 120);
  }
  // A short stable key for a pattern (a map key in settings/receiptLearn).
  function patternKey(sender, shape) {
    const text = sender + '|' + shape;
    const fnv = seed => {
      let h = seed >>> 0;
      for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return h.toString(36);
    };
    return 'lp' + fnv(2166136261) + fnv(374761393);
  }
  // A receipt's emails as patterns: one per sender + subject shape. `skip`
  // false when another receipt still counted here has one the same.
  function patternsOf(rid, r) {
    const seen = {};
    const out = [];
    (Array.isArray(r.mail) ? r.mail : []).forEach(m => {
      if (!m || !m.from) return;
      const sender = senderKey(m.from), shape = subjectShape(m.subject);
      if (!sender || !/[a-z]/.test(shape)) return;
      const key = patternKey(sender, shape);
      if (seen[key]) return;
      seen[key] = true;
      out.push({ key, sender, shape, from: String(m.from).slice(0, 200), subject: String(m.subject || '').slice(0, 300), skip: true });
    });
    if (!out.length) return out;
    // A receipt set aside is still a purchase (already entered, a duplicate,
    // returned): the same sender and shape as one of those must never be
    // passed over unread. Only one set aside as "not a purchase" is not.
    const notPurchase = o => isAside(o) && /not a (purchase|receipt)/i.test(String(o.skipWhy || ''));
    allReceipts().forEach(o => {
      if (o.id === rid || notReceiptNow(o) || notPurchase(o)) return;
      (Array.isArray(o.mail) ? o.mail : []).forEach(m => {
        if (!m || !m.from) return;
        const sender = senderKey(m.from), shape = subjectShape(m.subject);
        out.forEach(p => { if (p.sender === sender && p.shape === shape) p.skip = false; });
      });
    });
    return out;
  }
  // The patterns, with this receipt's id on (on) or off (null) each. Merged:
  // other receipts' marks on the same pattern are kept.
  function learn(rid, pats, on) {
    if (!pats.length) return;
    const at = new Date().toISOString(), by = (me() || {}).uid || '';
    const patterns = {};
    pats.forEach(p => {
      patterns[p.key] = on
        ? { from: p.from, subject: p.subject, sender: p.sender, shape: p.shape, skip: p.skip, at, by, ids: { [rid]: true } }
        : { ids: { [rid]: null } };
    });
    Promise.resolve(window.YDDb.put('settings', LEARN_DOC, { patterns, updatedAt: at })).catch(e =>
      console.warn('[receipts] what was marked not a receipt not yet on the server:', (e && e.code) || e));
  }
  // Nothing on it may be anywhere yet: lines on a job come back off first.
  const markable = r => !!r && !(r.splits || []).length && !notReceiptNow(r);
  window.rcNotReceipt = function (rid) {
    const r = receipts[rid];
    if (!r || leaving[rid]) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    if ((r.splits || []).length) { showToast('Take its lines back off first (⋯ → Undo), then mark it not a receipt'); return; }
    if (notReceiptNow(r)) return;
    const pats = patternsOf(rid, r);
    const skip = pats.some(p => p.skip);
    const was = r.status === TO_PAY || r.status === 'skipped' ? r.status : 'new';
    const patch = moved(r, { status: NOT_RECEIPT, notReceipt: { at: new Date().toISOString(), by: (me() || {}).uid || '',
      was, keys: pats.map(p => p.key), skip } });
    receipts[rid] = Object.assign({}, r, patch);
    delete ticked[rid]; delete chosen[rid]; delete splitting[rid]; delete dest[rid];
    write(rid, Object.assign({}, patch));
    learn(rid, pats, true);
    const say = '🚫 ' + (r.vendor || 'It') + ' — ' + notWord(r).toLowerCase() + '. ' + (skip ? 'Mail like it is passed over from now on.'
      : pats.length ? 'Claude is shown it as an example (other receipts look like it).' : 'Under All receipts → 🚫 Not receipts.');
    if (typeof showUndo === 'function') showUndo(say, () => notBack(rid, false), UNDO_MS); else showToast(say);
    redraw(true);
  };
  // Put back to what it was before it was marked, and taken off what the
  // reader learned. `say`: tell so (Put back); Undo needs no words.
  function notBack(rid, say) {
    const r = receipts[rid];
    if (!r || !notReceiptNow(r)) return;
    const n = r.notReceipt || {};
    const status = n.was === TO_PAY || n.was === 'skipped' ? n.was : 'new';
    const patch = moved(r, { status, notReceipt: null });
    receipts[rid] = Object.assign({}, r, patch);
    write(rid, Object.assign({}, patch));
    learn(rid, (n.keys || []).map(key => ({ key })), false);
    if (say) showToast('Put back — ' + (status === TO_PAY ? 'under Invoices to pay' : status === 'skipped' ? 'set aside, as it was' : 'in Receipts to sort') +
      '. Mail like it is read again.');
    redraw(true);
  }

  // ------------------------------------------------- invoices to pay
  //
  // A bill not paid yet is not a receipt (Jonah, 26 Oct 2026: "that should go
  // into something that says 'invoices to pay'"). The email reader keeps one
  // as status topay (functions/receipts.py unpaid_bill): listed at the top of
  // this tab with when it is due, counted nowhere, never sent to QuickBooks.
  // Its payment email (the same store and amount) makes it a receipt to sort
  // by itself; ✓ Paid does the same by hand -- with Undo -- for a bill paid
  // with no email to say so. Either way it then goes to its job like any
  // other receipt. 💸 Not paid yet, on a receipt in To sort, is the way back
  // the other way: a bill the reader took for a receipt.
  const todayYMD = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  function toPayPatch(r, status) {
    return moved(r, status === TO_PAY ? { status: TO_PAY, paidOn: null } : { status: 'new', paidOn: todayYMD() });
  }
  function setPay(ids, status) {
    const back = [];
    ids.forEach(rid => {
      const r = receipts[rid];
      if (!r || (r.splits || []).length) return;
      back.push([rid, r.status, r.paidOn == null ? null : r.paidOn]);
      const patch = toPayPatch(r, status);
      receipts[rid] = Object.assign({}, r, patch);
      write(rid, Object.assign({}, patch));
    });
    redraw(true);
    return back;
  }
  // Undo: each one as it was, while nothing on it has been sorted since.
  // `filed`: receipt id -> the split the same tap made (fileByBill), which comes
  // back off, but only while it is all that is on the receipt.
  function undoPay(back, filed) {
    back.forEach(([rid, status, paidOn]) => {
      const r = receipts[rid];
      const had = r && (r.splits || []);
      const mine = !!r && had.length === 1 && !!filed && had[0].id === filed[rid];
      if (!r || (had.length && !mine)) return;
      const patch = moved(r, Object.assign({ status, paidOn }, mine ? { splits: [] } : {}));
      receipts[rid] = Object.assign({}, r, patch);
      write(rid, Object.assign({}, patch));
    });
    redraw(true);
  }
  // A receipt waiting to be sorted whose store a Monthly bill says where to put
  // goes there now, by the same road as the chip. The email reader only files
  // what an email brings in, and these came by a tap (✓ Paid), or were here
  // before the bill said so. Never one a person took back to sort: the same
  // test as receipts.py _put_back_by_hand.
  function fileByBill(rid) {
    const r = receipts[rid];
    if (!r || !toSortNow(r) || (r.splits || []).length || !sorts()) return false;
    const to = window.YDMonthlyBills && YDMonthlyBills.placeFor ? YDMonthlyBills.placeFor(r) : '';
    const put = r.statusChange || {};
    if (!to || (put.to === 'new' && put.by && (put.handBack || !r.paidOn))) return false;
    delete ticked[rid];             // always the whole receipt
    return assignElsewhere(rid, r, to, { name: DEST_NAME[to] }, null, true);
  }
  // What fileByBill just put on these, for undoPay.
  const splitsOf = ids => ids.reduce((o, id) => { o[id] = receipts[id].splits[0].id; return o; }, {});
  // The ones already waiting, when a bill has just said where they go.
  const fileWaiting = () => (loaded ? Object.keys(receipts).filter(fileByBill).length : 0);
  window.rcPaid = function (rid) {
    const r = receipts[rid];
    if (!r || !toPayNow(r)) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    const back = setPay([rid], 'new');
    const filed = fileByBill(rid) ? splitsOf([rid]) : {};
    const say = '✓ ' + (r.vendor || 'Bill') + ' ' + money(r.totalCents) + ' paid — ' +
      (filed[rid] ? 'filed on ' + DEST_NAME[receipts[rid].splits[0].to] : 'in Receipts to sort now');
    if (typeof showUndo === 'function') showUndo(say, () => undoPay(back, filed), UNDO_MS); else showToast(say);
  };
  // Several at once: the year's pull (old bills, most of them paid long
  // ago), or every bill from one store -- a supplier billed on account, paid
  // by the month.
  async function paidMany(ids, title, why) {
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    if (!ids.length || !(await ydConfirm(why, { title: title, ok: 'They’re paid' }))) return;
    const back = setPay(ids.filter(id => toPayNow(receipts[id])), 'new');
    const filed = splitsOf(back.map(b => b[0]).filter(fileByBill));
    const say = '✓ ' + back.length + ' bill' + (back.length === 1 ? '' : 's') + ' paid — ' +
      (Object.keys(filed).length === back.length ? 'filed by their bills' : 'in Receipts to sort now');
    if (typeof showUndo === 'function') showUndo(say, () => undoPay(back, filed), UNDO_MS); else showToast(say);
  }
  window.rcPaidAll = function () {
    const ids = allReceipts().filter(r => toPayNow(r) && r.pulled).map(r => r.id);
    paidMany(ids, 'Mark all ' + ids.length + ' paid?', 'Each goes to 📥 Earlier this year in Receipts to sort, to put on its job.');
  };
  // The store, as its first real word (receipts.py vendor_key): "The Home
  // Depot" and "Home Depot Pro" are one.
  // The store's whole name (its first word alone put "Home Depot" and "Home
  // Instead" in one "all paid" tap), less "The", "LLC" and store numbers.
  const storeKey = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter(w => w && !/^\d+$/.test(w) && ['the', 'a', 'an', 'llc', 'inc', 'co', 'corp', 'company', 'ltd'].indexOf(w) === -1)
    .join(' ');
  window.rcPaidStore = function (key) {
    const list = allReceipts().filter(r => toPayNow(r) && !r.pulled && storeKey(r.vendor) === key);
    paidMany(list.map(r => r.id), 'Mark all ' + list.length + ' from ' + ((list[0] || {}).vendor || 'this store') + ' paid?',
      'Each goes to Receipts to sort, to put on its job.');
  };
  window.rcNotPaid = function (rid) {
    const r = receipts[rid];
    if (!r || !toSortNow(r)) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    if ((r.splits || []).length) { showToast('Take its lines back off first (⋯ → Undo)'); return; }
    const back = setPay([rid], TO_PAY);
    const say = '💸 ' + (r.vendor || 'Bill') + ' — under Invoices to pay until it is paid';
    if (typeof showUndo === 'function') showUndo(say, () => undoPay(back), UNDO_MS); else showToast(say);
  };

  // A bill's row: who, how much, when it is due, and what to do with it.
  function payRowHtml(r) {
    const rid = safeId(r.id);
    const st = stageOf(r);
    const due = st.due ? (st.late ? 'Was due ' : 'Due ') + fmtDateMD(st.due) : 'No due date';
    const dueChip = '<span class="stc stc-' + (st.due ? st.tone : 'info') + '">' + esc(due) + '</span>';
    return '<div class="rc-row rc-pay-row" id="rcPay_' + rid + '"><span class="rc-row-main"><b>' + esc(r.vendor || 'Bill') + '</b> ' +
        '<span class="muted">' + (r.orderNo ? '#' + esc(r.orderNo) + ' · ' : '') + fmtDateMD(r.date) + '</span> ' +
        esc(r.summary || '') + (r.whose === 'personal' ? ' <span class="rc-tag">👤 Personal</span>' : '') +
        (tagsOf(r).length ? ' ' + tagChipsHtml(r) : '') + '</span>' +
        dueChip + '<span class="rc-row-amt">' + money(r.totalCents) + '</span>' +
        (r.link ? '<a class="btn btn-sm" href="' + esc(r.link) + '" target="_blank" rel="noopener">Email</a>' : '') +
        (sorts() ? '<button class="btn btn-sm btn-filled" onclick="rcPaid(\'' + rid + '\')">✓ Paid</button>' +
          '<button class="btn btn-sm" onclick="rcNotReceipt(\'' + rid + '\')">🚫 ' + notWord(r) + '</button>' : '') +
        noteBtn('p', rid, r) + deleteBtn(rid, true) +
      '</div>' +
      // A bill Claude put here from a note says so under it.
      foreignHtml(r) + noteHtml(r, 'p') + noteEditHtml('p', rid, r);
  }
  // Late first, then by when each is due; the year's pull folded away --
  // and kept open through a redraw once he opens it.
  let payOldOpen = false;
  window.rcPayOldOpen = open => { payOldOpen = !!open; };
  function payHtml(list) {
    const rank = r => { const st = stageOf(r); return st.late ? 0 : st.due ? 1 : 2; };
    const order = (a, b) => (rank(a) - rank(b)) || String(stageOf(a).due || '').localeCompare(String(stageOf(b).due || '')) ||
      String(a.date || '').localeCompare(String(b.date || ''));
    const now = list.filter(r => !r.pulled).sort(order), old = list.filter(r => r.pulled).sort(order);
    // A store with several bills waiting: all of them paid in one tap.
    const stores = {};
    now.forEach(r => { const k = storeKey(r.vendor); if (k) (stores[k] = stores[k] || []).push(r); });
    const many = Object.keys(stores).filter(k => stores[k].length > 1);
    return now.map(payRowHtml).join('') +
      (many.length && sorts() ? '<div class="rc-pay-stores">' + many.map(k =>
        '<button type="button" class="btn btn-sm" data-store="' + esc(k) + '" onclick="rcPaidStore(this.dataset.store)">✓ All ' +
          stores[k].length + ' from ' + esc(stores[k][0].vendor || k) + ' paid</button>').join('') + '</div>' : '') +
      (now.length ? '<div class="rc-hint">Not receipts until they are paid — counted nowhere, never sent to QuickBooks. ' +
        'Paid: it goes to Receipts to sort by itself when its payment email comes, or tap ✓ Paid.</div>' : '') +
      (old.length ? '<details class="rc-pay-old" ontoggle="rcPayOldOpen(this.open)"' + (now.length && !payOldOpen ? '' : ' open') +
        '><summary>📥 ' + old.length +
        ' from earlier this year (the email pull) — most were paid long ago</summary>' +
        (sorts() ? '<button class="btn btn-sm" onclick="rcPaidAll()">✓ All ' + old.length + ' paid — put them in To sort</button>' : '') +
        old.map(payRowHtml).join('') + '</details>' : '');
  }

  async function ask(path) {
    const user = me();
    if (!user) throw new Error('Not signed in');
    if (!endpoint()) throw new Error('The server address is not configured');
    const token = await user.getIdToken();
    const res = await fetch(endpoint() + path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('failed (' + res.status + ')'));
    return data;
  }

  // ------------------------------------------- what a check brought in
  //
  // Jonah, 10 Nov 2026: "is the receipt puller auto sorting some receipts
  // without my click? if so id like it to say how many it auto sorted every
  // time it does a pull." It does: a personal purchase, a store one of his
  // Monthly bills places, rock salt, a flight, an accountant's bill file
  // themselves on the server as they are read; a delivery to a job's own
  // address and a subcontractor's bill go on by themselves on his device a
  // moment later. Then To sort shows nothing and a check looks like it found
  // nothing (9 Nov: "you missed stuff"). So each check says how many sorted
  // themselves and where -- in its toast, and on the Receipts tab for the
  // half-hourly checks nobody watches.
  //
  // Counted from the receipts themselves, by the ids the check names
  // (functions/receipts.py _found): filed by Job Hub since that check began =
  // sorted itself; one on its way to its job by itself (sentFor, auto ready:
  // the next device of his that is open puts it on) counts too, said "on its
  // way". The rest: still to sort, sorted by a person (by hand since, or
  // before, when the email only added to it), or somewhere else (set aside,
  // a bill to pay, filed by Job Hub on an earlier check).
  const PULL_SKEW_MS = 3 * 60 * 1000;     // a device's clock a little behind the server's
  function placeWord(s) {
    const to = destOf(s), p = PLACE_LIST.find(x => x.id === to);
    const icon = p ? p.chip.split(' ')[0] + ' ' : '';
    if (to === 'job') return icon + (s.jobName || 'a job');
    if (to === 'vehicle' || to === 'sub') return icon + (s.name || (p && p.name) || '');
    return p ? p.chip : (s.name || '');
  }
  const goingByItself = r => {
    const f = r.sentFor || {}, a = r.auto || {};
    return toSortNow(r) && !!f.to && (a.state === 'ready' ||
      (a.state === 'adding' && Date.now() - new Date(a.at || 0).getTime() <= STUCK_MS));
  };
  // What the rest are, in a few words each.
  const PULL_ELSE = { topay: 'under 💸 Invoices to pay', aside: 'set aside', notreceipt: 'marked not a receipt',
    filed: 'already filed by Job Hub' };
  function pullSorted(ids, since) {
    const from = Date.parse(since || '');
    const out = { found: 0, itself: 0, toSort: 0, byYou: 0, others: [], places: [], missing: [] };
    const tally = {}, order = [], other = {};
    (Array.isArray(ids) ? ids : []).forEach(id => {
      if (leaving[id]) return;
      const r = receipts[id];
      if (!r) { out.missing.push(id); return; }
      out.found++;
      const st = stageOf(r);
      let where = null;
      if (st.id === 'filed' && st.who === 'Job Hub' && !(Date.parse(st.at) < from - PULL_SKEW_MS)) {
        where = (r.splits || []).map(placeWord);
      } else if (goingByItself(r)) {
        const f = r.sentFor;
        where = [placeWord(f.to === 'job' ? { to: 'job', jobName: f.jobName } : { to: f.to, name: f.name }) + ' (on its way)'];
      }
      if (where) {
        out.itself++;
        where.filter((w, i) => w && where.indexOf(w) === i).forEach(w => {
          if (!tally[w]) order.push(w);
          tally[w] = (tally[w] || 0) + 1;
        });
      } else if (toSortNow(r)) out.toSort++;
      else if (st.id === 'filed' && st.who !== 'Job Hub') out.byYou++;
      else {
        const w = PULL_ELSE[st.id] || 'done with';
        other[w] = (other[w] || 0) + 1;
      }
    });
    out.places = order.map(w => tally[w] > 1 ? w + ' ×' + tally[w] : w);
    out.others = Object.keys(other).map(w => other[w] + ' ' + w);
    return out;
  }
  // "3 receipts found · 2 sorted themselves (🗂 Office overhead, 📋 a job) ·
  // 1 for you to sort", or '' when none of them is here any more.
  function pullWords(p) {
    if (!p.found) return '';
    const n = p.found, them = k => k === 1 ? 'itself' : 'themselves';
    const shown = p.places.slice(0, 3), more = p.places.length - shown.length;
    return n + ' receipt' + (n === 1 ? '' : 's') + ' found · ' +
      (p.itself ? p.itself + ' sorted ' + them(p.itself) +
        (shown.length ? ' (' + shown.join(', ') + (more > 0 ? ', ' + more + ' more' : '') + ')' : '')
        : 'none sorted ' + them(n)) +
      (p.toSort ? ' · ' + p.toSort + ' for you to sort' : '') +
      (p.byYou ? ' · ' + p.byYou + ' sorted by you' : '') +
      p.others.map(w => ' · ' + w).join('');
  }
  // Right after a check, its receipts are still arriving here, and the ones
  // this device puts on by itself (a job's delivery, a subcontractor's bill)
  // are a moment behind them: waits for those, a few seconds at most.
  async function pullSettled(ids) {
    const end = Date.now() + 5000;
    await new Promise(r => setTimeout(r, 1200));
    pullSorted(ids).missing.forEach(readAgain);
    for (;;) {
      const busy = ids.some(id => !leaving[id] && (!receipts[id] || goingByItself(receipts[id])));
      if (!busy || Date.now() >= end) break;
      await new Promise(r => setTimeout(r, 400));
    }
  }

  window.rcCheckNow = async function () {
    if (checking) return;
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    checking = true; redraw(true);
    try {
      const rep = (await ask('/receipts/now')).report || {};
      if (rep.busy) showToast('Already checking — what it finds, and how many sort themselves, will show here');
      else if (rep.needsPermission) showToast('Reading email is not switched on yet');
      else {
        // The receipts it found, and how many sorted themselves (above). A
        // server from before ids were named: its own counts, as before.
        let said = '', ids = Array.isArray(rep.ids) ? rep.ids : null;
        if (ids && ids.length) {
          await pullSettled(ids);
          said = pullWords(pullSorted(ids, rep.startedAt));
        }
        const found = ids ? (said ? 1 : 0) : (rep.new || 0) + (rep.added || 0);
        showToast((said ? said + (rep.waiting ? ' — ' + rep.waiting + ' more on the next check' : '')
          : found ? found + ' receipt' + (found === 1 ? '' : 's') + ' found'
          + (rep.waiting ? ' — ' + rep.waiting + ' more on the next check' : '')
          : 'No new receipts' + (rep.waiting ? ' yet — ' + rep.waiting + ' waiting for the next check' : ''))
          // Clearly a household's: kept, and filed under Personal by itself
          // (in "sorted themselves" when the receipts are counted).
          + (rep.personal && !ids ? ' · ' + rep.personal + ' personal, filed under 👤 Personal' : '')
          // Bills not paid yet, kept apart; mail for nothing, or like what
          // was marked not a receipt, passed over.
          + (rep.toPay ? ' · ' + rep.toPay + ' bill' + (rep.toPay === 1 ? '' : 's') + ' not paid yet, under 💸 Invoices to pay' : '')
          + ((rep.zero || 0) + (rep.learned || 0) ? ' · ' + ((rep.zero || 0) + (rep.learned || 0)) + ' passed over ($0, or like ones marked not a receipt)' : '')
          // Emails told from receipts by code: not filing, so not "sorted"
          // beside the receipts that sorted themselves.
          + (rep.byCode ? ' · ' + rep.byCode + ' email' + (rep.byCode === 1 ? '' : 's') + ' checked without Claude' : ''),
          said ? 9000 : undefined);
      }
    } catch (e) {
      showToast('Could not check email: ' + e.message);
    }
    checking = false;
    await loadState();
    redraw(true);
  };

  // ------------------------------------------------------------ drawing

  function lineHtml(rid, r, i, at, isTicked, split) {
    const l = r.lines[i];
    const s = at[i];
    const qty = l.qty ? ' <span class="muted">' + esc(String(l.qty)) + (l.unit ? ' ' + esc(l.unit) : '') + '</span>' : '';
    if (!split) {
      return '<div class="rc-line rc-plain"><span class="rc-lname">' + esc(l.name) + qty + '</span>' +
        '<span class="rc-lamt">' + money(l.cents) + '</span></div>';
    }
    return '<label class="rc-line' + (s ? ' rc-on-job' : '') + '">' +
      '<input type="checkbox"' + (s ? ' checked disabled' : (isTicked ? ' checked' : '')) +
        (s ? '' : ' onchange="rcTick(\'' + rid + '\',' + i + ',this.checked)"') + '>' +
      '<span class="rc-lname">' + esc(l.name) + qty +
        // Where the line went: a job by its name, a vehicle, the shop, the
        // office or personal by theirs (a job's name was shown for every one).
        (s ? ' <span class="rc-ljob">→ ' + (destOf(s) === 'job' ? jobNameHtml(s.jobName, s.est) : splitWhere(s)) + '</span>' : '') + '</span>' +
      '<span class="rc-lamt">' + money(l.cents) + '</span></label>';
  }

  function splitWhere(s) {
    const to = destOf(s);
    if (to === 'job') return 'Added to <b>' + jobNameHtml(s.jobName, s.est) + '</b>';
    return (DEST.find(d => d[0] === to) || ['', ''])[1].split(' ')[0] + ' <b>' + esc(s.name || DEST_NAME[to] || '') + '</b>';
  }
  const splitPlace = s => destOf(s) === 'job' ? (s.jobName || 'the job') : (s.name || DEST_NAME[destOf(s)] || '');

  // ------------------------------------------------------------ tags
  //
  // Where a receipt's money went is per line (its splits): one receipt can
  // already be in several places -- some lines on a job, the rest to the
  // shop -- and each line counts once. A TAG is something else (Jonah, 22
  // Oct 2026: "allow multiple tags for receipts"): a label on the whole
  // receipt that moves no money and counts nowhere -- a Menards rebate still
  // to claim, a warranty to keep, something to take back, a question for
  // the accountant, or one of his own. As many as he likes on one receipt,
  // and each a filter under All receipts. Stored on the receipt as `tags`: a
  // starter tag by its id, his own by the words typed, spelt as first typed
  // (the way Supplies keeps its "Used for" tags). A Menards rebate receipt's
  // purchase gets 🎟 Rebate by itself when its email is read (receipts.py
  // _tag_rebate); taken off here, it stays off. 🚜 Rental (Jonah, 29 Oct
  // 2026: "i also want a rental tag") is a label for the same reason -- a
  // machine rented for a job still costs that job -- and a receipt the reader
  // reads as a rental is saved with it (receipts.py RENTAL_KIND).
  const RECEIPT_TAGS = [
    { id: 'rebate', icon: '🎟', name: 'Rebate', also: ['rebates', 'menards rebate', 'mail in rebate', 'mail-in rebate'] },
    { id: 'warranty', icon: '🛡', name: 'Warranty', also: ['warranties', 'guarantee'] },
    { id: 'return', icon: '↩', name: 'To return', also: ['return', 'returns', 'take back'] },
    { id: 'accountant', icon: '🧮', name: 'For the accountant', also: ['accountant', 'taxes', 'cpa', 'tax question'] },
    { id: 'rental', icon: '🚜', name: 'Rental', also: ['rentals', 'rented', 'equipment rental'] },
  ];
  const TAG_BY_ID = {};
  RECEIPT_TAGS.forEach(t => { TAG_BY_ID[t.id] = t; });
  const TAGS_MAX = 20;        // firestore.rules takes no more on one receipt
  const cleanTag = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 40);
  const tagKey = s => cleanTag(s).toLowerCase();
  function tagsOf(r) {
    return (Array.isArray(r && r.tags) ? r.tags : []).map(cleanTag).filter((t, i, a) => t && a.indexOf(t) === i);
  }
  // His own tags on the receipts loaded, by key, spelt as first seen.
  function ownTags() {
    const out = {};
    Object.values(receipts).forEach(r => tagsOf(r).forEach(t => {
      if (!TAG_BY_ID[t] && !out[tagKey(t)]) out[tagKey(t)] = t;
    }));
    return out;
  }
  // Words typed -> the tag they are: a starter one by its name or a word for
  // it ("rebates"), one of his already in use however it is capitalised, or a
  // new one as typed.
  function tagFor(text) {
    const t = cleanTag(text), k = tagKey(t);
    if (!k) return '';
    const hit = RECEIPT_TAGS.find(x => x.id === k || tagKey(x.name) === k || x.also.indexOf(k) !== -1);
    if (hit) return hit.id;
    return ownTags()[k] || t;
  }
  const tagInfo = t => TAG_BY_ID[t] || { id: t, icon: '🔖', name: t };
  const tagLabel = t => tagInfo(t).icon + ' ' + tagInfo(t).name;
  // What a search finds a receipt by (All receipts, and the app's search).
  const tagNames = r => tagsOf(r).map(t => tagInfo(t).name).join(' ');
  // Every tag to pick from: the starter ones, then his own A to Z.
  const allTags = () => RECEIPT_TAGS.map(t => t.id).concat(Object.values(ownTags()).sort((a, b) => a.localeCompare(b)));

  let tagging = '';           // the receipt whose tags are open ('c' card / 'h' row + its id), kept through a redraw
  const tagTyped = {};        // receipt id -> a tag of his own being typed
  // The chips, where the receipt is shown.
  function tagChipsHtml(r) {
    return tagsOf(r).map(t => '<span class="rc-rtag">' + esc(tagLabel(t)) + '</span>').join('');
  }
  // The button that opens the tags -- for whoever sorts receipts. A row in
  // All receipts has room for the label only.
  function tagBtn(where, rid) {
    if (!sorts()) return '';
    const open = tagging === where + rid;
    return '<button type="button" class="btn btn-sm' + (open ? ' btn-filled' : '') + '" aria-expanded="' + open + '"' +
      (where === 'h' ? ' title="Tags" aria-label="Tags"' : '') +
      ' onclick="rcTags(\'' + where + rid + '\')">' + (where === 'h' ? '🏷' : '🏷 Tags') + '</button>';
  }
  // Open: every tag as a button to tap on or off (on a phone they wrap, all
  // in sight), and a box for one of his own.
  function tagEditHtml(where, rid, r) {
    if (tagging !== where + rid || !sorts()) return '';
    const on = tagsOf(r);
    const list = allTags();
    on.forEach(t => { if (list.indexOf(t) === -1) list.push(t); });
    return '<div class="rc-tagedit">' +
      '<div class="rc-tagpick">' + list.map(t => {
        const isOn = on.indexOf(t) !== -1;
        return '<button type="button" class="rc-dest-chip' + (isOn ? ' on' : '') + '" aria-pressed="' + isOn + '"' +
          ' data-tag="' + esc(t) + '" onclick="rcTagToggle(\'' + rid + '\', this.dataset.tag)">' + esc(tagLabel(t)) + '</button>';
      }).join('') + '</div>' +
      '<div class="rc-assign">' +
        '<input class="rc-why" id="rcTagNew_' + where + rid + '" maxlength="40" autocomplete="off" placeholder="A tag of your own…"' +
          ' value="' + esc(tagTyped[rid] || '') + '" oninput="rcTagTyped(\'' + rid + '\', this.value)"' +
          ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();rcTagAdd(\'' + where + '\',\'' + rid + '\')}">' +
        '<button type="button" class="btn btn-sm" onclick="rcTagAdd(\'' + where + '\',\'' + rid + '\')">Add</button>' +
        '<button type="button" class="btn btn-sm btn-filled" onclick="rcTags(\'\')">Done</button>' +
      '</div>' +
      '<div class="rc-hint">Tap to put a tag on or take it off — as many as you like. Tags move no money; ' +
        'each one is a filter under All receipts.</div>' +
    '</div>';
  }
  window.rcTags = function (key) {
    tagging = key && key !== tagging ? key : '';
    redraw(true);
  };
  window.rcTagTyped = function (rid, text) { tagTyped[rid] = text; };
  function setTags(rid, r, next) {
    if (next.length > TAGS_MAX) { showToast('That’s ' + TAGS_MAX + ' tags on one receipt — take one off first'); return false; }
    const tags = next.length ? next : null;
    receipts[rid] = Object.assign({}, r, { tags });
    write(rid, { tags });
    redraw(true);
    return true;
  }
  window.rcTagToggle = function (rid, t) {
    const r = receipts[rid];
    if (!r || !sorts() || !t) return;
    const have = tagsOf(r);
    setTags(rid, r, have.indexOf(t) !== -1 ? have.filter(x => x !== t) : have.concat([t]));
  };
  window.rcTagAdd = function (where, rid) {
    const r = receipts[rid];
    if (!r || !sorts()) return;
    const t = tagFor(tagTyped[rid] || '');
    const box = () => el('rcTagNew_' + where + rid);
    if (!t) { if (box()) box().focus(); return; }
    const have = tagsOf(r);
    delete tagTyped[rid];
    if (have.indexOf(t) === -1 && !setTags(rid, r, have.concat([t]))) { tagTyped[rid] = t; return; }
    if (have.indexOf(t) !== -1) { showToast(tagLabel(t) + ' is on it already'); redraw(true); }
    // Ready for the next one.
    if (box()) box().focus();
  };

  // ------------------------------------------------- a note on it
  //
  // Jonah, 28 Oct 2026: "i want to be able to add a note on a receipt for
  // you to view". receipts/{id}.note {text, at, by, name}: shown with the
  // receipt to whoever sees it, read by Claude when the receipt is read
  // again (functions/receipts.py NOTE_HEAD) and by the Claude chats that
  // work on his books. One note a receipt; changed or taken off any time.
  //
  // And gone through (Jonah, 29 Oct 2026: "when i add a note on a receipt i
  // want claude to go through them at the end of the week"): every Friday
  // evening the server shows Claude each note written or changed since it
  // was last gone through, and does what it says -- reads the receipt
  // again, files it, sets it aside, puts it under Invoices to pay, marks it
  // not a receipt, tags it -- or asks (functions/receiptnotes.py). What it
  // did, or asks, comes back on the receipt as `noteDone` {at, noteAt,
  // says, asks}, shown under the note; he answers by changing the note.
  // "Go through them now" (the bar at the top) does it at once.
  let noting = '';            // the receipt whose note box is open ('c' card / 'h' row / 'p' bill + its id)
  const noteTyped = {};       // receipt id -> what is being typed, kept through a redraw
  const noteOf = r => String((r && r.note && r.note.text) || '').trim();
  // A note Claude has not gone through since it was written (receiptnotes.py
  // waiting -- keep the two the same).
  const noteWaiting = r => !!noteOf(r) && String(((r.noteDone || {}).noteAt) || '') !== String((r.note || {}).at || '');
  let notesGoing = false;     // "Go through them now" pressed and not answered yet
  function noteHtml(r, where) {
    const t = noteOf(r);
    if (!t || noting === where + safeId(r.id)) return '';
    const n = r.note || {};
    const by = [String(n.name || '').split(/[ @]/)[0], n.at ? fmtDateMD(String(n.at).slice(0, 10)) : ''].filter(Boolean).join(', ');
    return '<div class="rc-mynote">📝 ' + esc(t) + (by ? ' <span class="muted">— ' + esc(by) + '</span>' : '') + '</div>' +
      noteBackHtml(r);
  }
  // Under the note: what Claude did with it, or asks -- and, until it has
  // gone through this note, when it will.
  function noteBackHtml(r) {
    const d = r.noteDone || null;
    const fresh = !noteWaiting(r);
    const when = d && d.at ? ' <span class="muted">' + esc(fmtDateMD(String(d.at).slice(0, 10))) + '</span>' : '';
    return (d && d.says ? '<div class="rc-noteback' + (d.asks ? ' asks' : '') + (fresh ? '' : ' old') + '">' +
        (d.asks ? '❓' : '🤖') + ' <b>Claude</b>' + when + ': ' + esc(d.says) +
        (fresh ? '' : ' <span class="muted">(about your note before you changed it)</span>') + '</div>' : '') +
      (fresh ? '' : '<div class="rc-noteback wait">⏳ Claude goes through it ' + nextPassWords() + '</div>');
  }
  // The pass runs with the Friday evening summary (5:30 pm, Chicago).
  function nextPassWords() {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    return now.getDay() === 5 && now.getHours() < 17 ? 'this evening' : 'Friday evening';
  }
  function noteBtn(where, rid, r) {
    if (!sorts()) return '';
    const open = noting === where + rid, has = !!noteOf(r);
    const words = has ? 'Note' : 'Add a note';
    // A row (All receipts, Invoices to pay) has room for the icon only.
    const row = where !== 'c';
    return '<button type="button" class="btn btn-sm' + (open ? ' btn-filled' : '') + '" aria-expanded="' + open + '"' +
      (row ? ' title="' + words + '" aria-label="' + words + '"' : '') +
      ' onclick="rcNote(\'' + where + rid + '\')">' + (row ? '📝' : '📝 ' + words) + '</button>';
  }
  // Vehicle receipts still without the odometer (odoMissing), at the top of
  // the list: each with its box. One per vehicle line of a receipt.
  function odoItems() {
    const items = [];
    allReceipts().forEach(r => odoMissing(r).forEach(s => items.push({ r, s })));
    return items.sort((a, b) => String(b.r.date || '').localeCompare(String(a.r.date || '')));
  }
  function odoHtml() {
    if (!sorts()) return '';
    const items = odoItems();
    if (!items.length) return '';
    return '<div class="rc-odo"><div class="rc-odo-head">🚚 <b>Odometer needed</b> — ' + items.length + ' vehicle receipt' +
        (items.length === 1 ? '' : 's') + '</div>' +
      items.map(({ r, s }) => {
        const k = r.id + '_' + s.id, g = window.YDEquipment && (YDEquipment.all() || {})[s.equipmentId];
        const save = 'rcOdoSave(\'' + r.id + '\',\'' + safeId(s.id) + '\')';
        return '<div class="rc-odo-row"><div class="rc-odo-what"><b>' + esc(r.vendor || 'Receipt') + '</b> ' +
            money((s.cents || 0) + (s.taxCents || 0)) + (r.date ? ' · ' + esc(fmtDateMD(String(r.date).slice(0, 10))) : '') +
            ' · ' + esc(s.name || 'Vehicle') +
            '<span class="rc-odo-last">The reading on the day of the service' +
              (g && g.miles != null ? ' · its miles on Equipment now: ' + fmtMiles(g.miles) : '') + '</span></div>' +
          '<div class="rc-odo-go"><input class="rc-odo-in" id="rcOdo_' + k + '" inputmode="numeric" autocomplete="off"' +
            ' placeholder="Odometer" aria-label="Odometer for ' + esc(r.vendor || 'this receipt') + '" value="' + esc(odoDraft[k] || '') + '"' +
            ' oninput="rcOdoTyped(\'' + k + '\', this.value)"' +
            ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();' + save + '}">' +
          '<button class="btn btn-sm btn-filled" onclick="' + save + '">Save</button></div>' +
          '<button type="button" class="link-btn rc-odo-skip" onclick="rcOdoSkip(\'' + r.id + '\',\'' + safeId(s.id) + '\')">' +
            'Not a service — no odometer</button></div>';
      }).join('') + '</div>';
  }
  window.rcOdoTyped = function (k, text) { odoDraft[k] = text; };
  window.rcOdoSave = function (rid, sid) {
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    const r = receipts[rid];
    const s = r && (r.splits || []).find(x => x && x.id === sid);
    if (!s) { redraw(true); return; }
    const k = rid + '_' + sid, box = el('rcOdo_' + k);
    const n = readOdo(box ? box.value : odoDraft[k]);
    if (n == null) { showToast('Type what the odometer said, in miles'); if (box) box.focus(); return; }
    const res = truckMiles(s.equipmentId, n);
    odoLine(rid, sid, Object.assign({ odometer: n }, res ? { odometerToTruck: res } : {}));
    delete odoDraft[k];
    showToast('🚚 ' + fmtMiles(n) + ' miles on ' + (s.name || 'the vehicle') + truckWords(res), 5000);
    if (box) box.blur();
    redraw(true);
  };
  // "Not a service" (a plate renewal, a part never fitted): no reading, and
  // never asked again -- his way out, so a receipt can't nag forever.
  window.rcOdoSkip = function (rid, sid) {
    if (!sorts()) { showToast('You can look at jobs but not change them'); return; }
    if (!odoLine(rid, sid, { odometerSkip: true })) return;
    delete odoDraft[rid + '_' + sid];
    showToast('No odometer for this one');
    redraw(true);
  };
  window.rcAssignNoOdo = function (rid) {
    const k = 'new_' + rid, was = odoDraft[k];
    odoDraft[k] = SKIP_ODO;
    window.rcAssign(rid);
    if (odoDraft[k] === SKIP_ODO) odoDraft[k] = was || '';
  };
  // One vehicle line of a receipt changed, with who and when.
  function odoLine(rid, sid, fields) {
    const r = receipts[rid];
    if (!r || !(r.splits || []).some(x => x && x.id === sid)) { redraw(true); return false; }
    const splits = (r.splits || []).map(x => x && x.id === sid
      ? Object.assign({}, x, fields, { odometerAt: new Date().toISOString(), odometerBy: (me() || {}).uid || '' }) : x);
    receipts[rid] = Object.assign({}, r, { splits });
    write(rid, { splits });
    return true;
  }

  // The bar at the top: how many notes wait for Claude, and the button that
  // has it go through them now rather than on Friday.
  function notesBarHtml() {
    if (!sorts()) return '';
    const n = allReceipts().filter(noteWaiting).length;
    if (!n && !notesGoing) return '';
    return '<span class="rc-notes-wait">📝 ' + (notesGoing ? 'Claude is going through your notes…'
        : n + ' note' + (n === 1 ? '' : 's') + ' for Claude — ' + nextPassWords()) + '</span>' +
      (notesGoing ? '' : '<button class="btn btn-sm" onclick="rcNotesNow()">Go through them now</button>');
  }
  window.rcNotesNow = async function () {
    if (notesGoing || !sorts() || !window.YDClaude) return;
    notesGoing = true; redraw(true);
    try {
      const out = await window.YDClaude.post('/receipts/notes-now', {});
      if (out.busy) showToast('Claude is going through them already — the answers appear under each note');
      else if (out.none) showToast('No notes waiting — every one has been gone through');
      else {
        const asks = out.asks || 0;
        showToast('📝 ' + (out.gone || 0) + ' note' + (out.gone === 1 ? '' : 's') + ' gone through' +
          (asks ? ' — ' + asks + ' ask' + (asks === 1 ? 's' : '') + ' you something (under the note)' : ', all done') +
          (out.left ? ' · ' + out.left + ' left for this evening' : ''), 6000);
      }
    } catch (e) {
      showToast('Claude could not go through the notes: ' + ((e && e.message) || e));
    }
    notesGoing = false;
    await loadState();
    // Up to minutes later: a note being typed meanwhile keeps its box.
    redraw();
  };
  function noteEditHtml(where, rid, r) {
    if (noting !== where + rid || !sorts()) return '';
    const text = noteTyped[rid] != null ? noteTyped[rid] : noteOf(r);
    return '<div class="rc-tagedit rc-noteedit">' +
      '<textarea class="rc-note-box" id="rcNote_' + where + rid + '" rows="3" maxlength="2000"' +
        ' placeholder="Anything about this receipt — what it is, what was read wrong, where it goes…"' +
        ' oninput="rcNoteTyped(\'' + rid + '\', this.value)">' + esc(text) + '</textarea>' +
      '<div class="rc-assign">' +
        '<button type="button" class="btn btn-sm btn-filled" onclick="rcNoteSave(\'' + where + '\',\'' + rid + '\')">Save the note</button>' +
        (noteOf(r) ? '<button type="button" class="btn btn-sm" onclick="rcNoteSave(\'' + where + '\',\'' + rid + '\', true)">Take it off</button>' : '') +
        '<button type="button" class="btn btn-sm" onclick="rcNote(\'\')">Cancel</button>' +
      '</div>' +
      '<div class="rc-hint">Claude goes through your notes every Friday evening and does what each one says — or asks you, ' +
        'under the note. It reads it too when the receipt is read again (⋯ → 📖 Read it again).</div>' +
    '</div>';
  }
  window.rcNote = function (key) {
    const was = noting;
    noting = key && key !== noting ? key : '';
    if (was && was !== noting) delete noteTyped[was.slice(1)];
    redraw(true);
    if (noting) {
      const box = el('rcNote_' + noting);
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }
  };
  window.rcNoteTyped = function (rid, text) { noteTyped[rid] = text; };
  window.rcNoteSave = function (where, rid, off) {
    const r = receipts[rid];
    if (!r || !sorts()) return;
    const box = el('rcNote_' + where + rid);
    const text = off ? '' : String(noteTyped[rid] != null ? noteTyped[rid] : (box ? box.value : '')).trim().slice(0, 2000);
    const u = me() || {};
    const note = text ? { text, at: new Date().toISOString(), by: u.uid || '', name: u.displayName || u.email || '' } : null;
    if (!text && !noteOf(r)) { rcNote(''); return; }
    receipts[rid] = Object.assign({}, r, { note });
    delete noteTyped[rid];
    noting = '';
    write(rid, { note });
    showToast(text ? '📝 Note saved' : 'Note taken off');
    redraw(true);
  };

  // ------------------------------------------------- what was done with it
  //
  // Where a receipt went shows as a small chip ("✓ Added to the Smith job");
  // taking it back sits behind ⋯ -- or a tap on the chip, which opens the
  // same menu. A green bar with its own Undo on every sorted receipt doubled
  // the height of All receipts. Undo is there for as long as it ever was; it
  // is only out of the way. Delete was behind ⋯ too (a 🗑 on every row was
  // one slip of the thumb from gone), and Jonah could not find it: it is a
  // button of its own again, and a slip now has its Undo (dropSoon).
  //
  // `where` tells a card in To sort ('c') from a row in All receipts ('h'):
  // the same receipt can be in both.
  let menuOpen = '';          // the ⋯ menu that is open, kept through a redraw
  function menuItems(rid, r, where) {
    const items = [];
    if (sorts()) {
      (r.splits || []).forEach(s => items.push('<button type="button" ' +
        'onclick="rcMenuClose(); rcUndo(\'' + rid + '\',\'' + safeId(s.id) + '\')">↩ Undo — take it off ' +
        esc(splitPlace(s)) + '</button>'));
      // Read wrong (Jonah, 26 Oct 2026: a tailgate handle set read as "two
      // handles"): read its email once more by today's rules. Only while
      // nothing on it is sorted -- functions/receipts.py read_again.
      if (!(r.splits || []).length && (r.mail || []).length && stageOf(r).id === 'tosort') {
        items.push('<button type="button" onclick="rcMenuClose(); rcReadAgain(\'' + rid + '\')">📖 Read it again</button>');
      }
      // A bill the reader took for a receipt (its own button when it says
      // Owed, cardHtml): to Invoices to pay until it is paid.
      if (!(r.splits || []).length && stageOf(r).id === 'tosort' && !owedOf(r)) {
        items.push('<button type="button" onclick="rcMenuClose(); rcNotPaid(\'' + rid + '\')">💸 Not paid yet — to Invoices to pay</button>');
      }
      // In All receipts (a card in To sort has the button itself).
      if (where === 'h' && markable(r)) {
        items.push('<button type="button" onclick="rcMenuClose(); rcNotReceipt(\'' + rid + '\')">🚫 ' + notWord(r) + '</button>');
      }
    }
    return items;
  }
  let readingAgain = '';      // the receipt being read again, one at a time
  window.rcReadAgain = async function (rid) {
    if (!sorts() || !window.YDClaude || readingAgain) return;
    readingAgain = rid;
    showToast('Reading the email again…', 30000);
    try {
      const out = await window.YDClaude.post('/receipts/read-again', { id: rid });
      showToast('📖 Read again' + (out && out.summary ? ': ' + String(out.summary).slice(0, 120) : '') + (out && out.filed ? ' · it filed itself' : ''), 6000);
    } catch (e) {
      showToast(String((e && e.message) || e).slice(0, 160), 7000);
    } finally {
      readingAgain = '';
    }
  };
  // The owner's alone (rules). `small`: a row in All receipts, where it is
  // the bin and nothing more.
  function deleteBtn(rid, small) {
    return owner() ? '<button type="button" class="btn btn-sm rc-del"' +
      (small ? ' title="Delete this receipt" aria-label="Delete this receipt"' : '') +
      ' onclick="rcDelete(\'' + rid + '\')">' + (small ? '🗑' : '🗑 Delete') + '</button>' : '';
  }
  function menuHtml(where, rid, r) {
    const items = menuItems(rid, r, where);
    if (!items.length) return '';
    const key = where + rid;
    return '<details class="rc-menu" data-menu="' + key + '"' + (menuOpen === key ? ' open' : '') +
        ' ontoggle="rcMenuToggled(this)">' +
      '<summary class="rc-menu-btn" title="More" aria-label="More for this receipt">⋯</summary>' +
      '<div class="rc-menu-list">' + items.join('') + '</div></details>';
  }
  function chipsHtml(where, rid, r) {
    const list = r.splits || [];
    if (!list.length) return '';
    const opens = menuItems(rid, r, where).length > 0;
    return '<span class="rc-chips">' + list.map(s => {
      const n = (s.lines || []).length, amt = money((s.cents || 0) + (s.taxCents || 0));
      const title = (n ? n + ' line' + (n === 1 ? '' : 's') + (s.taxCents ? ' + tax' : '') + ', ' : '') + amt +
        (opens ? ' — tap for Undo' : '');
      // Put there by itself, from a photo sent in for it (autoSort). In All
      // receipts the row's status chip carries the tick (✓ Filed); a card
      // still to sort ticks each part already filed.
      // A subcontractor's bill also says whose property it was for (subs.js).
      const forWho = destOf(s) === 'sub' && window.YDSubs && YDSubs.clientOf ? YDSubs.clientOf(r.id ? r : Object.assign({ id: rid }, r)) : '';
      const inner = (where === 'c' ? '✓ ' : '') + splitWhere(s) + (forWho ? ' <span class="rc-chip-auto">' + esc(forWho) + '</span>' : '') +
        (s.auto ? ' <span class="rc-chip-auto">by itself</span>' : '') + (list.length > 1 ? ' <span class="rc-chip-amt">' + amt + '</span>' : '');
      return opens
        ? '<button type="button" class="rc-chip" title="' + esc(title) + '" onclick="rcMenuOpen(\'' + where + rid + '\')">' + inner + '</button>'
        : '<span class="rc-chip" title="' + esc(title) + '">' + inner + '</span>';
    }).join('') + '</span>';
  }
  // One menu open at a time; remembered so a receipt arriving (a redraw)
  // does not snap it shut under the finger.
  window.rcMenuToggled = function (box) {
    const key = box.getAttribute('data-menu') || '';
    if (box.open) {
      menuOpen = key;
      document.querySelectorAll('details.rc-menu[open]').forEach(d => { if (d !== box) d.open = false; });
    } else if (menuOpen === key) menuOpen = '';
  };
  window.rcMenuOpen = function (key) {
    const box = document.querySelector('details.rc-menu[data-menu="' + safeId(key) + '"]');
    if (box) { box.open = true; const first = box.querySelector('.rc-menu-list button'); if (first) first.focus(); }
  };
  window.rcMenuClose = function () {
    menuOpen = '';
    document.querySelectorAll('details.rc-menu[open]').forEach(d => { d.open = false; });
  };
  // A tap anywhere else, or Escape, closes it -- the way any menu does.
  document.addEventListener('click', e => {
    if (!menuOpen) return;
    const t = e.target;
    if (t && t.closest && (t.closest('details.rc-menu') || t.closest('.rc-chip'))) return;
    window.rcMenuClose();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !menuOpen) return;
    const box = document.querySelector('details.rc-menu[open]');
    window.rcMenuClose();
    // Back on the ⋯ it was opened from, for a keyboard.
    const btn = box && box.querySelector('summary');
    if (btn) btn.focus();
  });

  function cardHtml(r, jobs) {
    const rid = safeId(r.id);
    const at = splitOf(r);
    const free = freeLines(r);
    const tickedSet = new Set(tickedLines(rid, r));
    const pick = startJob(rid, r);
    const sug = r.suggest && jobs.find(j => j.id === r.suggest.jobId);
    const owed = owedOf(r);
    const split = isSplit(rid, r);
    const to = dest[rid] || defaultDest(r);
    // Lines still to place -- or a receipt with no lines at all, which goes whole.
    const sortable = free.length > 0 || (!(r.lines || []).length && !(r.splits || []).length);
    // An email with no itemised lines gets its one line named after the
    // summary (functions/receipts.py lines_from), so the summary above it
    // said the same sentence twice: shown once, as the line.
    const plain = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);
    const lines = r.lines || [];
    const summary = r.summary && !(lines.length === 1 && plain(lines[0].name) === plain(r.summary)) ? esc(r.summary) + ' ' : '';
    // "the order names <the customer>" beside the customer's own name read
    // the name twice over.
    const why = /^the order names /i.test(String((r.suggest || {}).why || '')) ? 'named on the order' : String((r.suggest || {}).why || '');
    return '<div class="rc-card" id="rc_' + rid + '">' +
      '<div class="rc-top">' +
        '<span class="rc-vendor">' + esc(r.vendor || (r.unread ? 'Receipt photo' : 'Receipt')) + '</span>' +
        (r.orderNo ? '<span class="rc-tag">#' + esc(r.orderNo) + '</span>' : '') + joinedHtml(r) +
        '<span class="rc-tag">' + fmtDateMD(r.date) + '</span>' +
        (owed ? '<span class="rc-tag rc-owed">Owed</span>' : '') + tagChipsHtml(r) +
        (r.unread ? '<span class="rc-total muted" title="Not read yet">—</span>' : '<span class="rc-total">' + money(r.totalCents) + '</span>') +
      '</div>' +
      '<div class="rc-sum">' + summary +
        '<span class="muted">' + (summary ? '· ' : '') + esc(KIND[r.kind] || 'Other') + '</span></div>' +
      foreignHtml(r) + noteHtml(r, 'c') +
      sentForHtml(r) + shotHtml(r, rid) + unreadHtml(r, rid) +
      (r.whose === 'unsure' && !r.sentFor ? '<div class="rc-note">Claude was not sure this one is for the business.</div>' : '') +
      (sug && free.length && to === 'job' && !r.sentFor ? '<div class="rc-suggest">Looks like <b>' + jobNameHtml(sug.name, sug.est) + '</b>' +
        (why ? ' — ' + esc(why) : '') + '</div>' : '') +
      (split && free.length ? '<div class="rc-hint">Tick the lines for one place, add them, then do the rest.' +
        ((r.splits || []).length ? '' : ' <button class="rc-link" onclick="rcSplit(\'' + rid + '\', false)">All one place after all</button>') +
        '</div>' : '') +
      '<div class="rc-lines">' +
        (r.lines || []).map((_, i) => lineHtml(rid, r, i, at, tickedSet.has(i), split)).join('') +
        (r.taxCents ? '<div class="rc-line rc-taxrow' + (split ? '' : ' rc-plain') + '">' + (split ? '<span></span>' : '') +
          '<span class="rc-lname">Sales tax' +
          (split && free.length ? ' <span class="muted">(shared by value)</span>' : '') +
          '</span><span class="rc-lamt">' + money(r.taxCents) + '</span></div>' : '') +
      '</div>' +
      (!split && free.length > 1 && sorts() ?
        '<button class="rc-link" onclick="rcSplit(\'' + rid + '\', true)">Split it up (some lines one place, some another)</button>' : '') +
      ((r.splits || []).length ? '<div class="rc-chipline">' + chipsHtml('c', rid, r) + '</div>' : '') +
      (sortable && sorts() ? destHtml(rid, r, to) + assignHtml(rid, r, to, jobs, pick, tickedSet, free) : '') +
      '<div class="rc-foot">' +
        (r.link ? '<a class="btn btn-sm" href="' + esc(r.link) + '" target="_blank" rel="noopener">Open the email</a>' : '') +
        tagBtn('c', rid) + noteBtn('c', rid, r) + notBtns(rid, r, owed) + deleteBtn(rid) + menuHtml('c', rid, r) +
      '</div>' +
      tagEditHtml('c', rid, r) + noteEditHtml('c', rid, r) +
      qbHtml(r, rid) +
    '</div>';
  }

  // Paid in another country's money: what was printed, and that the dollars
  // are that day's rate, not the card's own (functions/receipts.py _in_dollars).
  function foreignHtml(r) {
    const f = r && r.foreign;
    if (!f || !f.currency) return '';
    const n = Number(f.total) || 0;
    return '<div class="rc-hint">💱 ' + esc(n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + f.currency) +
      ' on the receipt. The dollars are ' + (f.day ? 'the exchange rate on ' + fmtDateMD(f.day) : 'a rough exchange rate') +
      ', so your card may show a little more or less.</div>';
  }

  // The invoice of an order, joined to the order's receipt by the email
  // reader rather than made a second one (functions/receipts.py
  // _same_order): its number, and what it came to when that differs (a card
  // fee added on the invoice).
  function joinedHtml(r, plain) {
    return (r.joined || []).filter(j => j && j.no).map(j => {
      const more = j.totalCents && j.totalCents !== r.totalCents ? ' ' + money(j.totalCents) : '';
      const title = 'Same purchase: ' + (j.docType === 'receipt' ? 'receipt' : 'invoice') + ' #' + j.no + more +
        ' — joined to this one so it is counted once';
      return plain ? ' + #' + esc(j.no) + more
        : '<span class="rc-tag" title="' + esc(title) + '">+ #' + esc(j.no) + more + '</span>';
    }).join('');
  }

  // An invoice still owed, read before bills had a place of their own (or
  // one the reader took for a receipt) -- not once Paid was tapped on it.
  const owedOf = r => !!r && r.paid === false && r.docType === 'invoice' && !r.paidOn;
  // 🚫 Not a receipt on every card with nothing put anywhere yet, and 💸 Not
  // paid yet beside it on one that says Owed.
  function notBtns(rid, r, owed) {
    if (!sorts() || !markable(r)) return '';
    return (owed ? '<button type="button" class="btn btn-sm" onclick="rcNotPaid(\'' + rid + '\')">💸 Not paid yet</button>' : '') +
      '<button type="button" class="btn btn-sm" onclick="rcNotReceipt(\'' + rid + '\')">🚫 ' + notWord(r) + '</button>';
  }

  // Where it is going: one chip each, the first already picked from what
  // Claude said the purchase was.
  function destHtml(rid, r, to) {
    return '<div class="rc-dest">' + DEST.map(([k, label]) =>
      '<button class="rc-dest-chip' + (k === to ? ' on' : '') + '" onclick="rcDest(\'' + rid + '\', \'' + k + '\')">' +
      label + '</button>').join('') + '</div>';
  }
  // And what goes with that choice: the job, the vehicle, or just the button.
  function assignHtml(rid, r, to, jobs, pick, tickedSet, free) {
    const n = tickedSet.size === free.length ? '' : tickedSet.size + ' ';
    const btn = words => '<button class="btn btn-sm btn-filled" onclick="rcAssign(\'' + rid + '\')">' + words + '</button>';
    if (to === 'job') {
      return '<div class="rc-assign">' +
        '<select class="searchable" id="rcJob_' + rid + '" onchange="rcPickJob(\'' + rid + '\', this.value)">' +
          '<option value="">Which job?</option>' +
          jobs.filter(j => !j.dead || j.id === pick || (r.suggest && r.suggest.jobId === j.id)).map(j => '<option value="' + safeId(j.id) + '"' + (j.id === pick ? ' selected' : '') + '>' +
            esc(jobLabel(j)) + '</option>').join('') +
        '</select>' + btn('Add ' + n + 'to job') + '</div>';
    }
    if (to === 'vehicle') {
      const gear = gearList();
      if (!gear.length) return '<div class="rc-note">No vehicles on the Equipment tab yet' +
        (ydCan('equipment', 'see') ? ' — add them there first.' : ' that you can see.') + '</div>';
      const cur = chosenGear[rid] || '';
      return '<div class="rc-assign">' +
        '<select onchange="rcPickGear(\'' + rid + '\', this.value)">' +
          '<option value="">Which vehicle or machine?</option>' +
          gear.map(g => '<option value="' + safeId(g.id) + '"' + (g.id === cur ? ' selected' : '') + '>' +
            esc(g.name || 'Machine') + '</option>').join('') +
        '</select>' +
        // A service on a vehicle needs its odometer (ODOMETER_FROM); a
        // machine on hours, or fuel, doesn't.
        (odoAsked(r) ? '<input class="rc-odo-in" id="rcOdoNew_' + rid + '" inputmode="numeric" autocomplete="off"' +
          ' placeholder="Odometer at the service" aria-label="Odometer at the service"' +
          ' value="' + esc(odoDraft['new_' + rid] === SKIP_ODO ? '' : odoDraft['new_' + rid] || '') + '"' +
          ' oninput="rcOdoTyped(\'new_' + rid + '\', this.value)"' +
          ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();rcAssign(\'' + rid + '\')}">' : '') +
        btn('Add ' + n + 'to vehicle') +
        (odoAsked(r) ? '<button type="button" class="link-btn rc-odo-skip" onclick="rcAssignNoOdo(\'' + rid + '\')">' +
          'Not a service — no odometer</button>' : '') + '</div>';
    }
    if (to === 'personal') {
      return '<div class="rc-assign">' + btn('Mark ' + (n || ((r.splits || []).length ? 'the rest ' : '')) + 'personal') + '</div>' +
        '<div class="rc-hint">Kept under All receipts → 👤 Personal. Never counted as a business cost or sent to QuickBooks.</div>';
    }
    if (to === 'loan') {
      return '<div class="rc-assign">' + btn('Add ' + n + 'to loan payments') + '</div>' +
        '<div class="rc-hint">Counted under All receipts → 🏦 Loans, by the lender’s name, and sent to QuickBooks like ' +
        'any receipt, home loans included.</div>';
    }
    if (to === 'card') {
      return '<div class="rc-assign">' + btn('Add ' + n + 'to credit card payments') + '</div>' +
        '<div class="rc-hint">Kept under All receipts → 💳 Card payments and sent to QuickBooks like any receipt. ' +
        'Not added into what the business spent: what was bought on the card has receipts of its own.</div>';
    }
    if (to === 'sub') {
      // The owner picks which of his subcontractors (the one whose name the
      // store has, to start with); anyone else files it by the store's name.
      const subs = subsKnown();
      const cur = chosenSub[rid] != null ? chosenSub[rid] : ((subMatch(r) || {}).id || '');
      return '<div class="rc-assign">' +
        (subs.length ? '<select class="rc-sub-pick" onchange="rcPickSub(\'' + rid + '\', this.value)">' +
          subs.map(s => '<option value="' + safeId(s.id) + '"' + (s.id === cur ? ' selected' : '') + '>' +
            esc(s.name || 'Subcontractor') + '</option>').join('') +
          '<option value=""' + (cur ? '' : ' selected') + '>' + esc((r.vendor || '').trim() || 'This store') +
            ' (not set up under Subcontractors)</option>' +
        '</select>' : '') +
        btn('Add ' + n + 'to subcontractor') + '</div>';
    }
    if (to === 'aside') {
      // The whole of what is left: being set aside is the receipt's, not a line's.
      const rest = (r.splits || []).length || (isSplit(rid, r) && tickedSet.size < free.length);
      return '<div class="rc-assign rc-aside">' +
        '<input class="rc-why" id="rcWhy_' + rid + '" list="rcWhyIdeas" maxlength="300" autocomplete="off"' +
          ' placeholder="Why is it set aside?" value="' + esc(asideWhy[rid] || '') + '"' +
          ' oninput="rcWhyTyped(\'' + rid + '\', this.value)"' +
          ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();rcAssign(\'' + rid + '\')}">' +
        btn(rest ? 'Set the rest aside' : 'Set it aside') + '</div>' +
        '<div class="rc-hint">Set aside counts nowhere. All receipts → Set aside keeps it, with this note.</div>';
    }
    return '<div class="rc-assign">' + btn('Add ' + n + 'to ' + DEST_NAME[to].toLowerCase()) + '</div>';
  }
  // A set-aside receipt's note, as it reads.
  const asideText = r => r.skippedBy === 'claude' ? 'Personal (Claude)' : (WHY[r.skipWhy] || r.skipWhy || '');

  // One line in All receipts: what it was, when, what it came to, and where
  // it went -- the jobs it was put on, or why it was set aside.
  // A receipt photo goes on to QuickBooks by itself (functions/receipts.py
  // forward_to_qb; Jonah, 15 Oct 2026): said here, with the photo, and Send
  // to QuickBooks when it did not go. compact: the one-line row.
  // A receipt from email says so only once it has been sent, or tried
  // (settings/receipts.forwardEmails; receipts.py forward_email).
  // Kept from QuickBooks: filed only where it must not go (Personal:
  // stages.js noQb) -- the server holds those back too (receipts.py
  // _not_for_qb; keep the two the same). A loan payment goes like any
  // receipt (Jonah, 10 Nov 2026), and so does paying off the credit card,
  // which is off the books but not kept from QuickBooks (stages.js).
  function notForQb(r) {
    const st = stageOf(r);
    // A bill still to pay, or not a receipt at all: never.
    return !!(st.noQb || st.id === 'topay' || st.id === 'notreceipt');
  }
  function qbHtml(r, rid, compact) {
    const f = r.qbForward || null;
    // Filed as Personal and never sent: it is not meant
    // to go, so it is not "not in QuickBooks yet" either -- only its photo
    // is offered.
    if (!(f && f.ok) && notForQb(r)) {
      return r.photoPath && !compact ? '<div class="rc-qb"><button class="btn btn-sm" onclick="rcViewPhoto(\'' + rid + '\')">🖼 Photo</button></div>' : '';
    }
    if (!r.photoPath && r.source !== 'photo') return f && f.via === 'email' ? qbEmailHtml(r, rid, f, compact) : '';
    if (compact) return f && f.ok ? '<span class="rc-tag rc-qb-ok" title="Sent to QuickBooks">📤 QB</span>' : '';
    return '<div class="rc-qb">' +
      (r.photoPath ? '<button class="btn btn-sm" onclick="rcViewPhoto(\'' + rid + '\')">🖼 Photo</button>'
        : r.photoGone ? '<span class="rc-tag">🧹 Photo cleared ' + fmtDateMD(String(r.photoGone.at || '').slice(0, 10)) +
          (r.photoGone.why === 'personal' ? '' : ' — QuickBooks has it') + '</span>' : '') +
      qbPhotoWords(r, rid, f) +
    '</div>';
  }
  // Where a photo stands with QuickBooks, in words, and what can be done.
  function qbPhotoWords(r, rid, f) {
    const btn = (fn, label) => sorts() ? '<button class="btn btn-sm" onclick="' + fn + '(\'' + rid + '\')">' + label + '</button>' : '';
    if (f && f.ok) return '<span class="rc-tag rc-qb-ok">' + (f.byHand ? '📤 You put it in QuickBooks yourself'
      : '📤 Sent to QuickBooks ' + fmtDateMD(String(f.at || '').slice(0, 10))) + '</span>' + qbHasWords(r);
    if (f && f.held) return '<span class="rc-tag rc-owed">Held — not sent to QuickBooks until you say</span>' +
      btn('rcQbAnyway', '📤 It’s a business receipt — send it');
    if (f && f.held && !toSortNow(r)) return '<span class="rc-tag">📤 On its way to QuickBooks</span>';
    if (f && f.stuck) return '<span class="rc-tag rc-owed" title="' + esc(f.error || '') + '">Didn’t reach QuickBooks — ' +
      esc(plainQbWhy(f.error)) + '</span>' +
      (r.photoPath ? btn('rcToQb', '📤 Try again') : '') + btn('rcQbByHand', '✓ I put it in QuickBooks myself');
    if (f && f.nextAt) return '<span class="rc-tag">📤 On its way to QuickBooks — trying again by itself ' +
      esc(timeWords(f.nextAt)) + '</span>' + (r.photoPath ? btn('rcToQb', '📤 Send it now') : '');
    if (!f && (r.unread || (toSortNow(r) && !(r.splits || []).length))) return '<span class="muted">Goes to QuickBooks once it’s read or sorted (never if it’s Personal)</span>';
    return '<span class="rc-tag rc-owed">Not in QuickBooks yet' + (f && f.error ? ' — ' + esc(f.error) : '') + '</span>' +
      (r.photoPath ? btn('rcToQb', '📤 Send to QuickBooks') : '');
  }
  // What QuickBooks itself said at the last season check (qbHas).
  function qbHasWords(r) {
    const h = r.qbHas;
    if (!h) return '';
    return h.entityId ? '<span class="rc-tag rc-qb-ok" title="Checked ' + esc(String(h.at || '').slice(0, 10)) + '">✓ In QuickBooks’ books</span>'
      : h.found ? '<span class="rc-tag">Waiting in QuickBooks’ For review — accept it there</span>'
      : '<span class="rc-tag">Not in QuickBooks’ books at the last check — maybe not accepted from For review yet</span>';
  }
  // "at 3:40 PM" today, else "on Dec 16".
  function timeWords(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return 'soon';
    if (d.getTime() <= Date.now()) return 'in a few minutes';
    return d.toDateString() === new Date().toDateString()
      ? 'at ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      : 'on ' + d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  // One he forwarded to QuickBooks himself before Job Hub got to it
  // (`byHand`, receipts.py _sent_by_hand) is not sent a second time.
  function qbEmailHtml(r, rid, f, compact) {
    if (compact) return f.ok ? '<span class="rc-tag rc-qb-ok" title="' + (f.byHand ? 'You forwarded it to QuickBooks yourself'
      : 'Its email was sent to QuickBooks') + '">📤 QB</span>' : '';
    return '<div class="rc-qb">' +
      (f.ok ? '<span class="rc-tag rc-qb-ok">' + (f.byHand ? '📤 You forwarded it to QuickBooks yourself'
        : '📤 Email sent to QuickBooks ' + fmtDateMD(String(f.at || '').slice(0, 10))) + '</span>'
        : '<span class="rc-tag rc-owed">Not in QuickBooks yet' + (f.error ? ' — ' + esc(f.error) : '') + '</span>' +
          (sorts() ? '<button class="btn btn-sm" onclick="rcToQb(\'' + rid + '\')">📤 Send to QuickBooks</button>' : '')) +
    '</div>';
  }
  // (Was rcPhoto, which the camera button below also defined -- the later
  // one won, and 🖼 Photo opened the camera instead of the picture.)
  //
  // Opened over the screen, in Job Hub itself. It used to open a new browser
  // tab once Storage had answered with the photo's address -- by then the tap
  // no longer counted as one, and a phone blocks such a tab without a word:
  // the button did nothing.
  const photoUrls = {};        // Storage path -> its address, once asked
  const photoUrl = path => photoUrls[path] ? Promise.resolve(photoUrls[path])
    : window.YDStore ? window.YDStore.url(path).then(u => (photoUrls[path] = u))
    : Promise.reject(new Error('Not ready yet'));
  let photoOpen = 0;           // which opening an answer belongs to
  function photoWindow(title) {
    let v = el('rcPhotoView');
    if (!v) {
      v = document.createElement('div');
      v.id = 'rcPhotoView';
      // modal-overlay: Esc and the phone's Back close it (app.js).
      v.className = 'modal-overlay jp-viewer rc-photo-view';
      v.setAttribute('role', 'dialog');
      v.setAttribute('aria-label', 'Receipt photo');
      v.onclick = ev => { if (ev.target === v || ev.target.classList.contains('jp-v-img')) rcPhotoClose(); };
      document.body.appendChild(v);
    }
    v.innerHTML = '<div class="jp-v-top"><span class="jp-v-who">🧾 ' + esc(title) + '</span>' +
        '<button type="button" class="jp-v-x modal-close" onclick="rcPhotoClose()" aria-label="Close">&times;</button></div>' +
      '<div class="jp-v-img"><span>Opening the photo…</span></div><div class="jp-v-bar"></div>';
    v.classList.add('active');
    return { v: v, mine: ++photoOpen };
  }
  function photoInto(w, src, link) {
    if (w.mine !== photoOpen) return;
    const img = document.createElement('img');
    img.alt = 'The receipt photo';
    img.onload = () => { if (w.mine === photoOpen) w.v.querySelector('.jp-v-img').replaceChildren(img); };
    img.onerror = () => photoFailed(w);
    img.src = src;
    if (link) w.v.querySelector('.jp-v-bar').innerHTML = '<a class="btn" href="' + esc(src) + '" target="_blank" rel="noopener">Full size</a>';
  }
  function photoFailed(w, e) {
    if (w.mine !== photoOpen) return;
    w.v.querySelector('.jp-v-img').textContent = e && e.code === 'storage/object-not-found' ? 'The photo itself is missing from Job Hub'
      : e && e.code === 'storage/unauthorized' ? 'You can’t see receipt photos with this sign-in'
      : 'The photo could not be opened — try again with signal';
  }
  window.rcPhotoClose = function () {
    photoOpen++;
    const v = el('rcPhotoView');
    if (v) { v.classList.remove('active'); v.innerHTML = ''; }
  };
  window.rcViewPhoto = function (rid) {
    const r = receipts[rid];
    if (!r || !r.photoPath) return;
    const w = photoWindow((r.vendor || 'Receipt photo') + ' · ' + fmtDateMD(r.date) + (r.addedByName ? ' · from ' + r.addedByName : ''));
    photoUrl(r.photoPath).then(u => photoInto(w, u, true), e => photoFailed(w, e));
  };
  // The picture itself on a receipt Claude couldn't read (Jonah, 23 Dec
  // 2026: "i need to be able to view the photo inside job hub when this
  // happens"): there is nothing else on it to sort it by. Tap for all of it.
  function shotHtml(r, rid) {
    if (!r.unread || !r.photoPath) return '';
    const u = photoUrls[r.photoPath];
    return '<button type="button" class="rc-shot" onclick="rcViewPhoto(\'' + rid + '\')" aria-label="See the whole receipt photo">' +
      '<img alt="" data-shot="' + esc(r.photoPath) + '"' + (u ? ' src="' + esc(u) + '"' : ' hidden') + '>' +
      '<span>🖼 Tap to see the photo</span></button>';
  }
  // After a draw: the pictures whose address is not known yet are asked for.
  function fillShots() {
    document.querySelectorAll('#rcList img[data-shot]:not([src])').forEach(img => {
      photoUrl(img.dataset.shot).then(u => { img.src = u; img.hidden = false; },
        e => console.warn('[receipts] photo not shown:', (e && e.code) || e));
    });
  }
  window.rcToQb = async function (rid) {
    if (!sorts() || !window.YDClaude) return;
    showToast('Sending it to QuickBooks…');
    try {
      await window.YDClaude.post('/receipts/qb-send', { id: rid });
      showToast('📤 Sent to QuickBooks');
    } catch (e) {
      showToast('Not sent: ' + String((e && e.message) || e).slice(0, 120), 6000);
    }
  };
  // He put it in QuickBooks himself; or one Claude turned away is a receipt
  // after all, sent now (receiptphotos.mark).
  async function qbMark(rid, how, busy, done) {
    if (!sorts() || !window.YDClaude) return;
    showToast(busy);
    try {
      await window.YDClaude.post('/receipts/qb-send', { id: rid, how });
      showToast(done);
    } catch (e) {
      showToast('Not done: ' + String((e && e.message) || e).slice(0, 120), 6000);
    }
  }
  window.rcQbByHand = async function (rid) {
    if (!(await ydConfirm('It leaves Not in QuickBooks yet and isn’t sent again.',
        { title: 'You put this receipt in QuickBooks yourself?', ok: 'Yes, it’s in' }))) return;
    qbMark(rid, 'byHand', 'Noting it…', '✓ Noted — it’s in QuickBooks');
  };
  window.rcQbAnyway = function (rid) { qbMark(rid, 'anyway', 'Sending it to QuickBooks…', '📤 Sent to QuickBooks'); };
  // A photo kept unread: Claude reads it again now (receiptphotos.read_kept).
  const readingPhoto = {};
  window.rcReadPhoto = async function (rid) {
    if (!sorts() || !window.YDClaude || readingPhoto[rid]) return;
    readingPhoto[rid] = true;
    redraw(true);
    showToast('Claude is reading the photo…');
    try {
      const r = await window.YDClaude.post('/receipts/read-photo', { id: rid });
      showToast('📖 Read: ' + (r.vendor || 'Receipt') + ' ' + money(r.totalCents) +
        (r.filed ? ' — filed under ' + r.filed : r.auto === 'ready' ? ' — going on ' + (r.name || 'its place') : ''), 6000);
    } catch (e) {
      showToast('Still not read: ' + String((e && e.message) || e).slice(0, 120), 6000);
    }
    delete readingPhoto[rid];
    redraw(true);
  };
  // Under the "Needs you" of a photo kept unread: read it again, or (held)
  // say it is a receipt or not.
  function unreadHtml(r, rid) {
    const u = r.unread;
    if (!u || !sorts()) return '';
    const held = !!(r.qbForward && r.qbForward.held);
    // (Its photo and, held, "It's a receipt — send it" are on the card's
    // QuickBooks line below.)
    return '<div class="rc-unread">' +
      (u.nextReadAt && !held ? '<span class="muted">Claude reads it again by itself ' + esc(timeWords(u.nextReadAt)) + '.</span> ' : '') +
      '<button class="btn btn-sm" onclick="rcReadPhoto(\'' + rid + '\')"' + (readingPhoto[rid] ? ' disabled' : '') + '>' +
        (readingPhoto[rid] ? 'Reading…' : '📖 Read it again') + '</button>' +
    '</div>';
  }

  // ------------------------------------------- not in QuickBooks yet
  //
  // Jonah, 15 Dec 2026: "if they dont work after the retry they go to a
  // folder for me to see why they arent sending". A receipt photo whose send
  // failed after all its tries (qbForward.stuck), or that Claude turned away
  // and is held for him (qbForward.held) -- KEEP THE SAME as
  // receiptphotos.not_in_qb. At the top of Receipts, with why, and on Home.
  const isPhotoRc = r => !!r && (r.source === 'photo' || !!r.photoPath);
  // Sent in before the server began sending again by itself: never sent by
  // itself (it may have been entered by hand since), shown instead.
  // KEEP THE SAME as receiptphotos.py SWEEP_FROM.
  const QB_SWEEP_FROM = '2026-12-15';
  // Still to sort and maybe a household's: not sent before a person says
  // (receiptphotos.py _waits_for_personal).
  function waitsForPersonal(r) {
    if (!toSortNow(r) || (r.splits || []).length) return false;
    const to = (r.sentFor && r.sentFor.to) || '';
    return to === 'personal' || (!to && r.whose === 'personal' && r.kind !== 'loan_payment');
  }
  function notInQb(r) {
    if (!isPhotoRc(r) || notForQb(r) || isAside(r)) return '';
    const q = r.qbForward || {};
    if (q.ok) return '';
    // Filed by a person since: on its way within the hour.
    if (q.held) return toSortNow(r) ? 'held' : '';
    if (q.stuck) return 'stuck';
    return String(r.createdAt || '') < QB_SWEEP_FROM && r.photoPath && !waitsForPersonal(r) ? 'old' : '';
  }
  // Why a send failed, in words (receiptphotos.py plain_why keeps the same).
  function plainQbWhy(error) {
    const e = String(error || '');
    if (/No QuickBooks receipt address/i.test(e)) return 'QuickBooks’ receipt address isn’t set (Receipts → QuickBooks)';
    if (/no photo kept|404|Not Found/i.test(e)) return 'the photo itself is missing from Job Hub';
    if (/Gmail said 40[13]|invalid_grant|unauthori[sz]ed|access token/i.test(e)) return 'Job Hub’s Gmail sign-in needs fixing';
    if (/Gmail said (5\d\d|429)|timed? ?out|connection|temporar/i.test(e)) return 'Gmail couldn’t be reached to send it';
    return 'the email to QuickBooks didn’t go';
  }
  const qbTrying = r => isPhotoRc(r) && !notInQb(r) && !notForQb(r) && !isAside(r) && !!r.qbForward &&
    !r.qbForward.ok && !r.qbForward.stuck && (!r.qbForward.held || !toSortNow(r)) && !waitsForPersonal(r) &&
    String(r.createdAt || '') >= QB_SWEEP_FROM;
  function notInQbHtml() {
    if (!sorts()) return '';
    const all = allReceipts();
    const list = all.filter(r => notInQb(r)).sort(byNewest);
    const trying = all.filter(qbTrying).length;
    if (!list.length && !trying) {
      // Nothing stuck: said so, so an empty box never reads as "never checked".
      const since = Date.now() - 30 * 864e5;
      const went = all.filter(r => isPhotoRc(r) && r.qbForward && r.qbForward.ok && Date.parse(r.qbForward.at || '') >= since).length;
      return went ? '<div class="rc-qb-allok">✓ Every receipt photo sent in has gone to QuickBooks — ' + went + ' in the last 30 days</div>' : '';
    }
    return '<div class="rc-notinqb" id="rcNotInQb"><div class="rc-notinqb-head"><b>⚠️ Not in QuickBooks yet</b>' +
        (list.length ? ' — ' + list.length : '') + '</div>' +
      (list.length ? '<p class="hint">Receipt photos that didn’t get to QuickBooks by themselves, each with why.</p>' +
        list.map(notInQbRow).join('') : '') +
      (trying ? '<p class="muted">' + (list.length ? trying + ' more' : trying) + ' on ' + (trying === 1 ? 'its' : 'their') +
        ' way by ' + (trying === 1 ? 'itself' : 'themselves') + ' — Job Hub keeps trying for about 5 hours before one shows here.</p>' : '') +
    '</div>';
  }
  function notInQbRow(r) {
    const rid = safeId(r.id), q = r.qbForward || {}, held = notInQb(r) === 'held', old = notInQb(r) === 'old';
    const who = r.addedByName ? 'from ' + esc(r.addedByName) + ' · ' : '';
    return '<div class="rc-nq-row">' +
      '<div class="rc-nq-top"><b>' + esc(r.vendor || (r.unread ? 'Receipt photo, not read yet' : 'Receipt')) + '</b>' +
        '<span class="muted"> · ' + who + fmtDateMD(r.date) + (r.totalCents ? ' · ' + money(r.totalCents) : '') + '</span></div>' +
      '<div class="rc-nq-why">' + (held ? (r.unread && r.unread.kind === 'unread' ? esc(q.error || 'Claude couldn’t read it') + ' — held until you say, in case it’s personal'
            : 'Claude says: ' + esc((r.unread && r.unread.why) || q.error || 'it may not be a receipt') + ' — held until you say')
        : old ? 'Job Hub never sent this one (it came in before Dec 15). Unless you entered it in QuickBooks yourself, send it.'
        : '<span title="' + esc(q.error || '') + '">Job Hub tried for about 5 hours: ' + esc(plainQbWhy(q.error)) + '</span>') + '</div>' +
      shotHtml(r, rid) +
      '<div class="rc-nq-btns">' +
        (r.photoPath ? '<button class="btn btn-sm" onclick="rcViewPhoto(\'' + rid + '\')">🖼 Photo</button>' : '') +
        (held ? '<button class="btn btn-sm" onclick="rcQbAnyway(\'' + rid + '\')">📤 It’s a business receipt — send it</button>' +
            (window.YDAuth && YDAuth.isOwner ? '<button class="btn btn-sm" onclick="rcNqPersonal(\'' + rid + '\')">👤 Personal — don’t send</button>' : '') +
            '<button class="btn btn-sm" onclick="rcNotReceipt(\'' + rid + '\')">🚫 Not a receipt</button>'
          : (r.photoPath ? '<button class="btn btn-sm" onclick="rcToQb(\'' + rid + '\')">' + (old ? '📤 Send it' : '📤 Try again') + '</button>' : '') +
            '<button class="btn btn-sm" onclick="rcQbByHand(\'' + rid + '\')">✓ I put it in QuickBooks myself</button>') +
        (r.unread ? '<button class="btn btn-sm" onclick="rcReadPhoto(\'' + rid + '\')"' + (readingPhoto[rid] ? ' disabled' : '') + '>' +
          (readingPhoto[rid] ? 'Reading…' : '📖 Read it again') + '</button>' : '') +
      '</div></div>';
  }
  // A held photo that is his own: filed under Personal, never sent.
  window.rcNqPersonal = function (rid) {
    const r = receipts[rid];
    if (!r || !(window.YDAuth && YDAuth.isOwner)) return;
    assignElsewhere(rid, r, 'personal', { name: DEST_NAME.personal || 'Personal' });
  };
  // The count for Home and the push's tap (home.js, app.js).
  window.rcOpenNotInQb = function () {
    if (typeof switchTab === 'function') switchTab('receipts');
    setTimeout(() => {
      const box = el('rcNotInQb');
      if (box) { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); box.classList.add('flash'); setTimeout(() => box.classList.remove('flash'), 1600); }
    }, 250);
  };

  // ------------------------------------------- the end of a season
  //
  // Jonah, 15 Dec 2026: "at the end of each season once we verify every
  // receipt ive uploaded to the hub made it to quickbooks we can delete them
  // off the job hub storage." The owner's: a year's photos, QuickBooks asked
  // which it has on an entered expense (receiptphotos.qb_check), and only
  // those deleted (the receipt and its lines stay). Personal photos never go
  // to QuickBooks: kept for his yearly look at spending, deleted apart.
  let seasonYear = String(new Date().getFullYear());
  let seasonBusy = '';
  function seasonPhotos() {
    return allReceipts().filter(r => isPhotoRc(r) && String(r.date || '').slice(0, 4) === seasonYear);
  }
  function seasonHtml() {
    if (!(window.YDAuth && window.YDAuth.isOwner)) return '';
    const all = allReceipts().filter(isPhotoRc);
    if (!all.length) return '';
    const years = Array.from(new Set(all.map(r => String(r.date || '').slice(0, 4)).filter(y => /^\d{4}$/.test(y)))).sort().reverse();
    if (years.indexOf(seasonYear) === -1 && years.length) seasonYear = years[0];
    const ph = seasonPhotos();
    const kept = ph.filter(r => r.photoPath);
    const personal = kept.filter(r => notForQb(r) && !notReceiptNow(r) && stageOf(r).id !== 'topay');
    const biz = kept.filter(r => personal.indexOf(r) === -1 && !notReceiptNow(r));
    // QuickBooks itself has it on an entered expense: only those are cleared.
    // One he said he put in himself is kept -- QuickBooks can't confirm it,
    // and the photo may be the only copy (receiptphotos.delete_photos).
    const inBooks = biz.filter(r => r.qbHas && r.qbHas.entityId);
    const byHand = biz.filter(r => inBooks.indexOf(r) === -1 && r.qbForward && r.qbForward.byHand);
    const rest = biz.filter(r => inBooks.indexOf(r) === -1 && byHand.indexOf(r) === -1);
    const review = rest.filter(r => r.qbHas && r.qbHas.found);
    const missing = rest.filter(r => r.qbHas && !r.qbHas.found);
    // Sent in since the last check (or never checked): not counted as missing.
    const unchecked = rest.filter(r => !r.qbHas);
    const checked = biz.map(r => (r.qbHas && r.qbHas.at) || '').filter(Boolean).sort().pop() || '';
    const gone = ph.filter(r => !r.photoPath && r.photoGone).length;
    const list = (rows, title) => rows.length ? '<details class="rc-season-list"><summary>' + title + ' (' + rows.length + ')</summary>' +
      rows.sort(byNewest).map(r => '<div class="rc-season-row"><span>' + esc(r.vendor || 'Receipt photo') + '</span><span class="muted">' +
        fmtDateMD(r.date) + (r.totalCents ? ' · ' + money(r.totalCents) : '') + '</span>' +
        (r.photoPath ? '<button class="btn btn-sm" onclick="rcViewPhoto(\'' + safeId(r.id) + '\')">🖼</button>' : '') + '</div>').join('') +
      '</details>' : '';
    return '<div class="rc-season"><div class="rc-season-head"><b>🧹 Season cleanup — receipt photos</b>' +
        '<span class="rc-season-years">' + years.map(y => '<button class="rc-dest-chip' + (y === seasonYear ? ' on' : '') +
          '" onclick="rcSeasonYear(\'' + y + '\')">' + y + '</button>').join('') + '</span></div>' +
      '<p class="hint">Photos stay in Job Hub until QuickBooks has each one on an entered expense; then they can be cleared ' +
        'to free up space. The receipt and its lines stay either way.</p>' +
      '<div class="rc-season-sum">' + kept.length + ' photo' + (kept.length === 1 ? '' : 's') + ' kept for ' + seasonYear +
        (gone ? ' · ' + gone + ' already cleared' : '') + '<br>' +
        (checked ? '✓ ' + inBooks.length + ' in QuickBooks’ books · ' + review.length + ' waiting in its For review · ' +
          missing.length + ' not found <span class="muted">(checked ' + esc(fmtDateMD(checked.slice(0, 10))) + ')</span>' +
          (unchecked.length ? ' · ' + unchecked.length + ' not checked yet' : '')
          : 'QuickBooks not asked yet') +
        (byHand.length ? '<br>' + byHand.length + ' you said you put in QuickBooks yourself — kept, as QuickBooks can’t confirm them' : '') +
        (personal.length ? '<br>👤 ' + personal.length + ' personal (never sent to QuickBooks — kept for your yearly look at spending)' : '') +
      '</div>' +
      list(missing, 'Not found in QuickBooks’ books — maybe not accepted from For review yet') +
      list(review, 'Waiting in QuickBooks’ For review — accept them there, then check again') +
      list(personal, 'Personal photos') +
      '<div class="rc-season-btns">' +
        '<button class="btn btn-sm" onclick="rcSeasonCheck()"' + (seasonBusy ? ' disabled' : '') + '>' +
          (seasonBusy === 'check' ? 'Asking QuickBooks…' : '1. 🔍 Check QuickBooks') + '</button>' +
        (inBooks.length ? '<button class="btn btn-sm btn-danger" onclick="rcSeasonDelete(false)"' + (seasonBusy ? ' disabled' : '') + '>' +
          (seasonBusy === 'delete' ? 'Clearing…' : '2. 🧹 Clear the ' + inBooks.length + ' photo' + (inBooks.length === 1 ? '' : 's') +
          ' QuickBooks has') + '</button>' : '') +
        (personal.length ? '<button class="btn btn-sm" onclick="rcSeasonDelete(true)"' + (seasonBusy ? ' disabled' : '') + '>' +
          '3. 🧹 Clear the ' + personal.length + ' personal photo' + (personal.length === 1 ? '' : 's') + ' (after your yearly look)</button>' : '') +
      '</div></div>';
  }
  window.rcSeasonYear = function (y) { seasonYear = String(y); redraw(true); };
  window.rcSeasonCheck = async function () {
    if (!(window.YDAuth && window.YDAuth.isOwner) || seasonBusy || !window.YDClaude) return;
    seasonBusy = 'check'; redraw(true);
    try {
      const r = await window.YDClaude.post('/receipts/qb-photos-check', { year: seasonYear });
      showToast('QuickBooks has ' + (r.inBooks || 0) + ' of ' + ((r.photos || 0) - (r.personal || 0)) + ' on entered expenses · ' +
        (r.forReview || 0) + ' in For review · ' + (r.notFound || 0) + ' not found', 8000);
    } catch (e) {
      showToast('QuickBooks couldn’t be asked: ' + String((e && e.message) || e).slice(0, 120), 7000);
    }
    seasonBusy = ''; redraw(true);
  };
  window.rcSeasonDelete = async function (personal) {
    if (!(window.YDAuth && window.YDAuth.isOwner) || seasonBusy || !window.YDClaude) return;
    const kept = seasonPhotos().filter(r => r.photoPath && !notReceiptNow(r));
    const rows = personal ? kept.filter(r => notForQb(r) && stageOf(r).id !== 'topay')
      : kept.filter(r => r.qbHas && r.qbHas.entityId && !notForQb(r));
    if (!rows.length) return;
    const ok = await ydConfirm(personal
      ? 'These were never sent to QuickBooks. Only clear them once you’ve done your yearly look at spending. The receipts and their lines stay in Job Hub; the pictures can’t be brought back.'
      : 'QuickBooks has each of these photos on an entered expense. The receipts and their lines stay in Job Hub; the pictures here can’t be brought back.',
      { title: 'Clear ' + rows.length + (personal ? ' personal' : '') + ' receipt photo' + (rows.length === 1 ? '' : 's') + ' from ' + seasonYear + '?',
        ok: 'Clear them', danger: true });
    if (!ok) return;
    seasonBusy = 'delete'; redraw(true);
    try {
      const r = await window.YDClaude.post('/receipts/photos-delete', { ids: rows.map(x => x.id), personal: !!personal });
      showToast('🧹 ' + (r.deleted || 0) + ' photo' + (r.deleted === 1 ? '' : 's') + ' cleared' + (r.left ? ' · ' + r.left + ' left as they were' : ''), 7000);
    } catch (e) {
      showToast('Not cleared: ' + String((e && e.message) || e).slice(0, 120), 7000);
    }
    seasonBusy = ''; redraw(true);
  };
  // Where the photos go: QuickBooks' receipt address (Settings → receipts in
  // QuickBooks, or the Intuit Assist "+expenses" address). Owner only.
  function qbAddressHtml() {
    if (!(window.YDAuth && window.YDAuth.isOwner)) return '';
    const to = state && state.qbForwardTo;
    const fwdOn = !!(state && state.forwardEmails === true);
    const waiting = to ? emailsToSend().length : 0;
    return '<div class="rc-qbaddr">📤 Receipt photos go to QuickBooks' +
      (to ? ' at <b>' + esc(to) + '</b>' : ' — <b>no address set</b>, so they stay here') +
      ' <button class="link-btn" onclick="rcQbAddress()">' + (to ? 'Change' : 'Set it') + '</button></div>' +
      (to ? '<div class="rc-qbaddr"><label><input type="checkbox"' + (fwdOn ? ' checked' : '') +
        ' onchange="rcFwdEmails(this.checked)"> Forward email receipts to QuickBooks</label> ' +
        '<span class="muted">' + (fwdOn ? '— each business receipt goes once, at the weekly read' : '— off: you forward them yourself') +
        '</span>' + (waiting ? ' · ' + waiting + ' from the last ' + FWD_DAYS + ' days not sent yet ' +
          '<button class="btn btn-sm" onclick="rcFwdRecent()"' + (fwdBusy ? ' disabled' : '') + '>' +
          (fwdBusy ? 'Sending…' : '📤 Send the ones from the last ' + FWD_DAYS + ' days now') + '</button>' : '') +
        '</div>' : '') +
      (state && state.labelsNeedPermission ? '<div class="rc-note">🏷 Gmail labels ("receipts", "Rebate Receipts MNRDS") ' +
        'need one permission: Admin console → Security → API controls → Domain-wide delegation → the Job Hub row → add ' +
        '<b>https://www.googleapis.com/auth/gmail.modify</b>. Receipts are still read meanwhile; the ones already ' +
        'read are labelled once it is added.</div>' : '');
  }
  // Email receipts the server would send with "Send the ones from the last
  // 14 days now" -- the same test as receipts.py forward_emails(days=14):
  // from email (not a photo), not sent yet, not set aside, not filed only
  // as Personal (notForQb), with an email from after
  // reading started and inside the 14 days.
  const FWD_DAYS = 14;
  let fwdBusy = false;
  function emailsToSend() {
    const start = Date.parse((state && state.since) || '');
    if (isNaN(start)) return [];
    const floor = Math.max(start, Date.now() - FWD_DAYS * 864e5);
    return allReceipts().filter(r => !r.photoPath && r.source !== 'photo' && !isAside(r) && !notForQb(r) &&
      !(r.qbForward && r.qbForward.ok) && (r.mail || []).some(m => m && m.id && (m.at || 0) >= floor));
  }
  window.rcFwdEmails = function (on) {
    if (!(window.YDAuth && window.YDAuth.isOwner)) return;
    state = Object.assign({}, state || {}, { forwardEmails: !!on });
    Promise.resolve(window.YDDb.put('settings', 'receipts', { forwardEmails: !!on }))
      .catch(e => console.warn('[receipts] switch not yet on the server:', e && (e.code || e.message)));
    showToast(on ? 'Email receipts will go to QuickBooks at the weekly read' : 'Email receipts stay with you — not forwarded');
    redraw(true);
  };
  window.rcFwdRecent = async function () {
    if (!(window.YDAuth && window.YDAuth.isOwner) || fwdBusy || !window.YDClaude) return;
    const n = emailsToSend().length;
    if (!n || !(await ydConfirm('Each goes once.', { title: 'Send ' + n + ' receipt email' + (n === 1 ? '' : 's') + ' to QuickBooks now?', ok: 'Send them' }))) return;
    if (fwdBusy) return;
    fwdBusy = true; redraw(true);
    try {
      const out = await window.YDClaude.post('/receipts/qb-forward-recent', {});
      if (out.busy) showToast('Email is being read right now — try again in a few minutes');
      else if (out.noAddress) showToast('Set the QuickBooks address first');
      else showToast('📤 ' + (out.forwarded || 0) + ' sent to QuickBooks' +
        (out.forwardFailed ? ' · ' + out.forwardFailed + ' could not go (see each receipt)' : '') +
        (out.forwardLeft ? ' · ' + out.forwardLeft + ' more next time' : ''), 6000);
    } catch (e) {
      showToast('Not sent: ' + String((e && e.message) || e).slice(0, 120), 6000);
    }
    fwdBusy = false; redraw(true);
  };
  window.rcQbAddress = async function () {
    if (!(window.YDAuth && window.YDAuth.isOwner)) return;
    const was = (state && state.qbForwardTo) || '';
    const isAddress = v => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v);
    const typed = await ydPrompt('Leave it blank and photo receipts are not sent to QuickBooks.', was, {
      title: 'QuickBooks receipts address', type: 'email', ok: 'Save',
      check: v => !v.trim() || isAddress(v.trim()) ? '' : 'That is not an email address' });
    if (typed === null) return;
    const to = typed.trim();
    if (to && !isAddress(to)) return;
    state = Object.assign({}, state || {}, { qbForwardTo: to || null });
    Promise.resolve(window.YDDb.put('settings', 'receipts', { qbForwardTo: to || null }))
      .catch(e => console.warn('[receipts] address not yet on the server:', e && (e.code || e.message)));
    redraw();
  };

  function rowHtml(r) {
    const rid = safeId(r.id);
    const st = stageOf(r);
    const aside = st.id === 'aside', legacy = st.legacy || '';
    const legacyName = legacy === 'sub' ? ((subMatch(r) || {}).name || 'Subcontractor') : WHY[r.skipWhy];
    // Its one status, first: To sort (part filed, when some lines are),
    // Filed -- with when and by whom -- or Set aside. An old receipt set
    // aside "as overhead" before the shop was a place says the shop here.
    const where = window.YDStages.chip(st, {
      detail: legacy ? (DEST.find(d => d[0] === legacy) || ['', ''])[1].split(' ')[0] + ' ' + (legacyName || DEST_NAME[legacy])
        : st.id === 'tosort' && st.part ? 'part filed' : '' });
    const why = aside ? asideText(r) : '';
    const notOne = st.id === 'notreceipt';
    // Where it went sits in the row as a chip or two, not a bar under it.
    return '<div class="rc-row"><span class="rc-row-main"><b>' + esc(r.vendor || 'Receipt') + '</b> ' +
        '<span class="muted">' + fmtDateMD(r.date) + (r.orderNo ? ' · #' + esc(r.orderNo) : '') + joinedHtml(r, true) + '</span> ' +
        esc(r.summary || '') + (tagsOf(r).length ? ' ' + tagChipsHtml(r) : '') + '</span>' +
        where + chipsHtml('h', rid, r) + qbHtml(r, rid, true) +
        '<span class="rc-row-amt">' + money(r.totalCents) + '</span>' +
        (r.photoPath ? '<button class="btn btn-sm" onclick="rcViewPhoto(\'' + rid + '\')">🖼 Photo</button>' : '') +
        (r.link ? '<a class="btn btn-sm" href="' + esc(r.link) + '" target="_blank" rel="noopener">Email</a>' : '') +
        (aside && sorts() ? '<button class="btn btn-sm" onclick="rcAsideWhy(\'' + rid + '\')" title="Change the note">✎ Why</button>' : '') +
        ((r.status === 'skipped' || notOne) && sorts() ? '<button class="btn btn-sm" onclick="rcPutBack(\'' + rid + '\')">Put back</button>' : '') +
        tagBtn('h', rid) + noteBtn('h', rid, r) + menuHtml('h', rid, r) + deleteBtn(rid, true) +
      '</div>' +
      foreignHtml(r) + noteHtml(r, 'h') +
      (aside ? '<div class="rc-aside-why">' + (why ? 'Why: ' + esc(why) : '<span class="muted">No note for why</span>') + '</div>' : '') +
      // What the mark taught the email reader (rcNotReceipt).
      (notOne ? '<div class="rc-aside-why">' + (r.notReceipt && r.notReceipt.skip ? 'Mail like it is passed over unread.'
        : r.notReceipt && (r.notReceipt.keys || []).length ? 'Shown to Claude as an example — other receipts look like it, so none is passed over by itself.'
        : 'No email to learn from.') + ' Put back undoes it.</div>' : '') +
      tagEditHtml('h', rid, r) + noteEditHtml('h', rid, r);
  }

  function stateHtml() {
    if (!state) return '';
    if (state.needsPermission) {
      return '<div class="rc-note">Reading email is not switched on yet. In the Google Admin console, the ' +
        'Job Hub service needs <b>gmail.readonly</b> added beside gmail.send and gmail.compose.</div>';
    }
    // Claude reads the receipts once a week (functions/receipts.py
    // READ_EVERY_DAYS; Jonah, 9 Oct 2026); orders ready for pickup are read
    // as they come in.
    const t = new Date(state.lastReadAt || state.lastRunAt || '');
    if (isNaN(t)) return '';
    const fmt = d => d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const every = typeof state.readEveryDays === 'number' ? state.readEveryDays : 7;
    const next = new Date(t.getTime() + every * 864e5);
    return '<span class="muted">' + (state.lastReadAt ? 'Receipts last read ' + esc(fmt(t)) +
      ' · next read about ' + esc(fmt(next)) + ' (pickup notices are read as they come in)'
      : 'Email last checked ' + esc(fmt(t))) + '</span>' + lastFoundHtml(fmt);
  }
  // The newest check that brought receipts in, half-hourly or by hand, and
  // how many of them sorted themselves (pullSorted). Worked out from the
  // receipts as they are now, so one sorted since by hand reads as sorted
  // before, not as waiting.
  function lastFoundHtml(fmt) {
    const f = state && state.lastFound;
    if (!f || !Array.isArray(f.ids) || !f.ids.length) return '';
    const t = new Date(f.at || '');
    const words = pullWords(pullSorted(f.ids, f.at));
    if (!words || isNaN(t)) return '';
    return '<span class="muted rc-lastfound">Latest receipts in, ' + esc(fmt(t)) + ': ' + esc(words) + '</span>';
  }

  const byNewest = (a, b) => String(b.date || '').localeCompare(String(a.date || '')) ||
    String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  // Every receipt on the screen: not one deleted a moment ago, while its
  // Undo is showing.
  function allReceipts() {
    return Object.keys(receipts).filter(id => !leaving[id]).map(id => Object.assign({ id }, receipts[id]));
  }

  // The count on the tab, and a dot on More for a phone, where Receipts sits
  // behind More.
  function badges(open) {
    const c = el('rcTabCount');
    if (c) c.textContent = open ? String(open) : '';
    // The dot on More (app.js): Media's count lights it too.
    if (typeof ydMoreDot === 'function') ydMoreDot();
    else if (el('tabMore')) el('tabMore').toggleAttribute('data-dot', open > 0);
    // What More says under "Receipts" when it is opened.
    if (typeof TAB_HINT === 'object') {
      TAB_HINT.receipts = open ? '🟡 ' + open + ' to sort' : 'Purchases from your email — put each on its job';
    }
  }

  // Bills to pay, on Money (money.js) -- only when there are any. Apart from
  // render, which draws every receipt: this is all Money needs.
  function drawPay() {
    const pay = el('rcPaySection');
    if (!pay) return;
    const bills = allReceipts().filter(toPayNow);
    pay.hidden = !loaded || !bills.length;
    const late = bills.filter(r => !r.pulled && stageOf(r).late).length, fresh = bills.filter(r => !r.pulled).length;
    el('rcPayBadge').textContent = fresh ? fresh + (late ? ' · ' + late + ' late' : '') : '';
    el('rcPayList').innerHTML = bills.length ? payHtml(bills) : '';
  }

  function render() {
    const sec = el('rcSection'), hist = el('rcHistorySection'), tab = el('tabReceipts'), pay = el('rcPaySection');
    if (!sec) return;
    const on = !!(window.YDAuth && window.YDAuth.mode === 'cloud' && window.YDAuth.user) && sees();
    sec.hidden = hist.hidden = !on;
    if (tab) tab.hidden = !on;
    if (!on) { badges(0); if (pay) pay.hidden = true; return; }

    const all = allReceipts();
    drawPay();
    // The ones waiting on a person first: a photo that could not go on its
    // job by itself says why at the top of the list.
    const open = all.filter(newToSort).sort((a, b) => (needsYou(b) - needsYou(a)) || byNewest(a, b));
    const old = all.filter(r => toSortNow(r) && r.pulled).sort(byNewest);
    const jobs = jobsList();
    badges(open.length);

    el('rcBadge').textContent = open.length ? open.length + ' to sort' : '';
    el('rcBar').innerHTML =
      (sorts() ? '<button class="btn btn-sm" onclick="rcCheckNow()"' + (checking ? ' disabled' : '') + '>' +
        (checking ? 'Checking email…' : '📧 Check email now') + '</button>' : '') + stateHtml() + qbAddressHtml() +
      notesBarHtml();
    el('rcList').innerHTML = !loaded ? '<p class="empty-msg">Loading receipts…</p>'
      : notInQbHtml() + odoHtml() + (open.length ? open.map(r => cardHtml(r, jobs)).join('')
        : '<p class="empty-msg">Nothing ' + (old.length ? 'new ' : '') + 'to sort. Receipts that arrive by email show up here by themselves.</p>') +
        pulledHtml(old, jobs) + seasonHtml() +
        '<datalist id="rcWhyIdeas">' + WHY_IDEAS.map(w => '<option value="' + esc(w) + '">').join('') + '</datalist>';
    fillShots();
    renderHistory();
  }

  // The year's pull (Jonah, 26 Oct 2026: "pull all receipts from email for
  // this year"; functions/receipts.py marks what it saves `pulled`): bought
  // before Job Hub read his email, so kept under the new mail, folded, a
  // page at a time -- a year of old receipts must not bury this week's, nor
  // the count on the tab.
  function pulledHtml(old, jobs) {
    const p = (state && state.pull) || null;
    const going = !!(p && p.cursor && !p.doneAt);
    if (!old.length && !going) return '';
    const upto = going ? new Date(p.cursor * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
    const n = Math.min(old.length, pullShown);
    return '<div class="rc-pull"><div class="rc-pull-head"><b>📥 Earlier this year</b> — ' +
        (old.length ? old.length + ' to sort' : 'none to sort yet') +
        (going ? ' <span class="muted">· still reading your email: up to ' + esc(upto) + ' so far</span>' : '') + '</div>' +
      '<p class="hint">Bought before Job Hub started reading your email (5 Oct). Put each on its job as usual: its lines go on ' +
        'the job, Materials to Order is ticked with what was paid, and any price that differs from Supplies goes to ' +
        'Supplies → Prices to check. None of these goes to QuickBooks — they are in it already.</p>' +
      old.slice(0, n).map(r => cardHtml(r, jobs)).join('') +
      (n < old.length ? '<button class="btn btn-sm" onclick="rcPullMore()">' +
        (n ? 'Show ' + Math.min(PULL_PAGE, old.length - n) + ' more' : 'Show them, ' + PULL_PAGE + ' at a time') + '</button>' : '') +
      (n ? ' <button class="link-btn" onclick="rcPullFold()">Fold them away</button>' : '') + '</div>';
  }
  window.rcPullMore = function () { pullShown += PULL_PAGE; redraw(true); };
  window.rcPullFold = function () { pullShown = 0; redraw(true); };

  // ------------------------------------------------------------ All receipts

  // Set aside is only ever found here, under its own filter (Jonah, 13 Oct
  // 2026: set-aside receipts "shouldnt exist" in the rest of the screen):
  // All leaves out what was set aside and put nowhere. Personal has its own
  // filter too, and All -- what the business spent -- leaves out a receipt
  // that went only there.
  const VIEWS = PLACE_LIST.reduce((o, p) => (o[p.id] = p.view, o), { all: 'All' });
  VIEWS.skipped = '🗄 Set aside';
  // Marked Not a receipt: only ever here, under its own filter, to put back.
  VIEWS.notreceipt = '🚫 Not receipts';
  let view = 'all';
  // The places the books count (month totals), and what each is called there.
  const PLACES = PLACE_LIST.map(p => p.id).filter(id => !offBooks(id));
  const OFF_BOOKS = PLACE_LIST.map(p => p.id).filter(offBooks);
  const PLACE_NAME = PLACE_LIST.reduce((o, p) => (o[p.id] = p.total, o), {});
  // What a receipt put to one place, tax share included. A receipt set aside
  // as overhead (before 9 Oct), as a subcontractor's bill (before 13 Oct) or
  // as personal (before 21 Oct) counts its unsorted rest as the shop's, the
  // subcontractor's or Personal's.
  function amountTo(r, to) {
    const splits = r.splits || [];
    let c = splits.filter(s => destOf(s) === to).reduce((t, s) => t + (s.cents || 0) + (s.taxCents || 0), 0);
    if (legacyPlace(r) === to) {
      c += Math.max(0, (r.totalCents || 0) - splits.reduce((t, s) => t + (s.cents || 0) + (s.taxCents || 0), 0));
    }
    return c;
  }
  const placed = r => PLACES.reduce((t, p) => t + amountTo(r, p), 0);
  // What a filed receipt cost the business: all of it, but for what went
  // to Personal; set aside, only what was put somewhere first.
  const business = r => isAside(r) ? placed(r)
    : Math.max(0, (r.totalCents || 0) - OFF_BOOKS.reduce((t, p) => t + amountTo(r, p), 0));
  const inAll = r => isAside(r) ? placed(r) > 0 : !notReceiptNow(r) && !stageOf(r).offBooks;
  // A place's own filter: every receipt with something there, whatever it
  // came to (a $0 line still went there).
  const goesTo = (r, p) => stageOf(r).places.indexOf(p) !== -1;
  // A tag's filter ('tag:' + the tag): every receipt carrying it, wherever
  // it went -- one still to sort too, set aside or Personal.
  const viewTag = () => view.indexOf('tag:') === 0 ? view.slice(4) : '';
  const inView = r => viewTag() ? tagsOf(r).indexOf(viewTag()) !== -1
    : view === 'all' ? inAll(r) : view === 'skipped' ? isAside(r) : view === 'notreceipt' ? notReceiptNow(r) : goesTo(r, view);
  window.rcView = function (v) { if (VIEWS[v]) { view = v; histOpen = true; renderHistory(); } };
  window.rcViewTag = function (t) { const tag = cleanTag(t); if (tag) { view = 'tag:' + tag; histOpen = true; renderHistory(); } };
  // Folded until it is wanted (Jonah, 4 Nov 2026: "all receipts section in the
  // receipts tab is massive and doesnt need to be viewable all the time
  // whenever opening that tab"): the tab is for what needs sorting, and the
  // list ran to thousands of pixels under it. The search box stays, and
  // finding something opens it. Opened, only the newest month is unfolded.
  let histOpen = false;
  const monthOpen = Object.create(null);
  window.rcHistToggle = function () {
    histOpen = !histOpen;
    if (!histOpen) {
      view = 'all';
      const box = el('rcSearch');
      if (box) box.value = '';
    }
    renderHistory();
  };
  window.rcMonthToggle = function (d) { monthOpen[d.dataset.month] = d.open; };
  // Typing in the search box redraws only the list under it, so the box keeps
  // its focus and what was typed.
  window.rcSearchNow = function () { renderHistory(); };

  function matches(r, words) {
    if (!words.length) return true;
    const hay = [r.vendor, r.orderNo, r.summary, r.date,
      (r.lines || []).map(l => l.name + ' ' + (l.itemNo || '')).join(' '),
      (r.splits || []).map(x => (x.jobName || x.name || '') + ' ' + (x.est || '') + ' ' + DEST_NAME[destOf(x)]).join(' '),
      tagNames(r), isAside(r) ? 'set aside ' + asideText(r) : '', notReceiptNow(r) ? 'not a receipt' : ''].join(' ').toLowerCase();
    return words.every(w => hay.indexOf(w) !== -1);
  }

  function renderHistory() {
    const wrap = el('rcHistory');
    if (!wrap) return;
    const words = String((el('rcSearch') || {}).value || '').toLowerCase().split(/\s+/).filter(Boolean);
    // A search looks through the older ones too -- once; after a failure only
    // "Try again" asks again (or every redraw would ask, for ever).
    if (words.length && olderState === '') loadOlder();
    const label = key => {
      const d = new Date(key + '-01T12:00:00');
      return isNaN(d) ? 'No date' : d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    };
    const before = since ? label(since.slice(0, 7)) : '';
    const olderHtml = !since || olderState === 'done' ? ''
      : '<p class="hint">' + (olderState === 'loading' ? 'Looking for receipts from before ' + esc(before) + '…'
        : (olderState === 'failed' ? 'Receipts from before ' + esc(before) + ' could not be read just now. '
          : 'Receipts from before ' + esc(before) + ' are not loaded. ') +
          '<button class="link-btn" onclick="rcOlder()">' + (olderState === 'failed' ? 'Try again' : 'Show them') + '</button>') + '</p>';
    // Bills still to pay have their own list above (payHtml).
    const every = allReceipts().filter(r => !toSortNow(r) && !toPayNow(r));
    // A tag's filter looks at the ones still to sort as well.
    const shown = (viewTag() ? allReceipts() : every).filter(r => inView(r) && matches(r, words)).sort(byNewest);
    const aside = every.filter(deletableAside);
    // Counted as sorted: what the business put somewhere -- not what was set
    // aside, nor what went only to Personal.
    const counted = every.filter(inAll).length;
    el('rcHistBadge').textContent = counted ? String(counted) : '';
    const showing = histOpen || !!words.length || view !== 'all';
    const fold = el('rcHistFold');
    if (fold) {
      fold.textContent = showing ? '▾ Fold it' : '▸ Show them';
      fold.setAttribute('aria-expanded', showing ? 'true' : 'false');
    }
    if (!showing) {
      el('rcHistBar').innerHTML = '';
      wrap.innerHTML = '';
      return;
    }
    // The tags on any receipt here, each a filter of its own on a line under
    // the places (the one being looked at stays, even with none left).
    const inUse = Object.create(null);
    allReceipts().forEach(r => tagsOf(r).forEach(t => { inUse[t] = (inUse[t] || 0) + 1; }));
    if (viewTag() && !inUse[viewTag()]) inUse[viewTag()] = 0;
    const tagOrder = allTags().filter(t => t in inUse).concat(Object.keys(inUse).filter(t => allTags().indexOf(t) === -1));
    el('rcHistBar').innerHTML = Object.keys(VIEWS).map(v =>
      '<button class="btn btn-sm' + (view === v ? ' btn-filled' : '') + '" onclick="rcView(\'' + v + '\')">' +
      VIEWS[v] + '</button>').join('') +
      (view === 'skipped' && aside.length && owner()
        ? '<button class="btn btn-sm rc-del" onclick="rcDeleteAside()">🗑 Delete all ' + aside.length + ' set aside</button>' : '') +
      (tagOrder.length ? '<div class="rc-tagbar"><span class="muted">Tags:</span>' + tagOrder.map(t =>
        '<button class="btn btn-sm' + (viewTag() === t ? ' btn-filled' : '') + '" data-tag="' + esc(t) + '"' +
        ' onclick="rcViewTag(this.dataset.tag)">' + esc(tagLabel(t)) + ' <span class="rc-tagn">' + inUse[t] + '</span></button>').join('') +
        '</div>' : '');

    if (!shown.length) {
      wrap.innerHTML = '<p class="empty-msg">' + (words.length ? 'Nothing matches.' : 'Nothing here yet.') + '</p>' + olderHtml;
      return;
    }
    // By month, newest first, each with what it came to -- and, under All,
    // what of it went where (for the books: jobs, vehicles, shop, office,
    // property, subcontractors). What was set aside counts in none of them,
    // nor in All's month total; nor does what went to Personal, whose own
    // filter adds up only that.
    const months = [];
    shown.slice(0, 300).forEach(r => {
      const key = String(r.date || '').slice(0, 7);
      let m = months[months.length - 1];
      if (!m || m.key !== key) { m = { key, rows: [], cents: 0, by: {} }; months.push(m); }
      m.rows.push(r);
      // A tag is on the whole receipt: its whole total -- but a bill not paid
      // yet, or one that is not a receipt, is shown and counts nowhere.
      m.cents += viewTag() && (toPayNow(r) || notReceiptNow(r)) ? 0
        : view === 'skipped' || view === 'notreceipt' || viewTag() ? (r.totalCents || 0)
        : view === 'all' ? business(r) : amountTo(r, view);
      PLACES.forEach(p => { m.by[p] = (m.by[p] || 0) + amountTo(r, p); });
    });
    const split = m => view !== 'all' ? '' : PLACES.filter(p => m.by[p]).map(p =>
      PLACE_NAME[p] + ' ' + money(m.by[p])).join(' · ');
    // A search or a filter shows what it found; the whole list, one month.
    const unfolded = (m, i) => !!words.length || view !== 'all' || (m.key in monthOpen ? monthOpen[m.key] : i === 0);
    wrap.innerHTML = months.map((m, i) =>
      '<details class="rc-month-box" data-month="' + esc(m.key) + '"' + (unfolded(m, i) ? ' open' : '') + ' ontoggle="rcMonthToggle(this)">' +
      '<summary class="rc-month"><span>' + esc(label(m.key)) + '</span><span>' + m.rows.length + ' · ' +
        money(m.cents) + '</span></summary>' +
      (split(m) ? '<div class="rc-month-split">' + esc(split(m)) + '</div>' : '') +
      m.rows.map(rowHtml).join('') + '</details>').join('') +
      (shown.length > 300 ? '<p class="empty-msg">Showing the newest 300 — search to find older ones.</p>' : '') + olderHtml;
  }

  // A snapshot arriving while a job is being chosen would rebuild the list
  // under the person's finger and lose what they typed into the picker. Hold
  // it until they move on. The same for a tag or a note being typed on a row
  // of All receipts.
  function choosing() {
    const a = document.activeElement, sec = el('rcSection'), hist = el('rcHistory'), pay = el('rcPaySection');
    if (!a || a === document.body) return false;
    const typing = a.tagName === 'INPUT' || a.tagName === 'TEXTAREA';
    // Invoices to pay sits apart from both, on Money: a note typed on one
    // of its bills is as much under way.
    return !!((sec && sec.contains(a)) || (hist && hist.contains(a) && typing) || (pay && pay.contains(a) && typing));
  }
  function redraw(force) {
    const p = el('panel-receipts');
    if (!p || !p.classList.contains('active')) {
      // Off screen, only the counts on the tab and on More need to be right.
      deferred = true;
      badges(allReceipts().filter(newToSort).length);
      if (window.YDMoney && YDMoney.showing('pay') && (force || !choosing())) drawPay();
      return;
    }
    if (!force && choosing()) {
      deferred = true;
      return;
    }
    deferred = false;
    render();
  }
  document.addEventListener('focusout', () => {
    if (deferred) setTimeout(() => { if (!choosing()) redraw(); }, 0);
  });
  // The job list comes from jobs, which arrive and change on their own.
  document.addEventListener('yd-jobs-changed', () => { redraw(); autoSoon(); });
  window.addEventListener('online', () => autoSoon());

  // ------------------------------------------------------------ data

  async function loadState() {
    // Kept with the owner's settings; an admin simply does not see it.
    try { state = await window.YDDb.get('settings', 'receipts'); } catch (e) { state = null; }
  }

  // One receipt as known from wherever it was heard of, the live lists first.
  function settle(id) {
    const d = recent[id] || toSort[id] || older[id];
    if (d) receipts[id] = d; else delete receipts[id];
  }
  function take(src, changes) {
    changes.forEach(c => {
      if (c.type === 'removed') {
        delete src[c.id];
        // Sorted, and recent: the recent list's own change (no longer 'new')
        // is on its way. Settling now would put back its stale 'new' copy and
        // flash the receipt back into To sort.
        if (src === toSort && recent[c.id] && recent[c.id].status === 'new') return;
        if (src === recent) delete older[c.id];
        // Sorted (or deleted) and dated before `since`: no live list has it
        // any more. Kept as this device last had it -- its own change is
        // already on it -- and read again to be sure.
        if (src === toSort && !recent[c.id]) {
          const mine = receipts[c.id];
          if (mine && mine.status !== 'new') older[c.id] = mine; else delete older[c.id];
          readAgain(c.id);
        }
      } else {
        src[c.id] = c.data;
        if (older[c.id]) older[c.id] = c.data;
      }
      settle(c.id);
    });
  }
  function readAgain(id) {
    const at = since;
    Promise.resolve(window.YDDb.get('receipts', id)).then(d => {
      if (at !== since || toSort[id] || recent[id]) return;
      if (d) older[id] = d; else delete older[id];
      settle(id);
      redraw();
    }).catch(() => {});
  }
  // The receipts dated before `since`, read once (not watched: nothing new
  // arrives that far back).
  function loadOlder() {
    if (!since || olderState === 'loading' || olderState === 'done' || !window.YDDb || !window.YDDb.listWhere) return;
    olderState = 'loading';
    const at = since;
    window.YDDb.listWhere('receipts', 'date', '<', at).then(got => {
      if (at !== since) return;               // signed out (or in again) meanwhile
      Object.keys(got).forEach(id => { older[id] = got[id]; settle(id); });
      olderState = 'done';
      renderHistory();
    }).catch(e => {
      if (at !== since) return;
      olderState = 'failed';
      console.warn('[receipts] older ones not read:', (e && e.code) || e);
      renderHistory();
    });
  }
  window.rcOlder = function () { if (olderState !== 'loading') { olderState = ''; loadOlder(); renderHistory(); } };

  function stop() {
    unsubs.forEach(u => { try { u(); } catch (e) {} });
    clearTimeout(foodTimer);
    unsubs = []; receipts = {}; state = null; loaded = false;
    forgetLeaving();
    toSort = {}; recent = {}; older = {}; since = ''; olderState = '';
    toSortHeard = false; recentHeard = false;
  }
  function start() {
    stop();
    since = (new Date().getFullYear() - 1) + '-01-01';
    // Loaded: the to-sort list has answered, and the recent one from the
    // server. (A filtered watch is told nothing when the server only confirms
    // what the cache had, so for that one any answer counts.)
    const heard = n => {
      loaded = toSortHeard && recentHeard;
      if (n || loaded) redraw();
      // Subcontractors (subs.js) file their own bills out of this list.
      document.dispatchEvent(new CustomEvent('yd-receipts'));
      // Photos sent in for a job, read cleanly: onto it (autoSort).
      if (loaded) autoSoon();
      // Food on the ones still waiting: to Crew amenities (foodSweep).
      if (loaded) foodSoon();
    };
    unsubs.push(window.YDDb.watchWhere('receipts', 'status', 'new', changes => {
      toSortHeard = true;
      take(toSort, changes);
      heard(changes.length);
    }, () => { toSortHeard = true; heard(1); }));
    const onRecent = (changes, meta) => {
      if (meta && meta.fromCache === false) recentHeard = true;
      take(recent, changes);
      heard(changes.length);
    };
    // An older firebase-init.js (a phone that picked up this file first, on
    // one bar) has no watchFrom: then every receipt is "recent", as before.
    unsubs.push(window.YDDb.watchFrom
      ? window.YDDb.watchFrom('receipts', 'date', since, onRecent, () => { recentHeard = true; heard(1); })
      : window.YDDb.watch('receipts', onRecent, () => { recentHeard = true; heard(1); }));
    if (window.YDAuth && window.YDAuth.isOwner) loadState().then(() => redraw());
  }

  // Opening Receipts also re-reads when email was last checked: the half-
  // hourly run may have changed it (switched on, say) since the app opened.
  window.YDReceipts = {
    // Invoices to pay, for Money (money.js).
    renderPay: () => { if (sees()) drawPay(); },
    all: () => {
      if (!Object.keys(leaving).length) return receipts;
      const out = {};
      Object.keys(receipts).forEach(id => { if (!leaving[id]) out[id] = receipts[id]; });
      return out;
    },
    // A photo that could not go where it was sent by itself (home.js).
    needsYou: needsYou,
    // doubles.js: a job's costs changed, and a receipt waiting to sort put on it.
    changeJob: changeJob,
    // subs.js: a subcontractor's bill for a job's line, put on it by itself
    // (`auto`, with `said`: why, for the toast) -- the whole of it, whatever
    // lines are ticked on this screen, as a photo sent in for a job goes.
    fileOnJob: (rid, jobId, auto) => {
      if (!receipts[rid]) return null;
      if (auto) { delete ticked[rid]; delete splitting[rid]; }
      return addToJob(rid, receipts[rid], jobId, auto || null);
    },
    // Bills not paid yet (Invoices to pay), for Home.
    toPay: () => allReceipts().filter(toPayNow),
    // Vehicle receipts still without the odometer: how many (Home), and a
    // receipt's vehicle lines missing it (the truck's page, equipment.js).
    odometerNeeded: () => (sorts() ? odoItems().length : 0),
    // Receipt photos that didn't reach QuickBooks by themselves (Home).
    notInQb: () => (sorts() ? allReceipts().filter(r => notInQb(r)).length : 0),
    odometerMissing: r => odoMissing(r),
    // A receipt's tags by name, for the app's search (search.js).
    tagNames: tagNames,
    // A place's name (Money → Books check's spending table).
    placeName: id => DEST_NAME[id] || '',
    loaded: () => loaded,
    // A Monthly bill just said where its store's receipts go (monthlybills.js).
    fileWaiting: fileWaiting,
    render: () => {
      redraw(true);
      if (window.YDAuth && window.YDAuth.isOwner && window.YDDb) loadState().then(() => redraw(true));
    },
  };

  let authKey = null;
  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    const on = a.mode === 'cloud' && !!a.user && sees();
    const k = on ? (a.key || a.user.uid + ':' + a.role) : null;
    if (k !== authKey) {
      authKey = k;
      if (on && window.YDDb) start(); else stop();
    }
    // Anyone signed in may photograph a receipt (the server checks again).
    const member = a.mode === 'cloud' && !!a.user;
    document.querySelectorAll('.rc-photo-btn').forEach(b => { b.hidden = !member; });
    render();
  });

  // ------------------------------------------------------ a paper receipt
  //
  // 📷 Add a receipt: the camera, then the server reads the photo the way an
  // emailed receipt is read (receipts.py from_photo) and it lands in Receipts.
  //
  // Every photo says where it is for (Jonah, 15 Oct 2026: "receipts uploaded
  // when someone is clocked into a job auto go to that job. If theyre
  // clocked out or into anything that isnt a clients job they have to input
  // which specific job its for"):
  //   - from a job's own page (the Job tab, the crew job page):
  //     that job, nothing to ask;
  //   - clocked into a client's job: that job, said on the bar for a few
  //     seconds with Change before it goes;
  //   - otherwise (clocked out, or on Labor, Snow, Receipts, a storm): a
  //     window asks first -- which job, or not for a job (a vehicle or fuel,
  //     the shop, the office) -- and the camera opens on the answer.
  // A clean read for a job then goes on the job by itself (autoSort above).
  const HOLD_MS = 6000;
  let nextFor = null;          // where the photo about to be taken is for
  function clockedJob() {
    const u = me();
    const all = window.YDClock && YDClock.entries ? YDClock.entries() : {};
    const e = u && Object.values(all).find(x => x && x.uid === u.uid && x.status === 'running' && x.kind === 'job');
    if (!e || !e.targetId) return null;
    const b = boardJobs().find(j => j.id === e.targetId);
    return { forTo: 'job', jobId: e.targetId, how: 'clock',
             forName: (b && b.name) || (YDClock.label ? YDClock.label(e) : '') || 'the job' };
  }
  const BOARD_STAGE = { booked: 'Booked', scheduled: 'Booked', inprogress: 'In progress', complete: 'Finished' };
  // The jobs anyone may file a receipt to: the crew's job list (jobBoard),
  // which the office has too; bids are not on it. Each says its estimate #,
  // price and stage under the name (Jonah, 10 Nov 2026), read off the job
  // itself by whoever sees the jobs. The crew's phone has the board, which
  // carries neither a number nor a price, and their own copies of the booked
  // jobs (crewjobs.js, the number their Jobs tab shows): the number and
  // whether it is booked, in progress or finished (BOARD_STAGE), no price.
  function boardJobs() {
    const b = (window.YDClock && YDClock.board && YDClock.board()) || {};
    const docs = {}, crewEst = {};
    if (sees() && typeof loadAllJobs === 'function') loadAllJobs().forEach(d => { if (d && d._id) docs[d._id] = d; });
    else if (window.YDCrewJobs && YDCrewJobs.list) {
      try { YDCrewJobs.list().forEach(j => { if (j && j.id && j.est) crewEst[j.id] = String(j.est); }); } catch (e) { /* no copies yet */ }
    }
    const partsOf = (id, e, est) => (docs[id] ? pickParts(docs[id], true)
      : [est ? '#' + est : '', BOARD_STAGE[e.status] || ''].filter(Boolean));
    let list = Object.keys(b).filter(id => b[id]).map(id => {
      const est = String(b[id].est || b[id].estimateNumber || crewEst[id] || '');
      return { id, name: String(b[id].name || 'Job'), est: est, what: String(b[id].what || ''), status: b[id].status || '',
               parts: partsOf(id, b[id], est) };
    });
    // The office before the board has come down: its own jobs.
    if (!list.length && sees()) list = jobsList().filter(j => j.status !== 'quoting' && !j.dead)
      .map(j => ({ id: j.id, name: j.name, est: j.est, what: '', status: j.status, parts: j.parts }));
    const order = { inprogress: 0, booked: 1, scheduled: 1, complete: 3 };
    const rank = j => (order[j.status] != null ? order[j.status] : 2);
    return list.sort((a, c) => (rank(a) - rank(c)) || a.name.localeCompare(c.name));
  }
  function openCamera() {
    let inp = el('rcPhotoInput');
    if (!inp) {
      inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*'; inp.id = 'rcPhotoInput'; inp.hidden = true;
      inp.setAttribute('capture', 'environment');
      inp.onchange = () => sendPhoto(inp.files && inp.files[0]);
      document.body.appendChild(inp);
    }
    inp.value = '';
    inp.click();
  }
  // The button everywhere but a job's own page.
  window.rcPhoto = function () {
    if (!me()) { showToast('Sign in to send a receipt'); return; }
    if (window.YDAuth && YDAuth.lookingAs) { if (window.ydLookOnly) ydLookOnly(); return; }
    const c = clockedJob();
    if (c) { nextFor = Object.assign({ hold: true }, c); openCamera(); return; }
    openFor(null);
  };
  // A job's own page: that job. Not one only typed in and never saved --
  // the server would not find it.
  window.rcPhotoForJob = function (jobId, name) {
    if (!me()) { showToast('Sign in to send a receipt'); return; }
    if (window.YDAuth && YDAuth.lookingAs) { if (window.ydLookOnly) ydLookOnly(); return; }
    jobId = String(jobId || '');
    if (!jobId) { showToast('Open a job first'); return; }
    const b = boardJobs().find(j => j.id === jobId);
    if (!b && typeof readJobBlob === 'function' && !readJobBlob(jobId)) {
      showToast('Save the job first, then add its receipts'); return;
    }
    nextFor = { forTo: 'job', jobId, how: 'page', forName: name || (b && b.name) || 'this job' };
    openCamera();
  };
  // The Job tab's button: the job open in the form.
  window.rcPhotoThisJob = function () {
    const id = typeof currentJobId !== 'undefined' ? currentJobId : '';
    const box = el('customerName');
    window.rcPhotoForJob(id, (box && box.value.trim()) || '');
  };

  // ------------------------------------------- which job is it for?
  //
  // Big buttons, every one in sight (Jonah: buttons, not lists that scroll
  // sideways); a search box when there are many. `changing`: a photo already
  // taken and held on the bar -- the answer goes to it, no camera.
  let changing = null;         // queue id whose place is being changed
  let pickVehicles = false;
  let pickSearch = '';
  let publicGear = null;       // settings/public.equipmentList, for those who do not see Equipment
  let gearLoading = false;
  function forModal() {
    let m = el('rcForModal');
    if (!m) {
      m = document.createElement('div');
      m.className = 'modal-overlay';
      m.id = 'rcForModal';
      m.onclick = ev => { if (ev.target === m) window.rcForClose(); };
      m.innerHTML = '<div class="modal" style="max-width:560px"><div class="modal-head"><h2>🧾 What is this receipt for?</h2>' +
        '<button class="modal-close" onclick="rcForClose()">&times;</button></div><div class="modal-body" id="rcForBody"></div></div>';
      document.body.appendChild(m);
    }
    return m;
  }
  // A vehicle that counts miles was picked: its odometer is asked before the
  // camera opens (ODOMETER_FROM; Jonah, 10 Nov 2026). Fuel skips it.
  let odoFor = null;
  function openFor(queueId) {
    changing = queueId || null;
    pickVehicles = false; pickSearch = ''; odoFor = null;
    forModal().classList.add('active');
    drawFor();
    if (!publicGear && !gearLoading && !gearList().length && window.YDDb) {
      gearLoading = true;
      Promise.resolve(window.YDDb.get('settings', 'public'))
        .then(p => { publicGear = (p && p.equipmentList) || {}; })
        .catch(() => { publicGear = null; })
        .then(() => { gearLoading = false; if (pickVehicles) drawFor(); });
    }
  }
  window.rcForClose = function () {
    const m = el('rcForModal'); if (m) m.classList.remove('active');
    odoFor = null;
    // A held photo whose window was closed without an answer keeps the
    // place it had, and goes.
    if (changing && rq[changing]) { rq[changing].holdUntil = 0; rqKeep(rq[changing]); sendQueued(); }
    changing = null;
  };
  function vehicles() {
    const own = gearList();
    if (own.length) return own.map(g => ({ id: g.id, name: g.name || 'Vehicle' }));
    const src = publicGear || {};
    return Object.keys(src).filter(id => src[id]).map(id => ({ id, name: String(src[id].name || 'Vehicle') }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  function drawFor() {
    const body = el('rcForBody');
    if (!body) return;
    const tap = (args, label, cls) => '<button type="button" class="rc-for-btn' + (cls ? ' ' + cls : '') +
      '" onclick="rcForPick(' + args + ')">' + label + '</button>';
    if (odoFor) {
      body.innerHTML = '<p class="rc-for-lead">What does the odometer on <b>' + esc(odoFor.forName) + '</b> say?</p>' +
        '<input type="text" id="rcForOdo" class="rc-for-find" inputmode="numeric" autocomplete="off" placeholder="Odometer (miles)"' +
          ' onkeydown="if(event.key===\'Enter\'){event.preventDefault();rcForOdoGo(true)}">' +
        '<div class="rc-for-grid">' +
          '<button type="button" class="rc-for-btn on" onclick="rcForOdoGo(true)">' +
            (changing ? '✓ Save the reading' : '📷 Repair or service — take the photo') + '</button>' +
          '<button type="button" class="rc-for-btn" onclick="rcForOdoGo(false)">' +
            (changing ? '⛽ Fuel — no odometer' : '⛽ Fuel — take the photo') + '</button>' +
        '</div>' +
        '<p class="hint">The reading on the day of the repair or service. Fuel doesn’t need one.</p>' +
        '<button type="button" class="link-btn" onclick="rcForBack()">← Back</button>';
      // Straight to the box -- but not on a phone, where the keyboard would
      // cover the buttons before the reading is even looked up.
      if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) {
        const b = el('rcForOdo'); if (b) b.focus();
      }
      return;
    }
    if (pickVehicles) {
      const list = vehicles();
      body.innerHTML = '<p class="rc-for-lead">Which vehicle or machine?</p>' +
        (list.length ? '<div class="rc-for-grid">' + list.map(v => tap('\'vehicle\',\'' + safeId(v.id) + '\'', esc(v.name))).join('') + '</div>'
          : '<p class="muted">' + (gearLoading ? 'Loading the vehicles…' : 'No vehicles listed yet.') + '</p>') +
        '<div class="rc-for-grid">' + tap('\'vehicle\',\'\'', 'Not sure which') + '</div>' +
        '<button type="button" class="link-btn" onclick="rcForBack()">← Back</button>';
      return;
    }
    const all = boardJobs();
    const words = pickSearch.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = j => words.every(w => (j.name + ' ' + j.est + ' ' + j.what + ' ' + (j.parts || []).join(' ')).toLowerCase().indexOf(w) !== -1);
    const open = all.filter(j => j.status !== 'complete' && hit(j)), done = all.filter(j => j.status === 'complete' && hit(j));
    const cur = changing && rq[changing] && rq[changing].forTo === 'job' ? rq[changing].jobId : '';
    // A line breaks between "#1234", "$9,850.00" and "In progress", never
    // inside one, on a phone's narrow button -- and after a dot, which stays
    // with the word before it, never starting the next line.
    const partsHtml = j => ((j.parts || []).length ? '<span class="rc-for-sub rc-for-parts">' +
      j.parts.map((p, i) => '<span>' + esc(p) + (i < j.parts.length - 1 ? ' ·' : '') + '</span>').join(' ') + '</span>' : '');
    const jobBtn = j => tap('\'job\',\'' + safeId(j.id) + '\'', esc(j.name) + partsHtml(j) +
      (j.what ? '<span class="rc-for-sub">' + esc(j.what) + '</span>' : ''), j.id === cur ? 'on' : '');
    const curTo = changing && rq[changing] ? rq[changing].forTo || '' : null;
    body.innerHTML =
      '<p class="rc-for-lead">' + (changing ? 'Where does this receipt go?' : 'Pick where it goes, then take the photo.') + '</p>' +
      // The quickest: no picking at all (Jonah, 15 Dec 2026: "i want the
      // photos to be really quick for uploading, i want you to do most of the
      // sorting for me"). Job Hub files it where the receipt says plainly,
      // else it waits to sort with its best guess (receipts.py from_photo).
      '<div class="rc-for-grid">' + tap('\'claude\',\'\'', '📷 Just take it — Job Hub sorts it' +
        '<span class="rc-for-sub">' + (sees() ? 'Job Hub sorts it; you’re only asked when it can’t tell'
          : 'Jonah sorts what Job Hub can’t') + '</span>', 'rc-for-quick' + (curTo === '' && rq[changing].how === 'claude' ? ' on' : '')) + '</div>' +
      (all.length > 8 ? '<input type="search" id="rcForFind" class="rc-for-find" placeholder="Find a job…" autocomplete="off" value="' +
        esc(pickSearch) + '" oninput="rcForFind(this.value)">' : '') +
      '<div class="rc-for-h">A job</div>' +
      (open.length ? '<div class="rc-for-grid">' + open.map(jobBtn).join('') + '</div>'
        : '<p class="muted">' + (all.length ? 'No open job matches.' : 'No jobs on the list yet.') + '</p>') +
      (done.length ? '<details class="rc-for-done"' + (words.length ? ' open' : '') + '><summary>Finished jobs (' + done.length + ')</summary>' +
        '<div class="rc-for-grid">' + done.map(jobBtn).join('') + '</div></details>' : '') +
      '<div class="rc-for-h">Not for a job</div>' +
      '<div class="rc-for-grid">' +
        tap('\'vehicles\',\'\'', '🚚 A vehicle, machine or fuel') +
        forPlaces().map(p => tap('\'' + p.id + '\',\'\'', esc(p.chip), curTo === p.id ? 'on' : '')).join('') +
      '</div>';
  }
  // Every place a receipt is filed, for whoever sorts receipts (Jonah, 15 Dec
  // 2026: "i need to be able to select equipment, or any of the other
  // options"); the crew, what they buy for: the shop, the office, a
  // machine's upkeep, snow, the crew's food. Personal is his alone.
  const CREW_PLACES = ['shop', 'office', 'upkeep', 'snow', 'amenity'];
  function forPlaces() {
    const owner = !!(window.YDAuth && window.YDAuth.isOwner);
    return PLACE_LIST.filter(p => p.id !== 'job' && p.id !== 'vehicle' &&
      (p.id === 'personal' ? owner : sorts() || CREW_PLACES.indexOf(p.id) !== -1));
  }
  window.rcForFind = function (text) {
    pickSearch = String(text || '');
    drawFor();
    const f = el('rcForFind');
    if (f) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
  };
  window.rcForBack = function () {
    if (odoFor) { odoFor = null; pickVehicles = true; } else pickVehicles = false;
    drawFor();
  };
  window.rcForPick = function (to, id) {
    if (to === 'vehicles') { pickVehicles = true; drawFor(); return; }
    let f;
    if (to === 'job') {
      const j = boardJobs().find(x => x.id === id);
      if (!j) return;
      f = { forTo: 'job', jobId: j.id, how: 'picked', forName: j.name };
    } else if (to === 'vehicle') {
      const v = vehicles().find(x => x.id === id);
      f = { forTo: 'vehicle', equipmentId: v ? v.id : '', how: 'picked', forName: v ? v.name : 'a vehicle' };
      if (v && milesVehicle(v.id)) { odoFor = f; drawFor(); return; }
    } else if (to === 'claude') {
      f = { forTo: '', how: 'claude', forName: 'Job Hub to sort' };
    } else if (to === 'shop' || to === 'office') {
      f = { forTo: to, how: 'picked', forName: to === 'shop' ? 'the shop' : 'the office' };
    } else if (forPlaces().some(p => p.id === to)) {
      f = { forTo: to, how: 'picked', forName: DEST_NAME[to] };
    } else return;
    forPicked(f);
  };
  // The odometer step's two buttons: with the reading, or fuel without one.
  // Still a tap, so a phone opens the camera from it.
  window.rcForOdoGo = function (withReading) {
    const f = odoFor;
    if (!f) return;
    if (withReading) {
      const box = el('rcForOdo'), n = readOdo(box && box.value);
      if (n == null) { showToast('Type what the odometer says, or tap Fuel'); if (box) box.focus(); return; }
      f.odometer = n;
    }
    odoFor = null;
    forPicked(f);
  };
  function forPicked(f) {
    const m = el('rcForModal'); if (m) m.classList.remove('active');
    if (changing && rq[changing]) {
      const it = rq[changing];
      changing = null;
      Object.assign(it, { forTo: '', jobId: '', equipmentId: '', odometer: null, how: '' }, f, { holdUntil: 0 });
      rqKeep(it);
      showToast('🧾 Receipt for ' + f.forName);
      sendQueued();
      return;
    }
    changing = null;
    nextFor = f;
    // Still the same tap: a phone opens the camera only from one.
    openCamera();
  }
  // The bar's Change, for the photo held there.
  window.rcChangeFor = function (id) {
    const it = rq[id];
    if (!it || it.state === 'sending') return;
    it.holdUntil = Date.now() + 10 * 60 * 1000;    // held while the window is open
    openFor(id);
  };

  // ------------------------------------- a photo kept until it has gone
  //
  // A receipt is photographed at the counter or in the truck, often with
  // no signal -- and the photo used to be sent straight away or not at all
  // ("Receipt: No connection"), which lost it. Now it is shrunk and kept on
  // the phone first (IndexedDB, the way job photos are kept: jobphotos.js),
  // then sent; with no signal it waits and goes by itself when the signal
  // comes back, the app comes back on screen, or the person signs in again
  // -- even if the app was closed in between. While any is waiting a small
  // bar says so, instead of a message that is gone in two seconds.
  //
  // Sent at most once at a time, and only by whoever took it (the server
  // files it under the person signed in). A read the server turns down for
  // a reason of its own (not a receipt, say) is not tried again and again:
  // it waits for "Try again" or "Throw away".
  const RQ_DB = 'ydjobhub_receipts', RQ_STORE = 'queue';
  // forTo/jobId/equipmentId/how/forName: where it is for (above);
  // holdUntil: not sent before then -- the few seconds its Change is offered.
  const rq = {};               // id -> { id, by, mediaType, data, forTo, jobId, ..., at, state, error, tries, holdUntil }
  let rqDb = null, rqBusy = false;
  function rqIdb() {
    if (!rqDb) rqDb = new Promise((res, rej) => {
      if (!window.indexedDB) { rej(new Error('no IndexedDB')); return; }
      const r = indexedDB.open(RQ_DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(RQ_STORE, { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return rqDb;
  }
  function rqTx(mode, fn) {
    return rqIdb().then(db => new Promise((res, rej) => {
      const t = db.transaction(RQ_STORE, mode);
      const out = fn(t.objectStore(RQ_STORE));
      t.oncomplete = () => res(out && out.result);
      t.onerror = () => rej(t.error);
    }));
  }
  // Only what is kept is kept: the state words are this visit's.
  // keep / refused / lastError / nextAt: the photo is to be KEPT unread on
  // the server (Claude turned it away, or couldn't read it after its tries),
  // why, and when the next try goes by itself (RETRY_MS).
  const rqKeep = it => rqTx('readwrite', s => s.put({ id: it.id, by: it.by, mediaType: it.mediaType, data: it.data,
    jobId: it.jobId || '', forTo: it.forTo || '', equipmentId: it.equipmentId || '', how: it.how || '', forName: it.forName || '',
    odometer: it.odometer != null ? it.odometer : null, holdUntil: it.holdUntil || 0, at: it.at, tries: it.tries || 0,
    keep: !!it.keep, refused: it.refused || '', lastError: it.lastError || '', nextAt: it.nextAt || 0,
    failed: it.state === 'failed' ? it.error || 'Not read' : '' }))
    .catch(e => console.warn('[receipts] photo kept in memory only:', e));
  const rqDrop = id => rqTx('readwrite', s => s.delete(id)).catch(() => {});
  const rqLoad = () => rqTx('readonly', s => s.getAll()).catch(() => []);
  const myUid = () => ((me() || {}).uid || '');
  const mineWaiting = () => Object.values(rq).filter(it => it.by === myUid());

  async function sendPhoto(f) {
    if (!f) return;
    if (!window.YDSupplies || !window.YDSupplies.shrinkPhoto) { showToast('Not ready yet — try again in a moment'); return; }
    if (!me()) { showToast('Sign in to send a receipt'); return; }
    // Where it is for was settled before the camera opened.
    const where = nextFor || {};
    nextFor = null;
    let photo;
    try { photo = await window.YDSupplies.shrinkPhoto(f); }
    catch (e) { showToast('Receipt: ' + (e.message || e)); return; }
    const it = { id: 'rq' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), by: myUid(),
                 mediaType: photo.mediaType, data: photo.data, forTo: where.forTo || '', jobId: where.jobId || '',
                 equipmentId: where.equipmentId || '', how: where.how || '', forName: where.forName || '',
                 odometer: where.odometer != null ? where.odometer : null,
                 holdUntil: where.hold ? Date.now() + HOLD_MS : 0, at: new Date().toISOString(),
                 state: 'waiting', error: '', tries: 0 };
    rq[it.id] = it;
    await rqKeep(it);
    drawSendBar();
    sendQueued();
  }
  // A held photo goes when its moment is up; one Claude couldn't read goes
  // again when its next try is due (RETRY_MS).
  let holdTimer = null;
  function wakeForHeld() {
    clearTimeout(holdTimer);
    const now = Date.now();
    const next = mineWaiting().map(x => Math.max(x.holdUntil || 0, x.nextAt || 0)).filter(t => t > now).sort((a, b) => a - b)[0];
    if (next) holdTimer = setTimeout(() => sendQueued(), Math.min(next - now + 50, 2147483000));
  }
  const held = it => (it.holdUntil || 0) > Date.now();
  const later = it => (it.nextAt || 0) > Date.now();

  // Jonah, 15 Dec 2026: "there should be automatic retry for phone uploads
  // and if they dont work after the retry they go to a folder for me to see
  // why they arent sending i need to make sure 100% of the receipts i upload
  // make it to quickbooks". A photo the server reached but Claude could not
  // read (busy, a bad moment, the day's limit) is tried again by itself this
  // long after each try, while the app is open (and whenever it comes back on
  // screen); after the last, the photo is KEPT on the server unread
  // (receiptphotos.py keep_unread): it goes to QuickBooks as it is and Claude
  // reads it again later. One Claude turned away for good -- not a receipt,
  // $0, a payment to a person -- is kept at once, held for Jonah to say.
  // A photo Claude read but couldn't make out is kept at once (no point
  // paying to read the same picture again straight away).
  const RETRY_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
  // Kept, but the server could not be reached right: tried again this often.
  const KEEP_AGAIN_MS = 5 * 60 * 1000;
  const TURNED_AWAY = ['notReceipt', 'zero', 'person'];

  // Each of this person's waiting photos, one after another. `again`: the
  // ones the server turned down are tried too (the person asked).
  let rqAgain = false;         // asked again while a run was going: one more run after it
  async function sendQueued(again) {
    if (rqBusy || !me()) { if (rqBusy) rqAgain = rqAgain || 'more'; drawSendBar(); return; }
    rqBusy = true;
    const tried = new Set();
    try {
      // One at a time, each once a run -- including one photographed while
      // the one before it was still on its way.
      for (;;) {
        const it = mineWaiting().find(x => !tried.has(x.id) && !held(x) && (x.state !== 'failed' || again) && (again || !later(x)));
        if (!it) break;
        tried.add(it.id);
        if (navigator.onLine === false || !window.YDClaude) { it.state = 'waiting'; continue; }
        it.state = 'sending'; it.error = '';
        if (again) it.nextAt = 0;
        drawSendBar();
        for (let step = 0; step < 2; step++) {
          try {
            const body = { mediaType: it.mediaType, data: it.data,
              jobId: it.jobId || '', forTo: it.forTo || '', equipmentId: it.equipmentId || '', how: it.how || '',
              odometer: it.forTo === 'vehicle' && it.odometer != null ? it.odometer : null };
            if (it.keep) Object.assign(body, { keep: true, refused: it.refused || '', why: it.lastError || '' });
            const r = await window.YDClaude.post('/receipts/photo', body);
            delete rq[it.id];
            rqDrop(it.id);
            showToast(photoSaid(r, it), 6000);
          } catch (e) {
            const msg = String((e && e.message) || e || '');
            const p = (e && e.payload) || {};
            // No signal (or the sign-in could not be checked without it):
            // waits, and goes by itself.
            // "Could not confirm your sign-in" is claude.js saying the sign-in
            // could not be checked -- on one bar of signal, where the phone
            // still says it is online. It used to wait for a tap instead.
            const offline = navigator.onLine === false || /no connection|network|failed to fetch|load failed|could not confirm your sign-in/i.test(msg) ||
              (e && /network/.test(String(e.code || '')));
            if (offline) { it.state = 'waiting'; it.error = ''; }
            else if (p.refused === 'badPhoto' || (it.keep && e && e.status >= 400 && e.status < 500 && e.status !== 429)) {
              // Not a photo the server can take at all, or keeping it was
              // refused: shown, with Try again and Throw away.
              it.state = 'failed'; it.error = msg.slice(0, 200);
            } else if (it.keep) {
              // Keeping it failed this time (the server busy): again shortly.
              it.state = 'waiting'; it.error = ''; it.nextAt = Date.now() + KEEP_AGAIN_MS;
            } else {
              it.tries = (it.tries || 0) + 1;
              it.lastError = msg.slice(0, 200);
              // Read but not made out (400, no reason to refuse it): the
              // same photo would read the same way again, so it is kept now
              // and Claude tries later on its own -- no reads paid for here.
              const unreadable = e && e.status === 400 && !p.refused;
              if (TURNED_AWAY.indexOf(p.refused) !== -1 || unreadable || it.tries > RETRY_MS.length) {
                // Turned away for good, or out of tries: kept unread now.
                it.keep = true; it.refused = TURNED_AWAY.indexOf(p.refused) !== -1 ? p.refused : '';
                it.nextAt = 0; it.state = 'sending';
                rqKeep(it);
                continue;
              }
              it.state = 'waiting'; it.error = ''; it.nextAt = Date.now() + RETRY_MS[it.tries - 1];
            }
            rqKeep(it);
          }
          break;
        }
      }
    } finally {
      rqBusy = false;
      drawSendBar();
      wakeForHeld();
    }
    // Asked for again while this run was going (signal came back, say):
    // only for a photo this run did not get to try.
    if (rqAgain) {
      rqAgain = false;
      if (mineWaiting().some(x => !tried.has(x.id) && x.state === 'waiting')) sendQueued();
    }
  }

  // What the server did with it, for the person who sent it: on its job by
  // itself, or waiting for Jonah, and why.
  function photoSaid(r, it) {
    // Kept unread (Claude couldn't read it, or turned it away).
    if (r.what === 'already' || (r.what === 'kept' && r.already)) return '🧾 Already in — this photo was sent before';
    if (r.what === 'kept') {
      if (!sees()) return '🧾 Receipt saved — Jonah will check it';
      if (r.held) return '🧾 Receipt photo saved — Claude says it isn’t a receipt, so it waits under Not in QuickBooks yet for you to say';
      return '🧾 Receipt photo saved — Claude couldn’t read it yet and reads it again by itself; ' +
        (r.sent ? 'it went to QuickBooks as it is' : r.to === 'personal' ? 'Personal, so not sent to QuickBooks'
          : 'it goes to QuickBooks once it’s read (so nothing personal goes)');
    }
    const what = '🧾 ' + (r.vendor || 'Receipt') + ' ' + money(r.totalCents);
    if (r.filed) return what + ' — filed under ' + r.filed + ' by itself';
    if (r.to === 'personal' && r.auto === 'ready') return what + ' — filed under Personal (not sent to QuickBooks)';
    if (r.what === 'added to') return what + ' — matched a receipt already there';
    if (r.what === 'to pay') return what + ' — matched a bill not paid yet (Receipts → Invoices to pay)';
    if (r.what === 'not a receipt') return what + ' — matched one marked not a receipt';
    const where = r.name || it.forName || '';
    if (r.auto === 'ready') return what + ' — going on ' + (where || 'its job') + (sees() ? '' : ' (Jonah sees it)');
    if (r.why) return what + ' — ' + (sees() ? 'in Receipts to sort: ' : 'sent to Jonah to check: ') + r.why;
    return what + ' — ' + (sees() ? 'in Receipts to sort' : 'sent to the office');
  }

  // The bar: how many are waiting and why, with Try again / Throw away when
  // one needs a tap. Hidden when nothing is waiting. A photo held for its
  // few seconds says where it is going, with Change.
  function drawSendBar() {
    let bar = el('rcSendBar');
    const list = mineWaiting();
    if (!list.length) { if (bar) bar.hidden = true; return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'rcSendBar';
      bar.className = 'rc-sendbar';
      bar.setAttribute('role', 'status');
      document.body.appendChild(bar);
    }
    const sending = list.some(it => it.state === 'sending');
    const failed = list.filter(it => it.state === 'failed');
    const n = list.length;
    // The newest one not yet gone may still change where it is for.
    const last = list.filter(it => it.state !== 'sending').sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    const hold = last && held(last) && !failed.length;
    const changeBtn = last && !failed.length && last.forTo !== undefined
      ? '<button class="btn btn-sm" onclick="rcChangeFor(\'' + safeId(last.id) + '\')">Change</button>' : '';
    if (hold) {
      const h = '<span class="rc-sendbar-t">🧾 Receipt for <b>' + esc(last.forName || 'the job') + '</b> — sending in a moment</span>' + changeBtn;
      if (bar.innerHTML !== h) bar.innerHTML = h;
      bar.classList.remove('failed');
      bar.hidden = false;
      return;
    }
    // One Claude couldn't read yet, tried again by itself (RETRY_MS).
    const again = list.filter(it => it.state === 'waiting' && later(it)).sort((a, b) => a.nextAt - b.nextAt)[0];
    const mins = again ? Math.max(1, Math.round((again.nextAt - Date.now()) / 60000)) : 0;
    const words = sending ? '🧾 Sending ' + (n === 1 ? 'the receipt' : n + ' receipts') + '…'
      : failed.length ? '🧾 ' + (failed.length === 1 ? 'A receipt was' : failed.length + ' receipts were') + ' not read: ' + failed[0].error
      : again ? '🧾 Receipt safe on this phone — sending again by itself in ' + mins + ' min'
      : '🧾 ' + (n === 1 ? '1 receipt' : n + ' receipts') + ' safe on this phone, waiting for signal — ' + (n === 1 ? 'it sends' : 'they send') + ' by itself';
    const html = '<span class="rc-sendbar-t">' + esc(words) + '</span>' +
      (sending ? '' : '<button class="btn btn-sm" onclick="rcSendAgain()">Try again</button>') +
      // Still only on this phone: seen from here.
      (!sending ? '<button class="btn btn-sm" onclick="rcSeeWaiting(\'' + safeId((failed[0] || again || last).id) + '\')">🖼 Photo</button>' : '') +
      // Waiting for signal: where it goes can still be changed.
      (!sending && !failed.length ? changeBtn : '') +
      (failed.length && !sending ? '<button class="btn btn-sm" onclick="rcThrowAway()">Throw away</button>' : '');
    if (bar.innerHTML !== html) bar.innerHTML = html;
    bar.classList.toggle('failed', !!failed.length && !sending);
    bar.hidden = false;
  }
  window.rcSeeWaiting = function (id) {
    const it = rq[id];
    if (it) photoInto(photoWindow('Still on this phone' + (it.forName ? ' · for ' + it.forName : '')), 'data:' + it.mediaType + ';base64,' + it.data);
  };
  window.rcSendAgain = function () { sendQueued(true); };
  // Only the ones the server turned down: a photo still waiting for signal
  // is never thrown away by this.
  window.rcThrowAway = async function () {
    const failed = mineWaiting().filter(it => it.state === 'failed');
    if (!failed.length || !(await ydConfirm(failed.length === 1 ? 'It was not read.' : 'They were not read.',
        { title: failed.length === 1 ? 'Throw this receipt photo away?' : 'Throw these ' + failed.length + ' receipt photos away?', ok: 'Throw away', danger: true }))) return;
    failed.forEach(it => { delete rq[it.id]; rqDrop(it.id); });
    drawSendBar();
  };

  // Whatever this phone kept from before (the app closed with one waiting).
  let rqLoadedFor = null;
  async function loadReceiptQueue() {
    const uid = myUid();
    if (!uid || rqLoadedFor === uid) { sendQueued(); return; }
    rqLoadedFor = uid;
    const items = await rqLoad();
    (items || []).forEach(x => {
      if (!x || !x.id || rq[x.id]) return;
      rq[x.id] = Object.assign({}, x, { state: x.failed ? 'failed' : 'waiting', error: x.failed || '' });
      // Coming back to the app is a moment to try: a try that was waiting
      // for its minutes goes now.
      if (!x.failed) rq[x.id].nextAt = 0;
    });
    drawSendBar();
    sendQueued();
  }
  document.addEventListener('yd-auth', e => {
    const a = e.detail || {};
    if (a.mode === 'cloud' && a.user) loadReceiptQueue();
    // Someone else signed in on this phone: their photos stay kept, unseen,
    // until they sign in again.
    else { rqLoadedFor = null; drawSendBar(); }
  });
  window.addEventListener('online', () => sendQueued());
  // Back on screen: a photo waiting out its minutes before another try goes
  // now (the phone may have slept through the timer).
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    mineWaiting().forEach(x => { if (x.state === 'waiting') x.nextAt = 0; });
    sendQueued();
  });
})();

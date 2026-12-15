// What a note jotted on Home is for -- and doing it there and then.
//
// Jonah (2 Nov 2026): "i want jot a note to include the option to jot a note
// that is for someone. like if i write have cesar pickup blank itll auto add
// to calendar" -- and then "i want the jot a note to actively learn ... so
// that eventually it is capable of auto doing most things i jot into it".
//
// A note knows where it goes two ways, both plain code ("code over Claude":
// nothing here is sent anywhere):
//   - It says who it is for: "have Cesar pick up mulch", "tell Cesar to ...",
//     "Cesar: ...", "@Cesar". It goes on the Crew schedule with them on it,
//     on the day it names (today when none) at the time it names (any time
//     that day when none) -- by itself, as he asked, with Undo. "👤 For
//     someone" under the box does the same for a note that names nobody.
//   - It is like notes sorted before. Each note put somewhere (a tap on
//     where it goes, from the box or from Notes to sort) is kept as an
//     example of where notes with those words go -- on this person's own
//     inbox board (boards.js learnedNotes), so every device of theirs knows
//     it. A new note is weighed against them (naive Bayes over its words).
//     Once notes like it have gone to one place AUTO_AFTER times, and
//     nothing says otherwise, Add puts it there by itself, with Undo; an
//     Undo is kept as a "not there" for notes like it, so it goes back to
//     asking until more have been sorted there. Short of that, the place it
//     most likely goes is a one-tap button (and that tap teaches it too).
// Before anything is done the box says what Add will do, with "Just a note"
// to keep it a note to sort instead (home.js).
//
// Jonah (30 Nov 2026): "i want claude to be learning from the tasks i quick
// write on the home page so it can be sorting them". The weighing above
// needs notes that share words, and his never do: in four weeks it had ten
// examples and offered My to-dos for nearly every note. So a note that
// lands in Notes to sort is read by Claude (functions/notesort.py): it sees
// each board's columns and newest cards, every note sorted before with where
// its card is NOW (a card he moved afterwards teaches the move), and the
// ones he took back. Sure of the board and column -- and once he has
// sorted or okayed TRUST_AFTER notes, so it has his own say to go by -- it
// is filed there by itself and listed under "Sorted by Claude" with Wrong
// place and Right place; otherwise Claude's pick is the one-tap button. Each sort -- his, a tap on a
// pick, Claude's, a ✓ Right, an Undo -- is kept (full words, the card, the
// column) on his inbox board for the next ask. A note that names someone is
// still put on their day by the rules, at once, with no Claude call.

(function () {
  'use strict';

  const CREW_CAL = 'crewtasks';
  // Notes like this one put in the same place this many times: done by itself.
  const AUTO_AFTER = 3;
  // How sure the weighing must be to do it by itself, and to offer it.
  const AUTO_SURE = 0.85, OFFER_SURE = 0.6;
  // What is kept: the newest examples and "not there"s.
  const MAX_EXAMPLES = 400, MAX_NOS = 100;
  // Claude's sorting (notesort.py): notes sorted before (full words), the
  // ones taken back, and Claude's own sorts still listed on Home.
  const MAX_SEEN = 150, MAX_WRONG = 60, MAX_CLAUDE = 30;
  const CLAUDE_SHOWN_MS = 48 * 3600e3;   // "Sorted by Claude" lists the last two days
  const ASK_MAX = 8;                     // notes in one ask
  const CLAIM_MS = 3 * 60e3;             // a note another device is asking about
  const RETRY_MS = 30 * 60e3;            // an ask that failed, tried again after this
  const ASK_GAP_MS = 20e3;               // asks from this device, at most one in this
  // Claude files a note by itself only once he has sorted, taken or said
  // right to this many notes since (his own say on where things go comes
  // first); until then its sure picks are the one-tap button too.
  const TRUST_AFTER = 5;

  const me = () => (window.YDAuth && window.YDAuth.user) || null;
  const two = n => String(n).padStart(2, '0');
  const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function addDays(ymd, n) { const d = new Date(ymd + 'T12:00:00'); d.setDate(d.getDate() + n); return localYMD(d); }
  const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 864e5);
  const canFor = () => !!(window.YDCalendar && YDCalendar.canAddTo && YDCalendar.canAddTo(CREW_CAL));

  // ------------------------------------------------- the day and the time
  //
  // Counted from the day the note was written: "tomorrow" in a note from
  // yesterday is today.
  const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  // A number followed by one of these is an amount, never a time or a date
  // ("1/2 yard", "at 3 tons").
  const UNIT = '(?:yds?|yards?|tons?|t\\b|bags?|pallets?|ft|feet|foot|in\\b|inch(?:es)?|lbs?|pounds?|gal(?:lons?)?|cu|sq|%|pcs?|pieces?|rolls?|boxes?|loads?)';
  const TODAY_RE = /\b(?:today|tonight|this (?:morning|afternoon|evening))\b/i;
  const TOMORROW_RE = /\b(?:tomorrow|tomorow|tommorow|tommorrow|tmrw|tmr|tmw)\b(?:\s+(?:morning|afternoon|evening|night))?/i;
  const NEXT_WEEK_RE = /\bnext week\b/i;
  // "friday", "on fri", "next tuesday", "thurs" -- not "Sun Prairie", and a
  // bare "sun" or "sat" is not a day.
  const WEEKDAY_RE = /\b(?:(on|this|next|by)\s+)?(sun(?:day)?|mon(?:day)?|tues?(?:day)?|weds?(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?)\b(?:\s+(?:morning|afternoon|evening|night))?(?!\s+prairie)/i;
  const DATE_RE = new RegExp('(?:\\b(?:on|by|for|due)\\s+)?\\b(1[0-2]|0?[1-9])/(3[01]|[12]\\d|0?[1-9])(?:/(\\d{4}|\\d{2}))?\\b(?!\\s*' + UNIT + ')', 'i');
  const NOON_RE = /\b(?:at\s+|around\s+)?noon\b/i;
  const TIME_AMPM_RE = /(?:\b(?:at|around)\s+|@\s*)?\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])/i;
  const TIME_AT_RE = new RegExp('(?:^|\\s)(?:at|@|around)\\s*(\\d{1,2})(?::([0-5]\\d))?(?![\\d:/])(?!\\s*' + UNIT + ')\\b', 'i');

  // "at 2" is the afternoon; "at 7" the morning.
  function hhmm(h, m, ap) {
    h = Number(h); m = Number(m || 0);
    ap = String(ap || '').toLowerCase().charAt(0);
    if (ap === 'p' && h < 12) h += 12;
    else if (ap === 'a' && h === 12) h = 0;
    else if (!ap && h >= 1 && h <= 6) h += 12;
    if (h > 23 || m > 59) return '';
    return two(h) + ':' + two(m);
  }
  function weekday(m, base) {
    const word = m[2].toLowerCase();
    if (!m[1] && (word === 'sun' || word === 'sat')) return '';
    const want = WEEKDAYS.indexOf(word.slice(0, 3));
    if (want < 0) return '';
    let ahead = (want - new Date(base + 'T12:00:00').getDay() + 7) % 7;
    if (ahead === 0 && /^next$/i.test(m[1] || '')) ahead = 7;
    return addDays(base, ahead);
  }
  function nextWeek(base) {
    return addDays(base, (1 - new Date(base + 'T12:00:00').getDay() + 7) % 7 || 7);
  }
  // "11/5": the next 5 Nov -- and only within two months, or it is more
  // likely an amount ("1/2 of the pile").
  function monthDay(m, base) {
    const y0 = Number(base.slice(0, 4));
    const y = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : y0;
    let d = y + '-' + two(m[1]) + '-' + two(m[2]);
    if (!m[3] && d < base) d = (y0 + 1) + d.slice(4);
    if (!m[3] && daysBetween(base, d) > 60) return '';
    const t = new Date(d + 'T12:00:00');
    return isNaN(t) || localYMD(t) !== d ? '' : d;
  }
  // The day and time a line names, and its words with them taken out.
  function whenOf(line, base) {
    let s = ' ' + line + ' ';
    const take = (re, read) => {
      const m = re.exec(s);
      const got = m ? read(m) : '';
      if (got) s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length);
      return got;
    };
    const time = take(NOON_RE, () => '12:00') || take(TIME_AMPM_RE, m => hhmm(m[1], m[2], m[3])) ||
      take(TIME_AT_RE, m => hhmm(m[1], m[2], ''));
    const date = take(TODAY_RE, () => base) || take(TOMORROW_RE, () => addDays(base, 1)) ||
      take(NEXT_WEEK_RE, () => nextWeek(base)) || take(WEEKDAY_RE, m => weekday(m, base)) || take(DATE_RE, m => monthDay(m, base));
    return { date: date, time: time, rest: s };
  }

  // ------------------------------------------------------ who it is for
  //
  // The people a note can be for: whoever the calendar's editor lists --
  // not this person, and never the owner (a note of his is his already).
  // Each goes by their first name, or the whole name when two share it.
  function folks() {
    const list = window.YDCalendar && YDCalendar.people ? YDCalendar.people() : [];
    const mine = (me() || {}).uid;
    const out = list.filter(p => p.uid !== mine && p.role !== 'owner').map(p => {
      const words = String(p.name || '').toLowerCase().replace(/[^a-z' -]/g, ' ').trim().split(/\s+/).filter(Boolean);
      return { uid: p.uid, name: String(p.name || ''), first: words[0] || '', full: words.join(' ') };
    }).filter(p => p.first.length >= 2);
    const n = {};
    out.forEach(p => { n[p.first] = (n[p.first] || 0) + 1; });
    out.forEach(p => { p.calls = [p.full].concat(n[p.first] === 1 && p.full !== p.first ? [p.first] : []); });
    return out;
  }
  // Words after a name that make the note ABOUT them, not for them:
  // "Cesar said the Bobcat is leaking", "Cesar's check".
  const NOT_FOR = "said|says|told|tells|think|thinks|thought|wants|wanted|asked|asks|called|calls|texted|texts|mentioned|" +
    "noticed|saw|found|forgot|broke|quit|left|is|was|isn'?t|wasn'?t|has(?!\\s+to)|had|does|did|didn'?t|doesn'?t|got|gets";
  // What a note says someone is to do, right after a bare name.
  const JOB_WORDS = "pick|pickup|grab|get|bring|drop|take|go|head|swing|stop|run|haul|load|unload|clean|wash|fix|check|" +
    "call|text|email|order|buy|mow|plow|salt|shovel|blow|start|finish|meet|help|move|set|put|dump|deliver|fill|fuel|gas|" +
    "sharpen|service|change|grease|charge|mark|measure|dig|edge|trim|mulch|rake|sweep|lay|install|build|cut|return|drive";
  // Who a note says it is for, and its words without saying so -- or null.
  function forWhom(line, people) {
    if (!people.length) return null;
    const calls = [];
    people.forEach(p => p.calls.forEach(c => calls.push([c, p])));
    calls.sort((a, b) => b[0].length - a[0].length);
    const NAME = '(?:' + calls.map(c => reEsc(c[0]).replace(/ /g, '\\s+')).join('|') + ')';
    const LIST = NAME + '(?:\\s*(?:,|&|\\+|\\band\\b)\\s*' + NAME + ')*';
    const MINE = "(?!['’]s\\b)";
    const tries = [
      // "have Cesar pick up ...", "tell Cesar to ...", "remind Cesar ..."
      new RegExp('^\\s*(?:please\\s+)?(?:have|tell|ask|remind|let|need|want)\\s+(' + LIST + ')\\b' + MINE + '(?:\\s+to\\b)?', 'i'),
      // "get Cesar to ...", "send Cesar to ..." (not "get Cesar a shovel")
      new RegExp('^\\s*(?:please\\s+)?(?:get|send|make)\\s+(' + LIST + ')\\b' + MINE + '\\s+to\\b', 'i'),
      // "for Sam: ...", "for Sam new shovel"
      new RegExp('^\\s*for\\s+(' + LIST + ')\\b' + MINE + '(?:\\s*[:,\\-–—]+)?', 'i'),
      // "Sam: ...", "Sam - ...", "Sam pick up ...". The name alone isn't
      // enough: a customer can share a first name with the crew ("Sam Jones
      // wants a bid" is no job for Sam), and this goes on his day and buzzes.
      new RegExp('^\\s*(' + LIST + ')\\b' + MINE + '(?!\\s+(?:' + NOT_FOR + ')\\b)' +
        '(?:\\s*[:,\\-–—]+|\\s+(?:to|needs?\\s+to|should|can|could|has\\s+to|please)\\b|(?=\\s+(?:' + JOB_WORDS + ')\\b))', 'i'),
      // Further on: "tomorrow have Cesar ...", "... @Cesar"
      new RegExp('(?:^|\\s)(?:have|tell|ask|remind)\\s+(' + LIST + ')\\b' + MINE + '(?:\\s+to\\b)?', 'i'),
      new RegExp('@(' + LIST + ')\\b', 'i'),
    ];
    for (const re of tries) {
      const m = re.exec(line);
      if (!m) continue;
      const who = [];
      m[1].split(/\s*(?:,|&|\+|\band\b)\s*/i).forEach(x => {
        const hit = calls.find(c => c[0] === x.trim().toLowerCase().replace(/\s+/g, ' '));
        if (hit && who.indexOf(hit[1]) === -1) who.push(hit[1]);
      });
      if (who.length) return { who: who, rest: line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length) };
    }
    return null;
  }
  // What is left, as a title: no dangling "to", "at" or dashes, a capital
  // first letter.
  function tidyTitle(s) {
    s = String(s || '').replace(/\s+/g, ' ')
      .replace(/^[\s,:;.\-–—]+/, '').replace(/^(?:to|please|and)\s+/i, '')
      .replace(/\s+(?:at|on|by|for|around|@)\s*$/i, '').replace(/[\s,;:\-–—]+$/, '').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  // ------------------------------------------------- what notes taught
  //
  // A note's words as an example: lower case, no small words, no numbers,
  // "pick up" one word, plurals as one, and anybody named as "@p" -- so
  // "have Cesar pick up mulch" and "have <anyone else> pick up stone" are
  // alike.
  const STOP = new Set(('a an the to of for and or on in at by with from up out it its is be are was this that these those ' +
    'my our your his her their me we us you he she they them have has had do does did get got go need needs want wants ' +
    'please make sure just also then about some any all can could should would will there here so if as but not no yes ' +
    'ok okay asap again more tell ask remind let').split(' '));
  function wordsOf(line, people) {
    let s = ' ' + String(line || '').toLowerCase().replace(/[’]/g, "'") + ' ';
    s = s.replace(/\bpick\s?-?\s?ups?\b/g, ' pickup ').replace(/\bdrop\s?-?\s?offs?\b/g, ' dropoff ');
    (people || []).forEach(p => p.calls.forEach(c => {
      s = s.replace(new RegExp('@?\\b' + reEsc(c).replace(/ /g, '\\s+') + "(?:'s)?\\b", 'g'), ' @p ');
    }));
    const out = [];
    s.replace(/[^a-z0-9@' ]+/g, ' ').split(/\s+/).forEach(w => {
      w = w.replace(/'s$/, '').replace(/'/g, '');
      if (w !== '@p' && (w.length < 3 || /\d/.test(w) || STOP.has(w))) return;
      w = w.length > 4 && /ies$/.test(w) ? w.slice(0, -3) + 'y' : w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w;
      if (out.indexOf(w) === -1) out.push(w);
    });
    return out.slice(0, 16);
  }
  function lessons() {
    const L = window.YDBoards && YDBoards.learnedNotes ? YDBoards.learnedNotes() : null;
    const list = (k, ok) => (Array.isArray(L && L[k]) ? L[k].filter(e => e && ok(e)) : []);
    return {
      ex: list('ex', e => typeof e.w === 'string' && typeof e.to === 'string'),
      no: list('no', e => typeof e.w === 'string' && typeof e.not === 'string'),
      // Claude's (30 Nov 2026): each note sorted, in full; each taken back;
      // and Claude's own sorts still listed on Home.
      seen: list('seen', e => typeof e.t === 'string' && typeof e.to === 'string'),
      wrong: list('wrong', e => typeof e.t === 'string' && typeof e.not === 'string'),
      claude: list('claude', e => typeof e.card === 'string' && typeof e.board === 'string'),
    };
  }
  // Every list written back each time, so one kind of lesson never wipes
  // out another.
  function keep(L) {
    return !!(window.YDBoards && YDBoards.learnFromNotes &&
      YDBoards.learnFromNotes({ ex: L.ex.slice(-MAX_EXAMPLES), no: L.no.slice(-MAX_NOS),
        seen: L.seen.slice(-MAX_SEEN), wrong: L.wrong.slice(-MAX_WRONG), claude: L.claude.slice(-MAX_CLAUDE), v: 2 }));
  }
  // A note's words as Claude reads them again (its first lines, not more).
  const clip = t => String(t || '').trim().slice(0, 300);
  // A note kept to be put back whole (Wrong place).
  const clipLong = t => String(t || '').trim().slice(0, 1200);
  // One note sorted onto a board, kept whole for Claude: how -- 'hand' (he
  // picked the board), 'took' (he tapped a suggestion), 'auto' (the rules
  // did it), 'claude' (Claude did it by itself), 'ok' (and he said right).
  function noteSeen(L, text, to, col, card, how) {
    if (!to || to.indexOf('b:') !== 0) return;
    L.seen = L.seen.filter(e => !card || e.card !== card);
    L.seen.push({ t: clip(text), to: to, col: col || '', card: card || '', how: how, at: localYMD() });
  }
  // One more example; its id, for an Undo to take it back.
  function learn(words, to) {
    if (!words.length || !to) return '';
    const L = lessons();
    const id = 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    L.ex.push({ w: words.join(' '), to: to, at: localYMD(), id: id });
    return keep(L) ? id : '';
  }
  // Undone: the example goes, and -- when it was done by itself from what
  // was learned (`no` true) -- notes like it are not done there by
  // themselves again until more are sorted there.
  function unlearn(id, words, to, no) {
    const L = lessons();
    L.ex = L.ex.filter(e => e.id !== id);
    if (no && words.length) L.no.push({ w: words.join(' '), not: to, at: localYMD() });
    keep(L);
  }
  // Two notes are alike when they share at least half the words of the
  // shorter.
  function alike(a, b) {
    const n = a.filter(w => b.indexOf(w) !== -1).length;
    return n > 0 && n * 2 >= Math.min(a.length, b.length);
  }
  // Where notes with these words have gone: the likeliest place, how sure
  // (0-1, among the places notes went), how many notes alike went there,
  // and whether an Undo said "not there" for one like it.
  function weigh(words, L) {
    if (!words.length || !L.ex.length) return null;
    const by = {}, vocab = new Set();
    L.ex.forEach(e => {
      const ws = e.w.split(' ').filter(Boolean);
      const d = by[e.to] = by[e.to] || { n: 0, count: {}, total: 0, like: 0 };
      d.n++;
      ws.forEach(w => { d.count[w] = (d.count[w] || 0) + 1; d.total++; vocab.add(w); });
      if (alike(words, ws)) d.like++;
    });
    const known = words.filter(w => vocab.has(w));
    if (!known.length) return null;
    const V = vocab.size + 1, N = L.ex.length;
    const scored = Object.keys(by).map(to => {
      const d = by[to];
      let s = Math.log(d.n / N);
      known.forEach(w => { s += Math.log(((d.count[w] || 0) + 1) / (d.total + V)); });
      return { to: to, s: s, d: d };
    }).sort((a, b) => b.s - a.s);
    const sum = scored.reduce((t, x) => t + Math.exp(x.s - scored[0].s), 0);
    const best = scored[0];
    return { to: best.to, p: 1 / sum, like: best.d.like,
             blocked: L.no.some(x => x.not === best.to && alike(words, x.w.split(' '))) };
  }

  // ----------------------------------------------------------- the places
  //
  // Where a note can go, as a key: 'c:<calendar>' -- an entry -- or
  // 'b:<board>' -- a card; its kind, job and people are the board's
  // reading of the note's words each time (boards.js), so every note sorted
  // to a board counts towards it, whatever kind each one was.
  function calPlan(calId, info) {
    const today = localYMD();
    // A pickup goes on the Crew schedule wherever it was headed (Jonah,
    // 10 Nov 2026: every one is a crew task): said and undone there.
    if (YDCalendar.homeFor) calId = YDCalendar.homeFor(calId, info.title);
    return { how: 'cal', to: 'c:' + calId, calId: calId, title: info.title, notes: info.more,
             date: info.date && info.date > today ? info.date : today, time: info.time, crew: info.crew, info: info };
  }
  // A card from a note that named a day has it as its due date (its words
  // without it), the time too.
  function boardPlan(s, info) {
    const today = localYMD();
    const due = info.date ? (info.date > today ? info.date : today) : info.time ? today : '';
    return { how: 'board', to: 'b:' + s.boardId, s: s, info: info,
             due: due, dueTime: due ? info.time : '', title: due ? info.title : '' };
  }
  function planFor(to, info, text) {
    if (to.indexOf('c:') === 0) return YDCalendar.canAddTo(to.slice(2)) ? calPlan(to.slice(2), info) : null;
    if (to.indexOf('b:') !== 0 || !YDBoards.noteOnBoard) return null;
    const boardId = to.slice(2).split(':')[0];
    // The kind the board's own reading gives, when it picks this board too.
    const rule = YDBoards.noteSuggest ? YDBoards.noteSuggest(text) : null;
    const s = YDBoards.noteOnBoard(text, boardId, rule && rule.boardId === boardId ? rule.type : null);
    return s ? boardPlan(s, info) : null;
  }

  // What a note is for. `opts`: { base (the day it was written), pick {who
  // [uids] -- tapped under the box, [] = nobody -- and day}, plain (he
  // tapped "Just a note") }. Back: { auto (what Add does by itself, or
  // null), offer (a tap to put it there now, or null), forCan (whether it
  // can be put on someone), people } -- or null for no note.
  // A note's line read for its day, time, who it is for and its words.
  function infoOf(text, opts, people) {
    const lines = String(text || '').trim().split(/\r?\n/);
    const line = lines[0] || '';
    if (!line.trim()) return null;
    const today = localYMD();
    const base = opts.base && opts.base < today ? opts.base : today;
    const when = whenOf(line, base);
    const named = forWhom(when.rest, people);
    const pick = opts.pick || {};
    const picked = Array.isArray(pick.who) ? people.filter(p => pick.who.indexOf(p.uid) !== -1) : null;
    return {
      line: line, more: lines.slice(1).join('\n').trim(),
      title: tidyTitle(named ? named.rest : when.rest) || line.trim(),
      date: pick.day || when.date, time: when.time,
      crew: (picked || (named ? named.who : [])).map(p => ({ uid: p.uid, name: p.name })),
      words: wordsOf(when.rest, people),
    };
  }
  function read(text, opts) {
    opts = opts || {};
    if (!window.YDBoards || !window.YDCalendar || !window.YDRemind) return null;
    const lines = String(text || '').trim().split(/\r?\n/);
    const forCan = canFor();
    const people = forCan ? folks() : [];
    const info = infoOf(text, opts, people);
    if (!info) return null;
    let auto = null, offer = null;
    if (opts.plain) {
      // Kept a note: nothing done, nothing offered.
    } else if (info.crew.length && forCan) {
      auto = calPlan(CREW_CAL, info);
      auto.why = opts.pick && Array.isArray(opts.pick.who) ? 'picked' : 'named';
    } else {
      const w = weigh(info.words, lessons());
      const learned = w && w.p >= OFFER_SURE && w.like >= 1 ? planFor(w.to, info, text) : null;
      if (learned) {
        learned.why = 'learned'; learned.times = w.like;
        if (w.p >= AUTO_SURE && w.like >= AUTO_AFTER && !w.blocked && byThemselves()) auto = learned; else offer = learned;
      } else {
        const s = YDBoards.noteSuggest ? YDBoards.noteSuggest(lines.join('\n')) : null;
        if (s) { offer = boardPlan(s, info); offer.why = 'guess'; }
      }
    }
    return { auto: auto, offer: offer, forCan: forCan && people.length > 0, people: people };
  }

  // ------------------------------------------------------------ the words
  const dayWords = ymd => {
    const t = localYMD();
    return ymd === t ? 'today' : ymd === addDays(t, 1) ? 'tomorrow'
      : new Date(ymd + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  };
  const timeWords = t => { const h = Number(t.slice(0, 2)), m = t.slice(3); return (h % 12 || 12) + (m === '00' ? '' : ':' + m) + (h < 12 ? 'am' : 'pm'); };
  const firstNames = list => list.map(p => String(p.name || '').split(' ')[0]).join(' & ');
  // Where a plan puts the note, in words: "Cesar’s day · tomorrow 9am ·
  // 🧱 Material pickup" or "Pickups · 🧱 Material pickup · due Friday".
  function says(plan) {
    if (!plan) return '';
    if (plan.how === 'cal') {
      const cal = YDCalendar.cal(plan.calId);
      const tag = cal ? YDRemind.tagOf(YDRemind.typeOf({ title: plan.title }, { cal: cal }), cal) : null;
      return [plan.crew.length ? firstNames(plan.crew) + '’s day' : (cal ? cal.name : 'the calendar') + ' (anyone)',
        dayWords(plan.date) + (plan.time ? ' ' + timeWords(plan.time) : ''),
        tag ? (tag.icon ? tag.icon + ' ' : '') + tag.name : ''].filter(Boolean).join(' · ');
    }
    const s = plan.s;
    return [s.boardName || 'Board', colName(s.boardId, plan.column), s.kind ? s.kind.icon + ' ' + s.kind.name : '', s.job ? '📐 ' + s.job.name : '',
      s.people.length ? '👤 ' + s.people.map(p => p.name).join(', ') : '',
      plan.due ? 'due ' + dayWords(plan.due) + (plan.dueTime ? ' ' + timeWords(plan.dueTime) : '') : ''].filter(Boolean).join(' · ');
  }

  // A column's name on a board this person can put notes on ('' for none).
  function colName(boardId, colId) {
    if (!colId || !YDBoards.sortTargets) return '';
    const b = YDBoards.sortTargets().find(x => x.id === boardId);
    const c = b && (b.columns || []).find(x => x.id === colId);
    return c ? String(c.name || '') : '';
  }

  // ----------------------------------------------------------- doing it
  //
  // `cardId`: the note's card on the inbox, when it is sorted from there
  // (it leaves the inbox). Back: { said, undo } -- undo takes it back and
  // keeps the note as a note to sort -- or null when it could not be done
  // (then nothing was).
  // `how`: who chose the place, for what is kept ('took' a tap on a
  // suggestion, 'auto' the rules by themselves, 'claude' Claude by itself).
  function act(text, plan, cardId, how) {
    if (!plan) return null;
    how = how || 'took';
    const words = plan.info.words;
    const learnt = plan.why === 'learned';
    if (plan.how === 'cal') {
      const id = YDCalendar.addFromNote(plan.calId, { title: plan.title, date: plan.date, time: plan.time, crew: plan.crew, notes: plan.notes });
      if (!id) return null;
      if (cardId) YDBoards.dropNoteCard(YDBoards.inboxId(), cardId);
      const lesson = learn(words, plan.to);
      return { said: '📅 On ' + says(plan), undo: () => {
        YDCalendar.dropFromNote(plan.calId, id);
        unlearn(lesson, words, plan.to, learnt);
        YDBoards.inboxAdd(text, noteMark('undone', text));
      } };
    }
    const more = Object.assign({}, plan.s, plan.due ? { due: plan.due, dueTime: plan.dueTime, title: plan.title } : {},
      { column: plan.column || '', fromNote: { how: how, why: plan.claudeWhy || '' } });
    if (cardId) {
      const made = YDBoards.inboxSort(cardId, plan.s.boardId, more, how === 'claude');
      if (!made) return null;
      // Claude's own sorts teach the word weighing only once he says right.
      if (how !== 'claude') learn(words, plan.to);
      const L = lessons();
      noteSeen(L, text, plan.to, plan.column, made, how);
      if (how === 'claude') {
        L.claude = L.claude.filter(r => r.card !== made);
        L.claude.push({ card: made, board: plan.s.boardId, col: plan.column || '', t: clipLong(text),
                        why: String(plan.claudeWhy || '').slice(0, 160), at: new Date().toISOString() });
      }
      keep(L);
      return { said: 'Moved to ' + says(plan), card: made,
               undo: how === 'claude' ? () => undoClaude(made) : null };
    }
    const id = YDBoards.cardFromNote(plan.s.boardId, text, more);
    if (!id) return null;
    const lesson = learn(words, plan.to);
    const L = lessons();
    noteSeen(L, text, plan.to, plan.column, id, how);
    keep(L);
    return { said: 'On ' + says(plan), card: id, undo: () => {
      YDBoards.dropNoteCard(plan.s.boardId, id);
      unlearn(lesson, words, plan.to, learnt);
      const L2 = lessons();
      L2.seen = L2.seen.filter(e => e.card !== id);
      L2.wrong.push({ t: clip(text), not: plan.to, col: plan.column || '', at: localYMD() });
      keep(L2);
      // Back as a note he sorts himself: Claude doesn't file it again.
      YDBoards.inboxAdd(text, noteMark('undone', text));
    } };
  }
  // A note sorted by hand onto a board ("Somewhere else"): an example of
  // where notes like it go.
  function sorted(text, boardId, cardId) {
    const line = String(text || '').trim().split(/\r?\n/)[0] || '';
    const people = canFor() ? folks() : [];
    learn(wordsOf(whenOf(line, localYMD()).rest, people), 'b:' + boardId);
    const L = lessons();
    noteSeen(L, text, 'b:' + boardId, '', typeof cardId === 'string' ? cardId : '', 'hand');
    keep(L);
  }

  // --------------------------------------------------- Claude's sorting
  //
  // A note on the inbox carries what Claude made of it, `claudeSort`:
  // { state: 'asking' (a device has asked; `dev`, `at`) | 'unsure' (its pick,
  // offered as a tap) | 'none' (no board fits) | 'failed' (asked again after
  // RETRY_MS) | 'undone' (he took Claude's sort back: never asked again),
  // board, column, kind, why, at, for } -- `for` the note's words when
  // asked, so a note changed since is asked again. A sure answer is no
  // state: the note is filed and leaves the inbox.
  const noteText = k => [String(k.title || ''), String(k.notes || '')].filter(Boolean).join('\n');
  // Short and stable: the note's words, to tell a changed note.
  function keyOf(text) {
    let h = 2166136261;
    const t = String(text || '');
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + ':' + t.length;
  }
  const baseOf = k => (k && k.createdAt ? localYMD(new Date(k.createdAt)) : '');
  const ageOf = at => { const t = Date.parse(at || ''); return isNaN(t) ? Infinity : Date.now() - t; };
  const DEV = Math.random().toString(36).slice(2, 10);
  let asking = false, lastAsk = 0, retryTimer = 0;
  // A claudeSort with every field said, so an earlier state's board or
  // device never lingers in a later one (writes merge).
  const sortRec = o => Object.assign({ state: '', dev: '', board: '', column: '', kind: '', why: '', sure: false, at: new Date().toISOString(), for: '' }, o);
  // What a note put back in Notes to sort carries so Claude leaves it be:
  // 'undone' (a filing taken back), 'kept' (he tapped Just a note).
  function noteMark(state, text) { return { claudeSort: sortRec({ state: state, for: keyOf(text) }) }; }
  const claiming = cs => cs && (cs.state === 'asking' || cs.state === 'filing');
  // Notes he has sorted, taken or said right to since Claude began reading
  // them (TRUST_AFTER).
  const ownSorts = L => L.seen.filter(e => e.how === 'hand' || e.how === 'took' || e.how === 'ok').length;
  const trusted = L => ownSorts(L) >= TRUST_AFTER;
  // How many more notes he sorts before Claude files them by itself (0 once
  // it does) -- home.js says so under the notes.
  const trustLeft = () => Math.max(0, TRUST_AFTER - ownSorts(lessons()));
  // His switch (boards.js, 15 Dec 2026): off, neither Claude nor the word
  // weighing files a note by itself -- their picks stay one-tap buttons. A
  // note that names someone still goes on their day: that is the rule he
  // asked for, not something learned.
  const byThemselves = () => !(window.YDBoards && YDBoards.notesSortThemselves && !YDBoards.notesSortThemselves());

  // The notes Claude has not read (or that changed, or whose ask failed a
  // while ago, or that another device left half-asked) -- never one the
  // rules put on someone's day by themselves.
  function unread(hold) {
    if (!window.YDBoards || !YDBoards.inbox) return [];
    return YDBoards.inbox().filter(k => {
      if (hold && k.id === hold) return false;   // its board list is open on Home
      const text = noteText(k);
      if (!text.trim()) return false;
      const cs = k.claudeSort;
      if (claiming(cs) && cs.dev !== DEV && ageOf(cs.at) < CLAIM_MS) return false;
      if (cs && cs.for === keyOf(text)) {
        if (claiming(cs) && ageOf(cs.at) < CLAIM_MS) return false;
        if (cs.state === 'failed' && ageOf(cs.at) < RETRY_MS) return false;
        if (!claiming(cs) && cs.state !== 'failed') return false;
      }
      const r = read(text, { base: baseOf(k) });
      return !(r && r.auto);
    });
  }
  // Claude's answer for a note, written on it -- only while the note is
  // still there (a note sorted by hand meanwhile is not made again).
  function mark(inbox, id, rec) {
    return Promise.resolve(window.YDDb.transact([['boards/' + inbox + '/cards', id]], ([cur]) => [cur ? { claudeSort: sortRec(rec) } : null]))
      .catch(e => console.warn('[jot] Claude\'s answer not kept', e));
  }
  // A plan from Claude's answer: the board's own reading of the note (its
  // job, its people, the day it names) with Claude's board, column and kind.
  function claudePlanFor(k, a) {
    if (!a || !a.board || !YDBoards.noteOnBoard) return null;
    const text = noteText(k);
    const s = YDBoards.noteOnBoard(text, a.board, a.kind || null);
    if (!s) return null;
    const info = infoOf(text, { base: baseOf(k) }, canFor() ? folks() : []);
    if (!info) return null;
    const plan = boardPlan(s, info);
    plan.why = 'claude'; plan.column = a.column || ''; plan.claudeWhy = a.why || '';
    return plan;
  }
  // Claude's pick for a note it wasn't sure of (home.js offers it).
  function claudePlan(k) {
    const cs = k && k.claudeSort;
    if (!cs || cs.state !== 'unsure' || cs.for !== keyOf(noteText(k))) return null;
    const plan = claudePlanFor(k, cs);
    if (plan) plan.claudeSure = cs.sure === true;
    return plan;
  }
  // Whether Claude is reading a note right now (home.js says so).
  function claudeReading(k) {
    const cs = k && k.claudeSort;
    return !!(claiming(cs) && ageOf(cs.at) < CLAIM_MS && cs.for === keyOf(noteText(k)));
  }
  // Whether Claude's ask for a note failed lately (home.js offers Try again).
  function claudeFailed(k) {
    const cs = k && k.claudeSort;
    return !!(cs && cs.state === 'failed' && cs.for === keyOf(noteText(k)) && ageOf(cs.at) < RETRY_MS);
  }
  // Whether this person's notes go to Claude at all (the Add toast says so).
  const canAsk = () => !!(window.YDClaude && YDClaude.post && window.YDDb && YDDb.transact && me() &&
    window.YDBoards && YDBoards.jots && YDBoards.jots());
  // The boards a note can go on, as the server is told them (it reads each
  // one itself, and only those this person can see).
  function places() {
    return YDBoards.sortTargets().filter(b => b.id !== 'claude-home').map(b => ({
      id: b.id,
      kinds: (YDRemind.boardKinds ? YDRemind.boardKinds(b) : []).filter(Boolean).map(t => ({ id: t.id, name: t.name || t.id })),
    }));
  }
  // Ask Claude about the notes it has not read: each claimed first (one
  // device asks, the others wait), then one ask for up to ASK_MAX; the sure
  // ones are filed, the rest keep Claude's pick. Called whenever Home draws;
  // does nothing most of the time.
  // `hold`: a note whose board list is open on Home (not moved under his
  // thumb).
  async function askClaude(hold) {
    if (asking) return;
    if (!canAsk() || navigator.onLine === false) return;
    if (!YDBoards.cardsReady || !YDBoards.cardsReady(YDBoards.inboxId())) return;
    const want = unread(hold).slice(0, ASK_MAX);
    if (!want.length) return;
    const wait = ASK_GAP_MS - (Date.now() - lastAsk);
    if (wait > 0) {
      // Asked a moment ago: these go when the gap is up, Home showing or not.
      if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = 0; askClaude(hold); }, wait + 50);
      return;
    }
    asking = true; lastAsk = Date.now();
    const inbox = YDBoards.inboxId();
    const keys = {}, mine = [];
    try {
      for (const k of want) {
        const key = keyOf(noteText(k));
        const at = new Date().toISOString();
        let got = null;
        try {
          got = await window.YDDb.transact([['boards/' + inbox + '/cards', k.id]], ([cur]) => {
            if (!cur) return [null];
            const cs = cur.claudeSort;
            if (claiming(cs) && cs.dev !== DEV && ageOf(cs.at) < CLAIM_MS) return [null];
            return [{ claudeSort: sortRec({ state: 'asking', dev: DEV, at: at, for: key }) }];
          });
        } catch (e) { got = null; }
        if (got && got[0]) { keys[k.id] = key; mine.push(k.id); }
      }
      if (!mine.length) return;
      let res;
      try {
        res = await YDClaude.post('/notes/sort', { ids: mine, places: places() });
      } catch (e) {
        const at = new Date().toISOString();
        await Promise.all(mine.map(id => mark(inbox, id, { state: 'failed', at: at, for: keys[id], why: String((e && e.message) || '').slice(0, 160) })));
        return;
      }
      const answers = (res && Array.isArray(res.notes)) ? res.notes : [];
      const filed = [];
      const byItself = trusted(lessons()) && byThemselves();
      for (const id of mine) {
        const a = answers.find(x => x && x.id === id) || {};
        const k = YDBoards.inbox().find(x => x.id === id);
        // Sorted, deleted or changed while Claude read it: left alone (a
        // changed one is asked again once this claim runs out).
        if (!k || keyOf(noteText(k)) !== keys[id]) continue;
        const at = new Date().toISOString();
        const plan = a.board ? claudePlanFor(k, a) : null;
        if (plan && a.sure && byItself) {
          // Still there on the server and still this device's to file (it
          // may have been sorted by hand on another device meanwhile).
          let mineStill = null;
          try {
            mineStill = await window.YDDb.transact([['boards/' + inbox + '/cards', id]], ([cur]) =>
              [cur && cur.claudeSort && cur.claudeSort.dev === DEV && cur.claudeSort.state === 'asking'
                ? { claudeSort: sortRec({ state: 'filing', dev: DEV, for: keys[id] }) } : null]);
          } catch (e) { mineStill = null; }
          if (!mineStill || !mineStill[0]) continue;
          const done = act(noteText(k), plan, id, 'claude');
          if (done) { filed.push({ k: k, plan: plan, done: done }); continue; }
        }
        // Its pick, offered as a tap: not sure, or not yet filing by itself.
        await mark(inbox, id, plan
          ? { state: 'unsure', board: a.board, column: a.column || '', kind: a.kind || '', why: String(a.why || '').slice(0, 160),
              sure: a.sure === true, at: at, for: keys[id] }
          : { state: 'none', why: String(a.why || '').slice(0, 160), at: at, for: keys[id] });
      }
      if (filed.length === 1 && typeof showUndo === 'function') {
        const f = filed[0];
        showUndo('🤖 Claude put “' + String(f.k.title || '').slice(0, 40) + '” on ' + says(f.plan), () => {
          const back = undoClaude(f.done.card);
          if (back && typeof window.homeNotePickFor === 'function') window.homeNotePickFor(back);
          else if (back && typeof showToast === 'function') showToast('Back in Notes to sort');
        }, 9000);
      } else if (filed.length > 1 && typeof showToast === 'function') {
        showToast('🤖 Claude sorted ' + filed.length + ' notes — listed under Notes to sort');
      }
      if (filed.length) document.dispatchEvent(new CustomEvent('yd-notes-sorted'));
    } finally {
      asking = false;
    }
  }
  // Claude's sorts of the last two days, still listed on Home: where each
  // went, and whether the card is still there (moved since = he fixed it).
  function recentClaude() {
    return lessons().claude.filter(r => ageOf(r.at) < CLAUDE_SHOWN_MS).map(r => {
      const now = YDBoards.findCard ? YDBoards.findCard(r.card) : null;
      const board = YDBoards.sortTargets().find(b => b.id === r.board);
      return Object.assign({}, r, {
        gone: !now, moved: !!now && (now.boardId !== r.board || String(now.card.column || '') !== String(r.col || '')),
        where: [board ? board.name : 'a board', colName(r.board, r.col)].filter(Boolean).join(' · '),
      });
    }).reverse();
  }
  // Taken back: off the board Claude put it on, back in Notes to sort (not
  // to be sorted by Claude again), and kept as "not there" for notes like
  // it. Not when he has moved it since: that move was the answer.
  // Back: the note's new id in Notes to sort ('' when nothing was put back).
  function undoClaude(cardId) {
    const L = lessons();
    const rec = L.claude.find(r => r.card === cardId);
    if (!rec) return '';
    const now = YDBoards.findCard ? YDBoards.findCard(cardId) : null;
    L.claude = L.claude.filter(r => r.card !== cardId);
    if (now && (now.boardId !== rec.board || String(now.card.column || '') !== String(rec.col || ''))) { keep(L); return ''; }
    // The note as he wrote it (a card's title loses a day it named).
    const text = rec.t || (now ? noteText(now.card) : '');
    if (!text) { keep(L); return ''; }
    if (now) YDBoards.dropNoteCard(rec.board, cardId);
    const back = YDBoards.inboxAdd(text, noteMark('undone', text));
    L.seen = L.seen.filter(e => e.card !== cardId);
    L.wrong.push({ t: clip(text), not: 'b:' + rec.board, col: rec.col || '', at: localYMD() });
    keep(L);
    return typeof back === 'string' ? back : (back ? 'yes' : '');
  }
  // Try again now: a failed ask is asked straight away.
  function askAgain(id) {
    const k = YDBoards.inbox().find(x => x.id === id);
    if (!k) return Promise.resolve();
    lastAsk = 0;
    return mark(YDBoards.inboxId(), id, { state: '', for: '' }).then(() => {
      if (k.claudeSort) k.claudeSort = null;
      return askClaude();
    });
  }
  // A phone back in signal asks about what waited.
  if (typeof window.addEventListener === 'function') window.addEventListener('online', () => { askClaude(); });
  // ✓ Right: off the list, and a sure example (the word weighing learns it
  // too, as if he had sorted it himself).
  function rightClaude(cardId) {
    const L = lessons();
    const rec = L.claude.find(r => r.card === cardId);
    if (!rec) return false;
    L.claude = L.claude.filter(r => r.card !== cardId);
    L.seen.forEach(e => { if (e.card === cardId) e.how = 'ok'; });
    const people = canFor() ? folks() : [];
    const words = wordsOf(whenOf(String(rec.t).split(/\r?\n/)[0] || '', localYMD()).rest, people);
    if (words.length) {
      L.ex.push({ w: words.join(' '), to: 'b:' + rec.board, at: localYMD(),
                  id: 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) });
    }
    keep(L);
    return true;
  }
  // How many notes it has learnt from (the box says so once it starts doing
  // things by itself).
  const learnt = () => lessons().ex.length;
  // A first name for the box's hint ("have Cesar pick up …"): someone on
  // the crew list, '' when nobody can be put on a day from here.
  const example = () => { const p = canFor() ? folks()[0] : null; return p ? p.name.split(' ')[0] : ''; };

  window.YDJot = { read: read, act: act, says: says, sorted: sorted, learnt: learnt, example: example, AUTO_AFTER: AUTO_AFTER,
    askClaude: askClaude, claudePlan: claudePlan, claudeReading: claudeReading, claudeFailed: claudeFailed, recentClaude: recentClaude,
    undoClaude: undoClaude, rightClaude: rightClaude, askAgain: askAgain, noteMark: noteMark, canAsk: canAsk, trustLeft: trustLeft,
    byThemselves: byThemselves,
    // For checking by hand in the console: what a line reads as.
    _whenOf: whenOf, _wordsOf: wordsOf };
})();

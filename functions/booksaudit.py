"""The books checked: each quarter, and twice at tax time.

Jonah, 15 Dec 2026: "i also want everything receipts and books and everything
to be audited by you quarterly and twice when we go to file taxes to make sure
jobs arent missing receipts for material etc any issues big or small flagged
for me to go over to mention to my accountant who files my taxes." And: "im
also going to start keeping receipts for every purchase i make personal
business no matter what it is so we can get super in depth yearly on what im
spending".

When (SCHEDULE, America/Chicago):
  Jan 15  the year just ended, for the accountant (its fourth quarter too)
  Mar 1   the same year again, before the taxes are filed
  Apr 10, Jul 10, Oct 10  the quarter just ended
and "Check the books now" on Money → Books check (the quarter so far).

How: the FACTS are plain code (facts): receipts not sorted, photos not in
QuickBooks, bills past due, jobs worked with no material receipt at all,
spending by place (and, at year end, personal spending by store); from
QuickBooks, read only, expenses on an uncategorized account and expenses of
$75 or more with no receipt attached. Then ONE Claude read turns them into a
list, big things first, each with what he can do and what to ask his
accountant -- questions, never tax advice. Nothing in QuickBooks is changed
(his books are the accountant's: memory qb-books-hands-off).

Stored in booksAudits/{id} (owner only); he ticks items off (ticks). A card
on My to-dos and a buzz say a check is ready.
"""

import datetime
import json
import re

from google.api_core.exceptions import AlreadyExists

import digest as dg
import receipts as rc
import receiptphotos as rp
import stages

# (month, day, kind): the day each check runs.
SCHEDULE = ((1, 15, "year"), (3, 1, "tax"), (4, 10, "q1"), (7, 10, "q2"), (10, 10, "q3"))
# A check missed (the server down that day) still runs within this many days.
LATE_DAYS = 40
# Tries a day at most (counted per Chicago day), an hour apart, when
# Claude or QuickBooks fails; LATE_DAYS later it's given up.
TRIES = 5
# A receipt still to sort this long after its date is worth saying.
OLD_TO_SORT_DAYS = 14
# QuickBooks expenses of this much or more should have a receipt attached.
RECEIPT_FROM_CENTS = 7500
LIST_MAX = 15
# Receipts for every purchase were kept from this day on (Jonah, 15 Dec
# 2026: "im also going to start keeping receipts for every purchase"), so an
# expense before it with no receipt is expected, counted apart.
RECEIPTS_KEPT_FROM = "2026-12-15"
# A job whose receipts on it come to less than this share of the materials
# its estimate planned (and at least PLANNED_FROM_CENTS planned) is said.
SHORT_SHARE = 0.5
PLANNED_FROM_CENTS = 20000
# Stable names for what an item is about, so a tick stays with its item when
# a check runs again (the title Claude writes may change).
KEYS = ("toSort", "billsPastDue", "photosNotInQB", "photosNotEntered", "qbUncategorized", "qbNoReceipt",
        "setAside", "spending", "other")

LEVELS = ("big", "small")
PLACES = ("", "receipts", "receipts:notinqb", "receipts:season", "money:pay", "quickbooks", "alljobs")

AUDIT_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["summary", "items"],
    "properties": {
        "summary": {"type": "string"},
        "items": {"type": "array", "items": {
            "type": "object", "additionalProperties": False,
            "required": ["level", "key", "title", "detail", "ask", "fix", "place", "jobId"],
            "properties": {
                "level": {"type": "string", "enum": list(LEVELS)},
                "key": {"type": "string", "enum": list(KEYS) + ["job"]},
                "title": {"type": "string"},
                "detail": {"type": "string"},
                "ask": {"type": "string"},
                "fix": {"type": "string"},
                "place": {"type": "string", "enum": list(PLACES)},
                "jobId": {"type": "string"},
            }}},
    },
}

AUDIT_SYSTEM = """You check the books of a small landscaping, hardscaping and snow removal company in Wisconsin (an LLC; the owner runs it; a part-time crew) for the owner, so he can fix what he can and raise the rest with the accountant who files his taxes.

You are given FACTS worked out by code from the company's job app (Job Hub) and, read only, from its QuickBooks Online. Use only those facts: never invent a number, a name or a problem. If a fact list is empty, that part is fine; say nothing about it unless it is worth a line in the summary.

The owner only started keeping a receipt for every purchase on receiptsKeptFrom: QuickBooks expenses before that day with no receipt attached are expected; say them in ONE small item with the count, never one item each, and never as a problem he caused. Facts are things to check, not findings: a job with few or no receipts "may" be missing them (they may be on a personal card or typed in by hand).

Write:
- summary: 2-4 plain sentences: how the books look for this period and the one or two things that matter most.
- items: every issue, big or small, one each. level "big" for money that may be missing from the books or counted wrong, or something the accountant must know (missing receipts on real expenses since receiptsKeptFrom, uncategorized expenses, jobs with materials planned and few or no receipts, receipts that never reached QuickBooks); "small" for tidying. At most 8 big.
  - key: which fact it comes from: job (one job: set jobId), toSort, billsPastDue, photosNotInQB, photosNotEntered (sent but not entered in QuickBooks), qbUncategorized, qbNoReceipt, setAside, spending, other. One item per key except job.
  - title: a few words.
  - detail: what the facts show, with the numbers (vendor, date, amount where the facts give them), in plain words. No tax opinions (never "deductible", "not deductible", "you owe").
  - fix: what the owner can do himself, in Job Hub or QuickBooks, in one sentence ('' if nothing). No tax opinions.
  - ask: a question for the accountant, when it is his to answer ('' if not). Phrase it as a question ("Should ... ?"), never as tax advice or a tax rule stated as fact.
  - place: where in Job Hub it is fixed: receipts (Receipts to sort), receipts:notinqb (photos not in QuickBooks yet), receipts:season (season photo cleanup), money:pay (bills to pay), quickbooks, alljobs; '' for none.
  - jobId: the job's id from the facts when the item is about one job, else ''.
Keep each item short. Plain English, no jargon, no markdown. Personal purchases are the owner's own: never treat them as business expenses or as problems; the screen shows his spending in a table of its own, so mention it only if something in it stands out (a store far bigger than the rest, or a month far out of line)."""


def _today(now):
    return now.astimezone(dg.TZ).date()


def _plan(kind, year):
    """(id, label, start, end) of a scheduled check of `kind` run in `year`."""
    if kind in ("year", "tax"):
        y = year - 1
        start, end = datetime.date(y, 1, 1), datetime.date(y, 12, 31)
        label = ("Year-end check of %d — for your accountant" % y) if kind == "year" else ("Before filing %d taxes" % y)
        return "%d-%s" % (y, kind), label, start, end
    q = int(kind[1])
    start = datetime.date(year, 3 * (q - 1) + 1, 1)
    end = datetime.date(year, 3 * q + 1, 1) - datetime.timedelta(days=1) if q < 4 else datetime.date(year, 12, 31)
    return "%d-q%d" % (year, q), "Q%d %d books check" % (q, year), start, end


def checks_due(now):
    """The latest scheduled check whose day has come in the last LATE_DAYS:
    (id, kind, label, start, end), or None."""
    today = _today(now)
    best = None
    for year in (today.year - 1, today.year):
        for month, day, kind in SCHEDULE:
            on = datetime.date(year, month, day)
            if on <= today and (today - on).days <= LATE_DAYS and (best is None or on > best[0]):
                best = (on, kind, year)
    if not best:
        return None
    aid, label, start, end = _plan(best[1], best[2])
    return aid, best[1], label, start, end


def _day_of(iso):
    """The Chicago day of a stored time ('' if none): the app writes
    completedAt in UTC, so a job finished at 7 pm on Dec 31 is still Dec 31."""
    s = str(iso or "").strip()
    if len(s) <= 10:
        return s[:10]
    try:
        t = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return s[:10]
    if t.tzinfo is None:
        return t.date().isoformat()
    return t.astimezone(dg.TZ).date().isoformat()


def _cents(v):
    try:
        return int(round(float(v) * 100))
    except (TypeError, ValueError):
        return 0


def _place_cents(r):
    """{place: cents} a filed receipt put where (tax with its line)."""
    out = {}
    for s in r.get("splits") or []:
        if isinstance(s, dict):
            p = s.get("to") or "job"
            out[p] = out.get(p, 0) + int(s.get("cents") or 0) + int(s.get("taxCents") or 0)
    return out


def _row(r, rid):
    return {"id": rid, "vendor": (r.get("vendor") or "Receipt")[:60], "date": str(r.get("date") or "")[:10],
            "dollars": round((r.get("totalCents") or 0) / 100, 2)}


def _job_name(j, jid):
    name = str(j.get("customerName") or j.get("name") or "").strip() or "Untitled job"
    num = str(j.get("est") or j.get("estimateNumber") or "").strip()
    return (name + ((" #" + num.lstrip("#")) if num else ""))[:80]


def _planned_cents(j):
    """What the job's estimate planned to spend on materials (cost, not
    price): each line's qty x costCents. 0 when it doesn't say."""
    total = 0
    for m in ((j.get("estimate") or {}).get("materials") or []):
        if isinstance(m, dict):
            try:
                total += int(round(float(m.get("qty") or 0) * float(m.get("costCents") or 0)))
            except (TypeError, ValueError):
                pass
    return total


def _typed_cents(j):
    total = 0
    for m in j.get("materials") or []:
        if isinstance(m, dict):
            total += _cents(m.get("cost") if m.get("cost") is not None else m.get("total"))
    return total


def _jobs_missing_receipts(db, start, end, receipts):
    """Jobs worked in the period (finished in it, or someone clocked in on
    them in it) that had materials to buy (estimate materials or Materials
    to Order) and have no receipt and no material typed on them at all, or
    whose receipts (and typed materials) come to under SHORT_SHARE of what
    the estimate planned."""
    lo = datetime.datetime.combine(start, datetime.time(0, 0), dg.TZ)
    hi = datetime.datetime.combine(end, datetime.time(23, 59, 59), dg.TZ)
    worked = set()
    try:
        for s in db.collection("timeEntries").where("startedMs", ">=", int(lo.timestamp() * 1000)) \
                .where("startedMs", "<=", int(hi.timestamp() * 1000)).stream():
            e = s.to_dict() or {}
            if e.get("kind") == "job" and e.get("targetId"):
                worked.add(str(e["targetId"]))
    except Exception as err:      # noqa: BLE001
        print("booksaudit: shifts not read:", err)
    on_job = {}
    for r in receipts:
        for s in r.get("splits") or []:
            if isinstance(s, dict) and (s.get("to") or "job") == "job" and s.get("jobId"):
                jid = str(s["jobId"])
                on_job[jid] = on_job.get(jid, 0) + int(s.get("cents") or 0) + int(s.get("taxCents") or 0)
    out = []
    for s in db.collection("jobs").stream():
        j = s.to_dict() or {}
        if j.get("removeWhy") or j.get("deleted") or j.get("deletedAt") or (j.get("jobStatus") or "quoting") == "quoting":
            continue
        done = _day_of(j.get("completedAt"))
        if not (s.id in worked or (start.isoformat() <= done <= end.isoformat())):
            continue
        wanted = bool(((j.get("estimate") or {}).get("materials")) or j.get("orderItems"))
        if not wanted:
            continue
        got = on_job.get(s.id, 0) + _typed_cents(j)
        planned = _planned_cents(j)
        none = s.id not in on_job and not j.get("materials")
        short = planned >= PLANNED_FROM_CENTS and got < planned * SHORT_SHARE
        if not (none or short):
            continue
        out.append({"jobId": s.id, "job": _job_name(j, s.id), "finished": done or "",
                    "materialsPlanned": round(planned / 100, 2) if planned else None,
                    "receiptsOnJob": round(got / 100, 2), "noReceipts": none})
    return out


def _qb_all(qb, query):
    rows, start = [], 1
    entity = query.split(" from ", 1)[1].split()[0]
    while True:
        data = qb._call("GET", "query", params={"query": "%s startposition %d maxresults 1000" % (query, start)})
        got = ((data or {}).get("QueryResponse") or {}).get(entity) or []
        rows.extend(got)
        if len(got) < 1000:
            return rows
        start += 1000


UNSORTED_ACCOUNT = re.compile(r"uncategori[sz]ed|ask my accountant|suspense", re.I)


def _qb_facts(start, end):
    """From QuickBooks, read only: expenses in the period on an
    uncategorized account, and those of RECEIPT_FROM_CENTS or more with no
    receipt attached."""
    import quickbooks as qb
    buys = _qb_all(qb, "select * from Purchase where TxnDate >= '%s' and TxnDate <= '%s'" % (start, end))
    attached = set()
    for a in _qb_all(qb, "select * from Attachable"):
        for ref in a.get("AttachableRef") or []:
            e = ref.get("EntityRef") or {}
            if e.get("type") and e.get("value"):
                attached.add((e["type"], str(e["value"])))
    unsorted, bare, total = [], [], 0
    for p in buys:
        cents = _cents(p.get("TotalAmt"))
        total += cents
        row = {"date": str(p.get("TxnDate") or ""), "payee": str((p.get("EntityRef") or {}).get("name") or "")[:60],
               "dollars": round(cents / 100, 2), "account": ""}
        accts = [str(((ln.get("AccountBasedExpenseLineDetail") or {}).get("AccountRef") or {}).get("name") or "")
                 for ln in p.get("Line") or []]
        row["account"] = next((a for a in accts if a), "")[:60]
        if any(UNSORTED_ACCOUNT.search(a) for a in accts):
            unsorted.append(row)
        if cents >= RECEIPT_FROM_CENTS and ("Purchase", str(p.get("Id"))) not in attached:
            bare.append(row)
    big = lambda xs: sorted(xs, key=lambda x: -x["dollars"])[:LIST_MAX]
    since = [x for x in bare if x["date"] >= RECEIPTS_KEPT_FROM]
    before = [x for x in bare if x["date"] < RECEIPTS_KEPT_FROM]
    return {"expenses": len(buys), "expenseDollars": round(total / 100, 2),
            "uncategorized": {"count": len(unsorted), "dollars": round(sum(x["dollars"] for x in unsorted), 2), "biggest": big(unsorted)},
            "noReceiptAttached": {"count": len(since), "dollars": round(sum(x["dollars"] for x in since), 2), "biggest": big(since),
                                  "from": RECEIPT_FROM_CENTS / 100, "since": RECEIPTS_KEPT_FROM},
            "noReceiptBeforeKeptFrom": {"count": len(before), "dollars": round(sum(x["dollars"] for x in before), 2),
                                        "note": "Before receipts were kept for every purchase: expected."},
            "note": "Bank-feed items still waiting in QuickBooks' For review can't be read and aren't counted."}


def facts(db, start, end, now, yearly=False, qb=True):
    """What the code finds for the period [start, end] (dates)."""
    today = _today(now)
    all_rc = []
    for s in db.collection("receipts").stream():
        r = s.to_dict() or {}
        r["_id"] = s.id
        all_rc.append(r)
    lo, hi = start.isoformat(), end.isoformat()
    inside = [r for r in all_rc if lo <= str(r.get("date") or "")[:10] <= hi]
    by_place, personal, n_filed, months = {}, {}, 0, {}
    old_sort, to_pay, aside = [], [], []
    for r in all_rc:
        d = str(r.get("date") or "")[:10]
        st = stages.receipt_status(r)
        if d > hi:
            continue
        # Still to sort, unpaid or set aside: however old (an old one is
        # still a gap), not only those dated in the period.
        if st != "filed" or not (lo <= d <= hi):
            if st == "tosort" and not r.get("pulled"):
                try:
                    age = (today - datetime.date.fromisoformat(d)).days
                except ValueError:
                    age = OLD_TO_SORT_DAYS
                if age >= OLD_TO_SORT_DAYS:
                    old_sort.append(_row(r, r["_id"]))
            elif st == "topay" and str(r.get("dueDate") or "9999") < today.isoformat():
                to_pay.append(dict(_row(r, r["_id"]), due=r.get("dueDate")))
            elif st == "aside" and lo <= d:
                aside.append(_row(r, r["_id"]))
            continue
        if st == "filed":
            n_filed += 1
            mon = months.setdefault(str(r.get("date"))[:7], [0, 0])
            for p, c in _place_cents(r).items():
                if p == "personal":
                    v = (r.get("vendor") or "Other")[:40]
                    personal[v] = personal.get(v, 0) + c
                    mon[1] += c
                elif p not in stages.RECEIPT_OFF_BOOKS:
                    by_place[p] = by_place.get(p, 0) + c
                    mon[0] += c
    not_in_qb = []
    for r in all_rc:
        why = rp.not_in_qb(r)
        if why:
            not_in_qb.append(dict(_row(r, r["_id"]), why=why))
    big = lambda xs: sorted(xs, key=lambda x: -x["dollars"])[:LIST_MAX]
    out = {
        "period": {"from": lo, "to": hi, "today": today.isoformat(), "yearEnd": yearly},
        "receiptsKeptFrom": RECEIPTS_KEPT_FROM,
        "receipts": {"inPeriod": len(inside), "filed": n_filed,
                     "businessByPlace": {p: round(c / 100, 2) for p, c in sorted(by_place.items(), key=lambda x: -x[1])}},
        "stillToSort": {"count": len(old_sort), "dollars": round(sum(x["dollars"] for x in old_sort), 2),
                        "olderThanDays": OLD_TO_SORT_DAYS, "biggest": big(old_sort)},
        "billsPastDue": {"count": len(to_pay), "biggest": big(to_pay)},
        "setAside": {"count": len(aside), "dollars": round(sum(x["dollars"] for x in aside), 2)},
        "photosNotInQuickBooks": {"count": len(not_in_qb), "list": big(not_in_qb)},
        "jobsWithMaterialsButNoReceipts": _jobs_missing_receipts(db, start, end, all_rc)[:LIST_MAX * 2],
    }
    # Where the money went (the screen's table): business by place, his own
    # by store, both by month. Every check, not only the year's.
    tot = sum(personal.values())
    out["personalSpending"] = {"dollars": round(tot / 100, 2), "stores": len(personal),
                               "byStore": [{"store": v, "dollars": round(c / 100, 2)}
                                           for v, c in sorted(personal.items(), key=lambda x: -x[1])[:40]]}
    out["byMonth"] = [{"month": m, "business": round(v[0] / 100, 2), "personal": round(v[1] / 100, 2)}
                      for m, v in sorted(months.items()) if m.strip()]
    if qb:
        try:
            # Which receipt photos QuickBooks has entered (season check),
            # then its own expenses.
            for y in sorted({start.year, end.year}):
                rp.qb_check(db, str(y))
            sent_not_in = []
            for snap in db.collection("receipts").where("source", "==", "photo").stream():
                r = dict(snap.to_dict() or {}, _id=snap.id)
                h = r.get("qbHas")
                q = r.get("qbForward") or {}
                if rp.is_photo(r) and q.get("ok") and not q.get("byHand") and h and not h.get("entityId") \
                        and lo <= str(r.get("date") or "")[:10] <= hi:
                    sent_not_in.append(_row(r, r["_id"]))
            out["photosSentButNotEnteredInQuickBooks"] = {"count": len(sent_not_in), "list": big(sent_not_in),
                                                          "note": "Sent to QuickBooks but not accepted from its For review yet (or not found)."}
            out["quickbooks"] = _qb_facts(lo, hi)
        except Exception as err:  # noqa: BLE001
            print("booksaudit: QuickBooks not read:", err)
            out["quickbooksError"] = "QuickBooks couldn't be read (%s)" % str(err)[:120]
    return out


def _clean(items, facts_):
    job_ids = {j["jobId"] for j in facts_.get("jobsWithMaterialsButNoReceipts") or []}
    out = []
    for it in items or []:
        if not isinstance(it, dict) or not str(it.get("title") or "").strip():
            continue
        key = it.get("key") if it.get("key") in KEYS else "other"
        jid = it.get("jobId") if it.get("jobId") in job_ids else ""
        if it.get("key") == "job":
            key = ("job:" + jid) if jid else "other"
        out.append({"level": it.get("level") if it.get("level") in LEVELS else "small", "key": key,
                    "title": str(it["title"]).strip()[:120], "detail": str(it.get("detail") or "").strip()[:700],
                    "ask": str(it.get("ask") or "").strip()[:400], "fix": str(it.get("fix") or "").strip()[:400],
                    "place": it.get("place") if it.get("place") in PLACES else "",
                    "jobId": jid})
    out.sort(key=lambda x: LEVELS.index(x["level"]))
    return out[:40]


def _mark(i):
    """What a tick is kept against: the item's key, or its title when the
    key says nothing (other)."""
    return i.get("key") if i.get("key") and i.get("key") != "other" else "t:" + (i.get("title") or "")


def _old_ticks(*docs):
    """{mark: tick} from earlier lists (an earlier run of the same check,
    and for the tax-time check the year-end one)."""
    out = {}
    for d in docs:
        for n, i in enumerate((d or {}).get("items") or []):
            t = ((d or {}).get("ticks") or {}).get(str(n))
            if t and _mark(i) not in out:
                out[_mark(i)] = t
    return out


def check(db, client, aid, kind, label, start, end, now, by="Job Hub"):
    """Works out the facts, has Claude write the list, stores it. Returns
    (record, usage)."""
    yearly = kind in ("year", "tax")
    f = facts(db, start, end, now, yearly=yearly)
    content = "PERIOD: %s (%s to %s)\nFACTS (JSON):\n%s" % (label, start, end, json.dumps(f, ensure_ascii=False)[:60000])
    got, used, err = rc._ask(client, AUDIT_SYSTEM, content, AUDIT_SCHEMA, "medium")
    stamp = now.isoformat()
    rec = {"id": aid, "kind": kind, "label": label, "from": start.isoformat(), "to": end.isoformat(),
           "at": stamp, "by": by, "facts": f, "error": None}
    if err or not got:
        rec.update({"error": "Claude couldn't write the list (%s)" % (err or "no answer"), "summary": "", "items": []})
    else:
        rec.update({"summary": str(got.get("summary") or "").strip()[:1200], "items": _clean(got.get("items"), f)})
    ref = db.collection("booksAudits").document(aid)
    had = ref.get().to_dict() or {}
    # A run that failed never takes the place of a list already made: the
    # failure is noted beside it.
    if rec.get("error") and had.get("items") and not had.get("error"):
        ref.update({"lastError": rec["error"], "lastErrorAt": stamp})
        return dict(had, id=aid, lastError=rec["error"]), rc.types_usage(used)
    # Ticks made on an earlier run of the same check stay with their item;
    # the tax-time check starts from the year-end one's (same year).
    year = (db.collection("booksAudits").document(aid.replace("-tax", "-year")).get().to_dict() or {}) if kind == "tax" else {}
    old = _old_ticks(had, year)
    rec["ticks"] = {str(n): old[_mark(i)] for n, i in enumerate(rec.get("items") or []) if old.get(_mark(i))}
    ref.set(rec)
    return rec, rc.types_usage(used)


def _counts(rec):
    """(big, questions, small) among the items not ticked off."""
    ticks = rec.get("ticks") or {}
    left = [i for n, i in enumerate(rec.get("items") or []) if not ticks.get(str(n))]
    return (sum(1 for i in left if i["level"] == "big"), sum(1 for i in left if i.get("ask")),
            sum(1 for i in left if i["level"] != "big"))


def words(rec):
    """'2 big, 5 small, 3 questions for your accountant'."""
    big, asks, small = _counts(rec)
    parts = ["%d big" % big] if big else []
    if small:
        parts.append("%d small" % small)
    if asks:
        parts.append("%d question%s for your accountant" % (asks, "" if asks == 1 else "s"))
    return ", ".join(parts)


def _card(db, rec, now):
    """His to-do: go over the list (My to-dos, Today), with the button to it."""
    import tidy
    bref = db.collection("boards").document("todo")
    board = (bref.get().to_dict() or {})
    cols = [c for c in (board.get("columns") or []) if isinstance(c, dict) and c.get("id")]
    if not cols:
        return ""
    today = next((c["id"] for c in cols if str(c.get("name") or "").strip().lower() == "today"), cols[0]["id"])
    done_col = tidy._done_col(board)
    cid = "ba" + re.sub(r"[^a-z0-9]", "", rec["id"].lower())
    ref = bref.collection("cards").document(cid)
    cur = ref.get().to_dict() or {}
    if cur and not cur.get("doneAt") and not (done_col and cur.get("column") == done_col):
        return ""
    big, asks = _counts(rec)[:2]
    stamp = now.isoformat()
    ref.set({
        "title": ("🔎 Go over the %s" % rec["label"])[:200],
        "notes": ("%s\n\nOn the list: %s. Tick each off on Money → Books check; this card goes to Done when they're all ticked." % (
            rec.get("summary") or "", words(rec) or "nothing"))[:5000],
        "checklist": [], "column": today, "order": int(now.timestamp() * 1000),
        "due": _today(now).isoformat(), "dueTime": None, "remindMins": None, "hasReminder": False, "remindUids": [],
        "noReminder": False, "type": None, "urgency": "normal", "labels": [], "color": None, "assignees": [],
        "noClaude": True, "goTo": "money:audit",
        "doneAt": None, "createdAt": stamp, "createdBy": "Job Hub", "updatedAt": stamp, "updatedBy": "Job Hub",
    })
    return cid


def run(db, people, now, client_fn=None):
    """The 5-minute run: a check whose day has come and isn't done, once an
    hour at most (TRIES a check), 7 am to 9 pm. Returns who was told."""
    local = now.astimezone(dg.TZ)
    if not (7 <= local.hour < 21) or not client_fn:
        return []
    due = checks_due(now)
    if not due:
        return []
    aid, kind, label, start, end = due
    have = db.collection("booksAudits").document(aid).get().to_dict() or {}
    # Done: a list made with QuickBooks read (one made while QuickBooks
    # couldn't be read is tried again, keeping its ticks).
    if have and not have.get("error") and not (have.get("facts") or {}).get("quickbooksError"):
        return []
    day = local.strftime("%Y-%m-%d")
    tries = int(have.get("tries") or 0) if have.get("triesDay") == day else 0
    if tries >= TRIES:
        return _tell_failed(db, people, aid, label, now)
    try:
        db.collection("reminderLog").document("booksaudit_%s_%s" % (aid, local.strftime("%Y%m%d%H"))).create({"at": now.isoformat()})
    except AlreadyExists:
        return []
    import spend
    if spend.over_cap(db):
        return []
    try:
        rec, usage = check(db, client_fn(), aid, kind, label, start, end, now)
        if usage is not None:
            spend.record(db, spend.today(), "booksaudit", rc.MODEL, usage)
    except Exception as err:      # noqa: BLE001
        print("booksaudit: %s failed: %s" % (aid, err))
        patch = {"tries": tries + 1, "triesDay": day, "lastError": str(err)[:200], "lastErrorAt": now.isoformat()}
        if not have.get("items"):
            patch.update({"id": aid, "label": label, "error": str(err)[:200], "at": now.isoformat()})
        db.collection("booksAudits").document(aid).set(patch, merge=True)
        return []
    if rec.get("error") or rec.get("lastError") or (rec.get("facts") or {}).get("quickbooksError"):
        db.collection("booksAudits").document(aid).set({"tries": tries + 1, "triesDay": day}, merge=True)
        # A list made all but QuickBooks is still worth telling once.
        if not (rec.get("items") and not have.get("items") and not rec.get("error")):
            return []
    # Made again after a run that missed QuickBooks: told already.
    if have.get("items") and not have.get("error"):
        return []
    _card(db, rec, now)
    said = words(rec)
    return _push(people, aid, "🔎 " + label, (said + " — tap to go over them") if said else "Nothing to fix — the books look tidy")


def _push(people, aid, title, body):
    told = []
    for uid, u in people.items():
        if u.get("role") != "owner":
            continue
        try:
            told.append({"uid": uid, "booksAudit": aid, "phones": dg.send_push(uid, {"push": {"title": title, "body": body}},
                                                                                tag="yd-booksaudit", ttl=72 * 3600, opens="booksaudit")})
        except Exception as err:  # noqa: BLE001
            print("booksaudit: push failed:", uid, err)
    return told


def _tell_failed(db, people, aid, label, now):
    """A check that failed every try: said once (a buzz), with Try again on
    its screen."""
    try:
        db.collection("reminderLog").document("booksauditfail_" + aid).create({"at": now.isoformat()})
    except AlreadyExists:
        return []
    return _push(people, aid, "🔎 The " + label + " couldn't run",
                 "Claude or QuickBooks couldn't be reached. Tap, then Try again.")


AGAIN = re.compile(r"^(\d{4})-(year|tax|q[1-3])$")


def run_now(db, client, now, uid, span="quarter", again=""):
    """By hand: the quarter so far, the year so far ("Check the books now"),
    or a scheduled check run again (`again`: its id, Try again). Returns
    (record, usage)."""
    m = AGAIN.match(str(again or ""))
    if m:
        kind = m.group(2)
        # The id names the period; the year it ran in is the next for year/tax.
        aid, label, start, end = _plan(kind, int(m.group(1)) + (1 if kind in ("year", "tax") else 0))
        return check(db, client, aid, kind, label, start, end, now, by=uid)
    today = _today(now)
    if span == "year":
        start = datetime.date(today.year, 1, 1)
        aid = "now-year-%s" % today.isoformat()
        label = "Books check, %d so far (%s %d)" % (today.year, today.strftime("%b"), today.day)
        return check(db, client, aid, "nowyear", label, start, today, now, by=uid)
    q = (today.month - 1) // 3 + 1
    start = datetime.date(today.year, 3 * (q - 1) + 1, 1)
    aid = "now-%s" % today.isoformat()
    label = "Books check, Q%d so far (%s %d)" % (q, today.strftime("%b"), today.day)
    return check(db, client, aid, "now", label, start, today, now, by=uid)

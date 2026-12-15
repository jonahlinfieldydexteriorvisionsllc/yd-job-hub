"""Every receipt photo sent in reaches QuickBooks, or says why not.

Jonah, 15 Dec 2026: "there should be automatic retry for phone uploads and if
they dont work after the retry they go to a folder for me to see why they
arent sending i need to make sure 100% of the receipts i upload make it to
quickbooks", and "at the end of each season once we verify every receipt ive
uploaded to the hub made it to quickbooks we can delete them off the job hub
storage."

How a photo can fail to get there, and what is done about each:
  - the phone has no signal: it keeps the photo and sends it by itself
    (receipts.js, as before);
  - Claude can't read it, or is busy: the phone tries again by itself, a few
    times over about 20 minutes, then sends it to be KEPT unread
    (keep_unread): the picture is saved with an empty receipt, goes to
    QuickBooks as it is (QuickBooks reads it itself), and Claude reads it
    again by itself later (read_kept, from sweep);
  - Claude says it is no receipt (or $0, or a payment to a person): kept the
    same way but HELD -- not sent until Jonah says, under "Not in QuickBooks
    yet" on the Receipts tab;
  - the email to QuickBooks fails: tried again by itself 10 minutes, 1 hour
    and 4 hours later (receipts.QB_RETRY_MIN), then `stuck`, under "Not in
    QuickBooks yet" with the error, and one buzz to his phone;
  - read as personal and later filed for the business, or never sent for
    any other reason: sent within the hour (sweep).
Retrying costs nothing in Claude credits: a send is one Gmail email. Only a
photo Claude couldn't read is read again (twice at most, by itself).

At the end of a season (qb_check, delete_photos): QuickBooks is asked which
of the photos it has -- an attachment named the way the photo was sent
(receipt-<last 12 of the receipt id>.<ext>), attached to an expense once he
has accepted it from For review -- and only those photos may be deleted from
Job Hub's storage. The receipt and its lines stay. Personal photos are never
in QuickBooks; they are kept for his yearly look at spending and deleted only
when he says so.
"""

import base64
import datetime
import hashlib
import re

from firebase_admin import firestore
from google.api_core.exceptions import AlreadyExists

import digest as dg
import receipts as rc
import stages

# Photos kept unread by one person in a day (a stuck camera button must not
# fill the storage). No Claude call is made for them.
KEEP_PER_DAY = 60
# A kept photo Claude couldn't read is read again this long after it came in,
# and after the first re-read: twice at most by itself, then "Read it again".
READ_AGAIN_MIN = (30, 180)
# Sends tried in one 5-minute run at most (each is a Gmail call).
SENDS_A_RUN = 10
# A photo saved this recently is still being sent by the request that saved it.
SETTLE_MIN = 10
HELD_KINDS = (rc.REFUSED_NOT_RECEIPT, rc.REFUSED_ZERO, rc.REFUSED_PERSON)
# Photos sent in before this day are never sent to QuickBooks by themselves:
# one not sent then may have been entered by hand since (sent twice is two
# expenses). One that should have gone shows under "Not in QuickBooks yet"
# for him to say. KEEP THE SAME as receipts.js QB_SWEEP_FROM.
SWEEP_FROM = "2026-12-15"
KEPT_WHY = "Claude couldn't read the photo yet — it tries again by itself"


def is_photo(r):
    return bool(r) and (r.get("source") == "photo" or bool(r.get("photoPath")))


def _waits_for_personal(r):
    """A photo still to sort that may be a household's: not sent before a
    person says (a crew member's read as personal, or his own filing itself
    under Personal)."""
    if stages.receipt_status(r) != "tosort" or r.get("splits"):
        return False
    to = (r.get("sentFor") or {}).get("to") or ""
    return to == "personal" or (not to and r.get("whose") == "personal" and r.get("kind") != rc.LOAN_KIND)


def _unread_unsaid(r):
    """Kept unread, still to sort, and nobody said where it goes ("Just
    take it"): it may be a household's, so it waits for Claude's read or a
    person -- never sent as it is."""
    return bool(r.get("unread")) and not (r.get("sentFor") or {}).get("to") \
        and stages.receipt_status(r) == "tosort" and not r.get("splits")


def should_send(r):
    """Whether this photo receipt is one QuickBooks must get and hasn't."""
    if not is_photo(r) or not r.get("photoPath"):
        return False
    q = r.get("qbForward") or {}
    if q.get("ok"):
        return False
    # Held (Claude said it is no receipt, or couldn't read one nobody said
    # where it goes): only once a person has filed it somewhere -- then it is
    # a receipt, theirs to say.
    if q.get("held") and stages.receipt_status(r) != "filed":
        return False
    if _unread_unsaid(r):
        return False
    # Filed only under Personal, a bill not paid yet, marked not a receipt,
    # or set aside as already entered in QuickBooks by hand.
    if rc._not_for_qb(r) or stages.receipt_status(r) == "aside":
        return False
    return not _waits_for_personal(r)


def _from_before(r):
    """Sent in before the sweep began (SWEEP_FROM): never sent by itself."""
    return str(r.get("createdAt") or "") < SWEEP_FROM


def not_in_qb(r):
    """'stuck' | 'held' | 'old' | '' -- what puts a photo under "Not in
    QuickBooks yet" on the Receipts tab (receipts.js notInQb keeps the
    same): tries used up, held by Claude's read, or one from before the
    sweep that should have gone and didn't."""
    if not is_photo(r) or not stages.receipt_counts(r) or rc._not_for_qb(r) or stages.receipt_status(r) == "aside":
        return ""
    q = r.get("qbForward") or {}
    if q.get("ok"):
        return ""
    if q.get("held"):
        # Filed by a person since: on its way within the hour (sweep).
        return "" if stages.receipt_status(r) == "filed" else "held"
    if q.get("stuck"):
        return "stuck"
    return "old" if _from_before(r) and should_send(r) else ""


def plain_why(error):
    """Why a send failed, in words for Jonah (receipts.js plainQbWhy keeps
    the same); the raw error stays on the record."""
    e = str(error or "")
    if re.search(r"No QuickBooks receipt address", e, re.I):
        return "QuickBooks' receipt address isn't set (Receipts → QuickBooks)"
    if re.search(r"no photo kept|404|Not Found", e, re.I):
        return "the photo itself is missing from Job Hub"
    if re.search(r"Gmail said 40[13]|invalid_grant|unauthori[sz]ed|access token", e, re.I):
        return "Job Hub's Gmail sign-in needs fixing"
    if re.search(r"Gmail said (5\d\d|429)|timed? ?out|connection|temporar", e, re.I):
        return "Gmail couldn't be reached to send it"
    return "the email to QuickBooks didn't go"


# ------------------------------------------------------------ kept unread

def keep_unread(db, body, uid, who, owner=False):
    """A photo the phone could not get read (Claude failed or said it is no
    receipt), kept with an empty receipt so it is never lost. `body.refused`:
    Claude's reason, when it turned it away (HELD_KINDS) -- then held, not
    sent to QuickBooks until Jonah says. `body.why`: the last error. Returns
    {id, what 'kept', held} or {error}. The same photo twice is one."""
    raw, mime, err = rc.photo_bytes(body)
    if raw is None:
        return err
    key = hashlib.sha1(raw).hexdigest()[:20]
    mid = "photo-" + key
    # Already here: kept before, or read and saved by a request whose answer
    # never reached the phone -- never a second record or send.
    have = rc.photo_receipt(db, key)
    if have:
        return {"id": have[0], "what": "kept", "already": True, "sent": False}
    # An id of its own (never one a read makes: receipts.receipt_id), so the
    # read later makes the real receipt beside it (read_kept).
    rid = "rck" + key
    ref = db.collection("receipts").document(rid)
    if ref.get().exists:
        return {"id": rid, "what": "kept", "already": True, "sent": False}
    now = dg._now()
    day = now.astimezone(dg.TZ).strftime("%Y-%m-%d")
    count = db.collection("claudeUsage").document(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"))
    snap = count.get()
    if (((snap.to_dict() or {}).get("keptBy") or {}).get(uid, 0) if snap.exists else 0) >= KEEP_PER_DAY:
        return {"error": "That's %d photos kept today — the rest can wait for tomorrow" % KEEP_PER_DAY}
    count.set({"keptBy": {uid: firestore.Increment(1)}}, merge=True)
    jobs = rc._jobs(db)
    sent_for = rc._sent_for(db, body, jobs, uid, who, owner)
    sent_for.pop("problem", "")
    refused = str(body.get("refused") or "")
    held = refused in HELD_KINDS
    why = str(body.get("why") or "").strip()[:200] or "Claude couldn't read it"
    path = rc.keep_photo(rid, raw, mime)
    unread = {"kind": refused if held else "unread", "why": why, "at": now.isoformat(), "reads": 0}
    if not held:
        unread["nextReadAt"] = (now + datetime.timedelta(minutes=READ_AGAIN_MIN[0])).isoformat()
    rec = {
        "vendor": "", "orderNo": "", "date": day, "docType": "other", "kind": "other", "whose": "unsure",
        "paid": False, "lines": [], "taxCents": 0, "totalCents": 0, "deliverTo": "", "jobHint": "",
        "summary": "", "fulfilment": "", "deliveryDate": "", "dueDate": "", "po": "",
        "suggest": ({"jobId": sent_for["jobId"], "why": "%s %s" % (who, rc.HOW_WORDS.get(sent_for["how"], "picked it"))}
                    if sent_for["to"] == "job" and sent_for["jobId"] else None),
        "status": "new", "skipWhy": "", "skippedBy": "", "splits": [],
        "mail": [{"id": mid, "threadId": "", "from": ("Photo from " + who)[:200], "subject": "Receipt photo",
                  "at": int(now.timestamp() * 1000)}],
        "link": "", "createdAt": now.isoformat(), "updatedAt": now.isoformat(), "model": "",
        "addedBy": uid, "addedByName": who, "source": "photo", "photoKey": key, "sentFor": sent_for, "photoPath": path,
        "unread": unread,
        "auto": {"state": "needs", "at": now.isoformat(),
                 "why": ("Claude says: %s — you say whether it is a receipt" % why.rstrip(". ")) if held else KEPT_WHY},
    }
    if held:
        rec["qbForward"] = {"ok": False, "held": True, "at": now.isoformat(), "error": why}
    ref.set(rec)
    # Said to be for the business (a job, a truck, the shop...): on to
    # QuickBooks now, read or not -- QuickBooks reads the picture itself.
    # Left to Job Hub ("Just take it") it may be a household's: it waits for
    # Claude's read, or a person (_unread_unsaid).
    if not held and sent_for["to"] and sent_for["to"] != "personal":
        rc.forward_to_qb(db, rid, raw, mime)
    return {"id": rid, "what": "kept", "held": held, "to": sent_for["to"],
            "sent": not held and bool(sent_for["to"]) and sent_for["to"] != "personal",
            "name": sent_for.get("jobName") or sent_for.get("name") or ""}


def read_kept(client, db, rid, people=None):
    """Claude reads a kept photo again. On a good read the receipt is made
    the way a photo's always is (receipts.from_photo), keeping who sent it,
    where for, the photo and whether QuickBooks has it. Otherwise the kept
    record stays, one read more. Returns (from_photo's answer, usage)."""
    ref = db.collection("receipts").document(rid)
    r = ref.get().to_dict() or {}
    u = r.get("unread")
    if not u or not r.get("photoPath"):
        return {"error": "That one has been read already"}, None
    blob = rc._bucket().blob(r["photoPath"])
    raw = blob.download_as_bytes()
    mime = "image/" + rc._photo_kind(raw, blob.content_type or "image/jpeg")
    sf = r.get("sentFor") or {}
    body = {"mediaType": mime, "data": base64.b64encode(raw).decode(), "forTo": sf.get("to") or "",
            "jobId": sf.get("jobId") or "", "equipmentId": sf.get("equipmentId") or "",
            "how": sf.get("how") or "", "odometer": sf.get("odometer")}
    people = people if people is not None else dg._people()
    owner = (people.get(r.get("addedBy")) or {}).get("role") == "owner"
    # The kept record stays until the read has made the real receipt beside
    # it (its id is never one a read makes), so nothing is lost if this stops
    # half way.
    try:
        out, usage = rc.from_photo(client, body, r.get("addedBy") or "", r.get("addedByName") or "someone", owner, again=r)
    except Exception as err:
        # Counted as a read, so one that fails the same way every time stops
        # being tried by itself (and paid for) after READ_AGAIN_MIN.
        _read_failed(ref, r, u, "Claude couldn't be asked just now (%s)" % str(err)[:80])
        raise
    if out.get("error"):
        reads = int(u.get("reads") or 0) + 1
        u = dict(u, reads=reads, why=str(out["error"])[:200], at=dg._now().isoformat())
        u.pop("nextReadAt", None)
        if out.get("refused") in HELD_KINDS:
            u["kind"] = out["refused"]
        elif reads < len(READ_AGAIN_MIN) and u.get("kind") == "unread":
            u["nextReadAt"] = (dg._now() + datetime.timedelta(minutes=READ_AGAIN_MIN[reads])).isoformat()
        r["unread"] = u
        if not u.get("nextReadAt"):
            r["auto"] = {"state": "needs", "at": dg._now().isoformat(),
                         "why": ("Claude says: %s — you say whether it is a receipt" % u["why"].rstrip(". "))
                         if u.get("kind") in HELD_KINDS else "Claude couldn't read the photo — tap Read it again, or say where it goes"}
            q = r.get("qbForward") or {}
            # Turned away now, or never readable with nowhere said: held,
            # shown under "Not in QuickBooks yet" for him to say.
            if not q.get("ok") and (u.get("kind") in HELD_KINDS or _unread_unsaid(r)):
                r["qbForward"] = {"ok": False, "held": True, "at": dg._now().isoformat(),
                                  "error": u["why"] if u.get("kind") in HELD_KINDS
                                  else "Claude couldn't read it, and nobody said where it goes"}
        ref.set(r)
        return out, usage
    # Read: the real receipt is made. One that matched a receipt already here
    # (its email came first) takes this photo and its QuickBooks send when it
    # has none, so its email is not sent on as well.
    if out.get("id") and out.get("id") != rid:
        if out.get("what") != "new":
            mref = db.collection("receipts").document(out["id"])
            m = mref.get().to_dict() or {}
            patch = {}
            if (r.get("qbForward") or {}).get("ok") and not (m.get("qbForward") or {}).get("ok"):
                patch["qbForward"] = r["qbForward"]
            if not m.get("photoPath"):
                patch["photoPath"] = r["photoPath"]
            if patch:
                mref.set(patch, merge=True)
        ref.delete()
    return out, usage


def _read_failed(ref, r, u, why):
    """A read of a kept photo that raised: one read more, the next later or
    none (then held if nobody said where it goes)."""
    reads = int(u.get("reads") or 0) + 1
    u = dict(u, reads=reads, at=dg._now().isoformat())
    u.pop("nextReadAt", None)
    if reads < len(READ_AGAIN_MIN) and u.get("kind") == "unread":
        u["nextReadAt"] = (dg._now() + datetime.timedelta(minutes=READ_AGAIN_MIN[reads])).isoformat()
    patch = {"unread": u}
    if not u.get("nextReadAt"):
        patch["auto"] = {"state": "needs", "at": dg._now().isoformat(),
                         "why": "Claude couldn't read the photo — tap Read it again, or say where it goes"}
        if not (r.get("qbForward") or {}).get("ok") and _unread_unsaid(r):
            patch["qbForward"] = {"ok": False, "held": True, "at": dg._now().isoformat(),
                                  "error": "Claude couldn't read it, and nobody said where it goes"}
    try:
        ref.update(patch)
    except Exception as err:      # noqa: BLE001
        print("receiptphotos: read failure not noted:", err)


# -------------------------------------------------- what Jonah says about one

def mark(db, rid, how, uid):
    """From "Not in QuickBooks yet": 'byHand' -- he put it in QuickBooks
    himself; 'anyway' -- a held photo is a receipt after all: sent now.
    Returns the new qbForward, or {error}."""
    ref = db.collection("receipts").document(rid)
    r = ref.get().to_dict() or {}
    if not r:
        return {"error": "Which receipt?"}
    now = dg._now().isoformat()
    if how == "byHand":
        out = {"ok": True, "at": now, "byHand": True, "by": uid}
        ref.update({"qbForward": out})
        return out
    if (r.get("qbForward") or {}).get("ok"):
        return dict(r["qbForward"], already=True)
    if how == "anyway" and rc._not_for_qb(r):
        return {"error": "It's filed as Personal (or isn't a receipt) — never sent to QuickBooks"}
    if how == "anyway":
        u = r.get("unread") or {}
        patch = {"qbForward": {"ok": False, "at": now, "error": "", "tries": 0}}
        if u:
            # Still unread: Claude may read it later by hand, but it is a
            # receipt now, whatever it said.
            patch["unread"] = dict(u, kind="unread")
            patch["auto"] = {"state": "needs", "at": now, "why": "Say where it goes (Claude couldn't read it)"}
        ref.update(patch)
        return rc.forward_to_qb(db, rid, by_hand=True)
    return {"error": "What should happen to it?"}


# --------------------------------------------------------------- the sweep

def _due(iso, now):
    return not iso or str(iso) <= now.isoformat()


def _old_enough(r, now):
    at = str(r.get("createdAt") or "")
    try:
        made = datetime.datetime.fromisoformat(at)
    except ValueError:
        return True
    return (now - made).total_seconds() >= SETTLE_MIN * 60


def sweep(db, people, now, client_fn=None):
    """Every 5 minutes (reminders.py): failed sends due again, sent; once an
    hour, every photo receipt looked over -- one never sent that should be
    (read as personal and since filed for the business, say) is sent, and a
    kept photo due another read is read. A photo newly stuck is one buzz to
    the owners. Returns what it did for the run's log."""
    out = {"sent": 0, "failed": 0, "read": 0, "told": []}
    sends = 0
    stuck = []
    try:
        failed = list(db.collection("receipts").where("qbForward.ok", "==", False).stream())
    except Exception as err:      # noqa: BLE001
        print("receiptphotos: failed sends not read:", err)
        failed = []
    for s in failed:
        r = s.to_dict() or {}
        q = r.get("qbForward") or {}
        if not is_photo(r):
            continue
        if q.get("stuck"):
            if not_in_qb(r) == "stuck":
                stuck.append((s.id, r))
            continue
        if not should_send(r) or _from_before(r) or not _due(q.get("nextAt"), now) or sends >= SENDS_A_RUN:
            continue
        sends += 1
        got = rc.forward_to_qb(db, s.id)
        out["sent" if got.get("ok") else "failed"] += 1
        if got.get("stuck") and not_in_qb(dict(r, qbForward=got)) == "stuck":
            stuck.append((s.id, dict(r, qbForward=got)))
    hour = now.astimezone(dg.TZ).strftime("%Y%m%d%H")
    try:
        db.collection("reminderLog").document("photoqb_" + hour).create({"at": now.isoformat()})
        hourly = True
    except AlreadyExists:
        hourly = False
    except Exception as err:      # noqa: BLE001
        print("receiptphotos: hourly look not claimed:", err)
        hourly = False
    if hourly:
        try:
            photos = list(db.collection("receipts").where("source", "==", "photo").stream())
        except Exception as err:  # noqa: BLE001
            print("receiptphotos: photos not read:", err)
            photos = []
        for s in photos:
            r = s.to_dict() or {}
            q = r.get("qbForward") or {}
            if (not q or q.get("held")) and should_send(r) and not _from_before(r) and _old_enough(r, now) \
                    and sends < SENDS_A_RUN:
                sends += 1
                got = rc.forward_to_qb(db, s.id)
                out["sent" if got.get("ok") else "failed"] += 1
    # Kept photos due another read, every run: few, so asked for by
    # themselves (not the hourly look over every photo).
    reads = []
    try:
        for s in db.collection("receipts").where("unread.kind", "==", "unread").stream():
            u = (s.to_dict() or {}).get("unread") or {}
            if u.get("nextReadAt") and _due(u["nextReadAt"], now):
                reads.append(s.id)
    except Exception as err:      # noqa: BLE001
        print("receiptphotos: kept photos not read:", err)
    if reads and client_fn:
        import spend
        if not spend.over_cap(db):
            client = client_fn()
            for rid in reads[:3]:
                try:
                    got, usage = read_kept(client, db, rid, people)
                    out["read"] += 1
                    if usage is not None:
                        spend.record(db, spend.today(), "receiptphoto", rc.MODEL, usage)
                except Exception as err:   # noqa: BLE001
                    print("receiptphotos: %s not read again: %s" % (rid, err))
    out["told"] = _tell_stuck(db, people, now, stuck)
    return out


def _tell_stuck(db, people, now, stuck):
    """One buzz to the owners for photos newly stuck (each told once)."""
    new = []
    for rid, r in stuck:
        try:
            db.collection("reminderLog").document("qbstuck_" + rid).create({"at": now.isoformat()})
            new.append(r)
        except AlreadyExists:
            continue
        except Exception as err:  # noqa: BLE001
            print("receiptphotos: stuck %s not claimed: %s" % (rid, err))
    if not new:
        return []
    if len(new) == 1:
        r = new[0]
        title = "🧾 A receipt didn't reach QuickBooks"
        body = "%s%s — %s. Job Hub tried for about 5 hours. Tap to fix it." % (
            (r.get("vendor") or "Receipt photo")[:40],
            (" $%.2f" % (r["totalCents"] / 100)) if r.get("totalCents") else "",
            plain_why((r.get("qbForward") or {}).get("error")))
    else:
        title = "🧾 %d receipts didn't reach QuickBooks" % len(new)
        body = "Job Hub tried each for about 5 hours. Tap to see why and fix them."
    told = []
    for uid, u in people.items():
        if u.get("role") != "owner":
            continue
        try:
            told.append({"uid": uid, "qbStuck": len(new), "phones": dg.send_push(
                uid, {"push": {"title": title, "body": body[:180]}}, tag="yd-qbstuck", ttl=48 * 3600, opens="qbmissing")})
        except Exception as err:  # noqa: BLE001
            print("receiptphotos: stuck push failed:", uid, err)
    return told


# ------------------------------------------------- the end of a season

def _qb_receipt_files():
    """{filename lower: attachable} for every attachment in QuickBooks named
    the way Job Hub sends a photo (receipt-...)."""
    import quickbooks as qb
    found, start = {}, 1
    while True:
        data = qb._call("GET", "query", params={
            "query": "select * from Attachable where FileName like 'receipt-%%' startposition %d maxresults 1000" % start})
        rows = ((data or {}).get("QueryResponse") or {}).get("Attachable") or []
        for a in rows:
            name = str(a.get("FileName") or "").lower()
            if name:
                found[name] = a
        if len(rows) < 1000:
            return found
        start += 1000


IN_BOOKS = ("Purchase", "Bill", "BillPayment", "JournalEntry", "Deposit", "VendorCredit", "Expense")


def qb_check(db, year=None):
    """Asks QuickBooks which photos it has, and notes it on each photo
    receipt (qbHas): {at, found, attachableId, entity, entityId}. `entity`
    is set once the photo is on an entered expense (accepted from For
    review); found without one, it has been opened in For review but not
    entered. Returns counts."""
    files = _qb_receipt_files()
    now = dg._now().isoformat()
    out = {"photos": 0, "inBooks": 0, "forReview": 0, "notFound": 0, "byHand": 0, "personal": 0, "gone": 0}
    for s in db.collection("receipts").where("source", "==", "photo").stream():
        r = s.to_dict() or {}
        if year and not str(r.get("date") or "").startswith(str(year)):
            continue
        if not r.get("photoPath"):
            if r.get("photoGone"):
                out["gone"] += 1
            continue
        out["photos"] += 1
        if rc._not_for_qb(r):
            out["personal"] += 1
            continue
        q = r.get("qbForward") or {}
        sent = str(q.get("file") or "").lower()
        stem = sent.rsplit(".", 1)[0] + "." if sent else "receipt-%s." % s.id[-12:].lower()
        a = next((v for k, v in files.items() if k.startswith(stem)), None)
        has = {"at": now, "found": bool(a)}
        if not a and q.get("byHand"):
            # He put it in QuickBooks himself, under a name of his own.
            has["byHand"] = True
            out["byHand"] = out.get("byHand", 0) + 1
        if a:
            has["attachableId"] = str(a.get("Id") or "")
            ref = next((x.get("EntityRef") or {} for x in a.get("AttachableRef") or []
                        if (x.get("EntityRef") or {}).get("type") in IN_BOOKS), None)
            if ref:
                has.update({"entity": ref.get("type") or "", "entityId": str(ref.get("value") or "")})
                out["inBooks"] += 1
            else:
                out["forReview"] += 1
        elif not has.get("byHand"):
            out["notFound"] += 1
        s.reference.update({"qbHas": has})
    return out


def delete_photos(db, ids, uid, personal=False):
    """Deletes from Job Hub's storage the photos of these receipts that
    QuickBooks has on an entered expense (qbHas.entityId) -- or, with
    `personal`, of receipts filed only under Personal, which never go to
    QuickBooks. Anything else in `ids` is left. The receipt and its lines
    stay; photoGone says when and why. Returns {deleted, left}."""
    out = {"deleted": 0, "left": 0}
    now = dg._now().isoformat()
    for rid in list(dict.fromkeys(str(i) for i in ids or []))[:500]:
        if not re.match(r"^rc[a-z0-9]{6,40}$", rid):
            out["left"] += 1
            continue
        ref = db.collection("receipts").document(rid)
        r = ref.get().to_dict() or {}
        path = r.get("photoPath")
        # QuickBooks itself has it on an entered expense; or (personal) it
        # never goes there. One he said he put in himself is kept: QuickBooks
        # can't confirm it, and the photo may be the only copy.
        in_qb = bool((r.get("qbHas") or {}).get("entityId"))
        ok = path and ((in_qb and not personal and not rc._not_for_qb(r)) or
                       (personal and rc._not_for_qb(r) and stages.receipt_counts(r)))
        if not ok:
            out["left"] += 1
            continue
        try:
            rc._bucket().blob(path).delete()
        except Exception as err:  # noqa: BLE001
            if "404" not in str(err) and "Not Found" not in str(err):
                print("receiptphotos: %s not deleted: %s" % (path, err))
                out["left"] += 1
                continue
        ref.update({"photoPath": None, "photoGone": {"at": now, "by": uid, "path": path,
                                                     "why": "personal" if personal else "inQuickBooks"}})
        out["deleted"] += 1
    return out

"""YD Job Hub -- calendar reminders: the phone pop-up before something on the
calendar, the way Google Calendar does it.

Cloud Scheduler calls this every five minutes. Each run looks at the entries
and cards dated near now, works out when each of their occurrences starts --
repeats and all, with the same rules as the calendar screen -- and sends a
phone notification for every reminder that came due since the last run.

What a run reads, it reads ONCE and every kind of reminder below shares it:
the calendars and boards (one stream each), each calendar's entries that can
land in the next week and a day (digest.events_near: dated then, repeating,
or running over several days), each board's cards due then, and everybody's
settings in one go. Each kind used to read them all again for itself --
130-odd reads every five minutes, most of the day's free allowance (review,
12 Oct 2026). A reminder is set at most MAX_LEAD_MIN ahead, so nothing
outside that window can come due.

Each reminder is sent once. The first run to send one records it in
reminderLog/{calendar}_{event}_{day}, created only if it does not exist yet,
so two runs that overlap (or a retry) cannot buzz anyone twice.

Who gets it: whoever set the reminder, and the crew on the entry -- but only
people who can see that calendar. A reminder must never put an entry's title
on the phone of someone the calendar was not shared with.

The same five-minute run also stops any shift nobody clocked out of once it
reaches the owner's limit (autoclock.py), before the reminders.
"""

import datetime
import re

from google.api_core.exceptions import AlreadyExists

import digest as dg

# The scheduler fires every five minutes; a reminder is due if it fell in the
# last sixteen, so a run that starts late -- or one that was skipped, or one
# whose push the service turned away (the claim is given back) -- misses
# nothing: the next run or two still covers it. The log (reminderLog, one
# create() per reminder) stops the overlap from sending anything twice.
WINDOW_MIN = 16
ALL_DAY_HOUR = 7            # all-day entries remind counting back from 7 am
MAX_LEAD_MIN = 7 * 24 * 60


def _start_of(ev, day):
    """When an occurrence on `day` starts, Central time."""
    hh, mm = ALL_DAY_HOUR, 0
    if not ev.get("allDay") and ev.get("time"):
        try:
            hh, mm = [int(x) for x in str(ev["time"]).split(":")[:2]]
        except ValueError:
            pass
    return datetime.datetime(day.year, day.month, day.day, hh, mm, tzinfo=dg.TZ)


def _can_see(user, cal):
    """Whether this person may read this calendar -- the same test as the
    security rules."""
    if user.get("role") == "owner":
        return True
    if user["uid"] in (cal.get("visibleTo") or []):
        return True
    if user.get("role") == "admin" and cal.get("ownerOnly") is False:
        level = (user.get("access") or {}).get("calendars", "none")
        return level in ("see", "change")
    return False


def _looks_only(user, cal):
    """Shared with this person to look at only (calendar.js looksOnly):
    they tick nothing off on it, so nothing on it is a task left undone for
    them. A calendar they may change is never look-only for them."""
    if cal.get("lookOnly") is not True or user.get("role") == "owner":
        return False
    if user["uid"] in (cal.get("editors") or []):
        return False
    if user.get("role") == "admin" and cal.get("ownerOnly") is False and cal.get("seeOnly") is not True:
        return (user.get("access") or {}).get("calendars", "none") != "change"
    return True


def _words(ev, cal, start):
    when = "All day" if (ev.get("allDay") or not ev.get("time")) else dg._fmt_time(ev.get("time"))
    today = dg._now().date()
    day = ("today" if start.date() == today else
           "tomorrow" if start.date() == today + datetime.timedelta(days=1) else
           start.strftime("%a %b ") + str(start.day))
    bits = [when + " " + day]
    if ev.get("address"):
        bits.append(ev["address"])
    if cal.get("name"):
        bits.append(cal["name"])
    return " · ".join(bits)


def _near(since, now):
    """The days a reminder this run can be for: one starting between the day
    before `since` and a week and a day from now (a reminder is set at most
    MAX_LEAD_MIN ahead; the automatic ones an hour)."""
    return (since.date() - datetime.timedelta(days=1),
            now.date() + datetime.timedelta(days=MAX_LEAD_MIN // (24 * 60) + 1))


def _read_calendars(db, first, last):
    """[(id, calendar, reference, {entry id: entry} or None)] -- None when a
    calendar's entries could not be read (that calendar is left out of the
    run; the rest still remind)."""
    out = []
    for c in db.collection("calendars").stream():
        try:
            evs = dg.events_near(c.reference, first, last)
        except Exception as err:          # noqa: BLE001
            print("reminders: entries not read for", c.id, err)
            evs = None
        out.append((c.id, c.to_dict() or {}, c.reference, evs))
    return out


def _read_boards(db, first, last):
    """[(id, board, reference, [(card id, card)] or None)]: each board's cards
    due between first and last."""
    out = []
    for b in db.collection("boards").stream():
        try:
            cards = [(s.id, s.to_dict() or {}) for s in b.reference.collection("cards")
                     .where("due", ">=", first.isoformat()).where("due", "<=", last.isoformat()).stream()]
        except Exception as err:          # noqa: BLE001
            print("reminders: cards not read for", b.id, err)
            cards = None
        out.append((b.id, b.to_dict() or {}, b.reference, cards))
    return out


def run(client_fn=None):
    """`client_fn`: makes the Claude client, for the one step here that may
    read (a receipt photo Claude couldn't read the first time)."""
    db = dg._db()
    now = dg._now()
    since = now - datetime.timedelta(minutes=WINDOW_MIN)
    people = dg._people()
    # Shifts nobody clocked out of, stopped by the clock (autoclock.py) --
    # first, so nothing below can hold it up, and nothing it does can stop
    # the reminders going.
    clocked = {}
    try:
        import autoclock
        clocked = autoclock.run(db, people, now)
    except Exception as err:              # noqa: BLE001
        print("reminders: automatic clock-out failed:", err)
    try:
        prefs = dg.prefs_all(people)
    except Exception as err:              # noqa: BLE001 -- the set reminders still go
        print("reminders: settings not read:", err)
        prefs = {}
    first, last = _near(since, now)
    # Each part on its own: one that fails is logged and the rest still go
    # (one bad entry used to stop the whole run -- the 7 am list with it).
    # A part that needs the calendars or the boards waits for the next run
    # when they could not be read, rather than go out without them: the
    # 7 am list is sent once, so it must not go short.
    try:
        cals = _read_calendars(db, first, last)
    except Exception as err:              # noqa: BLE001
        print("reminders: calendars not read:", err)
        cals = None
    try:
        boards = _read_boards(db, first, last)
    except Exception as err:              # noqa: BLE001
        print("reminders: boards not read:", err)
        boards = None
    steps = [
        ("set reminders", (cals,), lambda: _set_reminders(db, people, cals, since, now)),
        ("urgent cards", (boards,), lambda: _urgent_cards(db, people, now, boards)),
        ("card reminders", (boards,), lambda: _card_reminders(db, people, since, now, boards)),
        ("usual reminders", (cals, boards), lambda: _usual(db, people, since, now, cals, boards, prefs)),
        ("put on their day", (cals,), lambda: _put_on(db, people, since, now, cals, prefs)),
        ("crew activity", (cals, boards), lambda: _activity(db, people, now, cals, boards, prefs)),
        ("crew notes", (), lambda: crew_notes(db, people, now)),
        # Neighbors asking for work, found by the post finder on his PC
        # (neighborasks.js): one buzz per run's finds, to the owner.
        ("neighbor asks", (), lambda: neighbor_asks(db, people, now)),
        ("crew shifts", (), lambda: crew_shifts(db, people, now)),
        # Receipt photos on to QuickBooks: a failed send tried again by itself
        # (10 min, 1 h, 4 h), one never sent that should be, a photo Claude
        # couldn't read read again; one still failing is a buzz once and waits
        # under Receipts -> Not in QuickBooks yet (receiptphotos.py).
        ("receipt photos to quickbooks", (), lambda: _receipt_photos(db, people, now, client_fn)),
        # The books checked on Jan 15, Mar 1, Apr 10, Jul 10 and Oct 10
        # (booksaudit.py): a list for the owner and his accountant.
        ("books check", (), lambda: _books_check(db, people, now, client_fn)),
        # A job whose every piece of work is ticked off: a to-do on the
        # owner's My to-dos to go and look at it (workdone.js).
        ("work done", (), lambda: work_done(db, people, now)),
        # End-of-day reports in (the owner told), and the day's reminder to
        # whoever has not sent theirs (endofday.py).
        ("end of day", (), lambda: _end_of_day(db, people, now)),
        # Plowable snow or freezing rain coming, Nov-Apr: checked every three
        # hours, one push per snowfall (stormwatch.py).
        ("storm watch", (), lambda: _storm_watch(db, people, prefs, now)),
        # Tax and filing dates 14 / 3 / 0 days away, once a day after 7 am
        # (deadlines.py).
        ("tax and filing dates", (), lambda: _deadlines(db, people, now)),
        # The pay sheet ready on a pay day, 5:30 pm, to the owner (paysheet.py).
        ("pay sheet", (), lambda: _pay_sheet(db, people, now)),
        # Unpaid invoices: the lien clock and the 45 / 90 / 120-day steps,
        # once a day after 7 am (lienclock.py).
        ("lien clock", (), lambda: _lien_clock(db, people, now)),
        # Diggers Hotline tickets read from email (every 30 minutes) and
        # their clocks (once a day after 7 am) (diggers.py).
        ("diggers tickets", (), lambda: _diggers(db, people, now)),
        # "Last time on a job like this": each crew page's lessons from the
        # jobs that fit it, once an hour (lessons.py).
        ("job lessons", (), lambda: _job_lessons(db, now)),
        # Change orders: who needs to hear what, and each one signed (or added
        # without a signature) put on the job's QuickBooks invoice
        # (changeorders.py).
        ("change orders", (), lambda: _change_orders(db, people, now)),
        # Addresses no map knows: a snow account looked up again once a day,
        # and what still isn't found a card on his My to-dos to place the
        # pin, or have Claude do it (pins.py).
        ("map pins", (), lambda: _map_pins(db, people, now)),
        # The posting schedule: a Facebook / Google / Nextdoor post whose
        # time has come goes up (social.py; planned after the summaries).
        # Last: a slow Facebook photo upload holds nothing else up.
        ("social posts", (), lambda: _social_posts(db, people, now)),
        # The business Instagram likes each new post of its own: one he put up
        # himself in the app too (social.like_new, every 15 minutes; a post
        # Job Hub puts up is liked the moment it goes up).
        ("instagram likes", (), lambda: _instagram_likes(db, now)),
        # The website read page by page and asked about on Google, once a day
        # after 7 am (searchwatch.py). Last again: it takes a minute or two.
        ("site check", (), lambda: _site_check(db, people, now)),
        # The website's weekly report on searches, visitors and what to
        # change next, Mondays after 7 am (seoweekly.py).
        ("website report", (), lambda: _seo_weekly(db, people, now)),
        # The website's trends (days of the week, hours, phone or computer,
        # month by month), once a month from the 3rd (seotrends.py).
        ("website trends", (), lambda: _seo_trends(db, now)),
        # His Google ad (the old Local Services ad), read once an hour 6 am to
        # 10 pm: cost, leads matched to Job Hub, new callers made leads
        # (googleads.py; Media -> Website -> Google Ads).
        ("google ads", (), lambda: _google_ads(db, now)),
    ]
    sent = []
    for what, needs, step in steps:
        if any(x is None for x in needs):
            continue
        try:
            sent.extend(step() or [])
        except Exception as err:          # noqa: BLE001
            print("reminders: %s failed:" % what, err)
    sent.extend(clocked.get("told") or [])
    if clocked.get("stopped"):
        sent.append({"clockStopped": clocked["stopped"]})
    return sent


def _receipt_photos(db, people, now, client_fn=None):
    import receiptphotos
    got = receiptphotos.sweep(db, people, now, client_fn=client_fn)
    if got.get("sent") or got.get("failed") or got.get("read"):
        print("reminders: receipt photos: %d sent, %d failed, %d read again" % (got["sent"], got["failed"], got["read"]))
    return got.get("told") or []


def _books_check(db, people, now, client_fn=None):
    import booksaudit
    return booksaudit.run(db, people, now, client_fn=client_fn)


def _map_pins(db, people, now):
    import pins
    return pins.run(db, people, now)


def _storm_watch(db, people, prefs, now):
    import stormwatch
    return stormwatch.run(db, people, prefs, now)


def _site_check(db, people, now):
    import searchwatch
    return searchwatch.run(db, people, now)


def _seo_weekly(db, people, now):
    import seoweekly
    return seoweekly.run(db, people, now)


def _seo_trends(db, now):
    import seotrends
    return seotrends.run(db, now)


def _google_ads(db, now):
    import googleads
    return googleads.run(db, now)


def _pay_sheet(db, people, now):
    import paysheet
    return paysheet.run(db, people, now)


def _deadlines(db, people, now):
    import deadlines
    return deadlines.run(db, people, now)


def _lien_clock(db, people, now):
    import lienclock
    return lienclock.run(db, people, now)


def _social_posts(db, people, now):
    import social
    return social.publish_due(db, people, now)


def _instagram_likes(db, now):
    import social
    social.like_new(db, now)
    return []


def _diggers(db, people, now):
    import diggers
    return (diggers.scan(db, people, now) or []) + (diggers.daily(db, people, now) or [])


def _job_lessons(db, now):
    import lessons
    return lessons.crew_pages(db, now)


def _change_orders(db, people, now):
    import changeorders
    return changeorders.run(db, people, now)


def _set_reminders(db, people, cals, since, now):
    """Calendar entries with a reminder set on them (hasReminder)."""
    sent = []
    for cal_id, cal, _, evs in cals:
        for eid, ev in (evs or {}).items():
            # One entry with something odd in it (a time that won't read, a
            # date list that isn't one) is left out -- not every reminder in
            # the calendars after it, every run.
            try:
                _set_reminder(db, people, cal_id, cal, eid, ev, since, now, sent)
            except Exception as err:      # noqa: BLE001
                print("reminders: entry", cal_id, eid, "not looked at:", err)
    return sent


def _set_reminder(db, people, cal_id, cal, eid, ev, since, now, sent):
    if ev.get("hasReminder") is not True:
        return
    mins = ev.get("remindMins")
    if not isinstance(mins, (int, float)) or mins < 0 or mins > MAX_LEAD_MIN:
        return
    # Each repeat's first day only: a three-day job reminds once, not
    # on every day it spans.
    starts_only = dict(ev)
    starts_only.pop("endDate", None)
    first = (since + datetime.timedelta(minutes=mins)).date() - datetime.timedelta(days=1)
    last = (now + datetime.timedelta(minutes=mins)).date() + datetime.timedelta(days=1)
    try:
        days = dg._occurrences(starts_only, first, last)
    except (TypeError, ValueError) as err:
        print("reminders: skipped", cal_id, eid, "-", err)
        return
    # A single date changed on its own (calendar.js) reminds at its own
    # time; a cancelled one not at all.
    done = ev.get("done") or {}
    for day, one in days:
        if day.isoformat() != str(one.get("date")):
            continue
        # Ticked off already (done early): nothing, as for the usual
        # reminders (_usual) -- it still buzzed when it had its own time.
        if done.get(day.isoformat()):
            continue
        start = _start_of(one, day)
        due = start - datetime.timedelta(minutes=mins)
        if not (since < due <= now):
            continue
        # The time is in it: moved to later the same day, it reminds again
        # at the new time (it used to stay silent).
        key = "%s_%s_%s_%s" % (cal_id, eid, day.isoformat(), start.strftime("%H%M"))
        claim = db.collection("reminderLog").document(key)
        try:
            claim.create({"calendar": cal_id, "event": eid, "day": day.isoformat(), "at": now.isoformat()})
        except AlreadyExists:
            continue        # an earlier or overlapping run sent it
        uids = set(ev.get("remindUids") or [])
        uids.update(cr.get("uid") for cr in (one.get("crew") or []) if cr.get("uid"))
        title = one.get("title") or one.get("jobName") or "Calendar"
        note = {"push": {"title": "🔔 " + title, "body": _words(one, cal, start)}}
        tried, failed = 0, 0
        for uid in uids:
            u = people.get(uid)
            if not u or not _can_see(u, cal):
                continue
            tried += 1
            try:
                n = dg.send_push(uid, note, tag="yd-remind-" + key, ttl=2 * 3600)
                sent.append({"uid": uid, "event": key, "phones": n})
            except Exception as err:      # noqa: BLE001
                failed += isinstance(err, dg.PushFailed)
                print("reminders: push failed for", uid, key, err)
        # Nobody's phone reached (the push service down): given back, so the
        # next run (the window is WINDOW_MIN wide) tries again.
        if tried and failed == tried:
            _give_back(claim)


def _give_back(claim):
    try:
        claim.delete()
    except Exception as err:          # noqa: BLE001 -- then it is simply not tried again
        print("reminders: claim not given back:", err)


def crew_notes(db, people=None, now=None):
    """Notes from the crew (crewnotes.js) the owner has not been told about:
    a buzz each, once -- reminderLog note_<id> settles a race between the
    phone's own "tell him now" (/notes/ping) and this five-minute run."""
    people = people if people is not None else dg._people()
    now = now or dg._now()
    owners = [uid for uid, u in people.items() if u.get("role") == "owner"]
    out = []
    try:
        waiting = list(db.collection("crewNotes").where("notifiedAt", "==", None).stream())
    except Exception as err:          # noqa: BLE001
        print("reminders: crew notes not read:", err)
        return out
    for s in waiting:
        n = s.to_dict() or {}
        try:
            db.collection("reminderLog").document("note_" + s.id).create({"at": now.isoformat()})
        except AlreadyExists:
            continue
        who = (dg._name(people.get(n.get("uid"))) if people.get(n.get("uid")) else str(n.get("by") or "Someone")).split()[0]
        # A job issue (jobissues.js) is a note of its own kind: its own mark.
        head = "%s %s%s" % ("⚠️" if n.get("kind") == "issue" else "📝", who,
                            (" · " + str(n.get("jobName"))[:50]) if n.get("jobName") else "")
        # One the owner wrote himself (a job issue he was told on the
        # phone) is his already: stamped, never buzzed back at him.
        for uid in [u for u in owners if u != n.get("uid")]:
            try:
                out.append({"uid": uid, "note": s.id, "phones": dg.send_push(
                    uid, {"push": {"title": head, "body": str(n.get("text") or "")[:180]}},
                    tag="yd-note-" + s.id, ttl=24 * 3600, opens="notes")})
            except Exception as err:      # noqa: BLE001
                print("reminders: note push failed:", uid, err)
        try:
            s.reference.update({"notifiedAt": now.isoformat()})
        except Exception as err:          # noqa: BLE001
            print("reminders: note not stamped:", s.id, err)
    return out


# Neighbors asking for work (neighborasks.js -- the post finder, Jonah 10 Nov
# 2026). The routine on his PC writes each find as neighborAsks/{id} with
# notifiedAt null; this tells the owner, once, between ASK_FROM and ASK_UNTIL
# (a find written in the night waits for the morning), and forgets finds
# after ASKS_KEEP_DAYS: their words are a neighbor's, kept no longer than
# they are any use. Names below = neighborasks.js SITES / SERVICES.
ASK_FROM, ASK_UNTIL = 7, 21
ASKS_KEEP_DAYS = 60
# A buzz the push service turned away is tried again on the next runs, for
# this long after the find; then it is left to the tab and Home.
ASK_RETRY_HOURS = 6
# The finder runs twice a day: no run for this long, or a run that says it
# was stopped, is one buzz of its own (neighborasks.js shows it too).
ASK_QUIET_HOURS = 36
ASK_SITES = {"nextdoor": "Nextdoor", "facebook": "Facebook"}
ASK_SERVICES = {
    "snow": "Snow removal", "walls": "Retaining wall", "patio": "Patio or walkway", "landscaping": "Landscaping",
    "drainage": "Drainage", "cleanup": "Yard cleanup", "mulch": "Mulch or rock", "edging": "Edging",
    "lawn": "Lawn care", "turf": "Artificial turf", "gutters": "Gutters", "other": "Yard work",
}


def neighbor_asks(db, people=None, now=None):
    """Finds the owner hasn't been told about: one buzz for the run's finds
    (one find says who and what, several say how many), opening the list on
    the Media tab. reminderLog ask_<id> makes sure a find is told once even
    if its stamp fails; when the push service turned the buzz away the claim
    is given back and the next run tries again (for ASK_RETRY_HOURS). One he
    already answered or skipped is just stamped. A finder that stopped or
    couldn't read a site is a buzz too, once (_finder_quiet). Once a day,
    finds older than ASKS_KEEP_DAYS are deleted."""
    people = people if people is not None else dg._people()
    now = now or dg._now()
    out = []
    owners = [uid for uid, u in people.items() if u.get("role") == "owner"]
    hour = now.astimezone(dg.TZ).hour
    if ASK_FROM <= hour < ASK_UNTIL:
        try:
            waiting = list(db.collection("neighborAsks").where("notifiedAt", "==", None).stream())
        except Exception as err:          # noqa: BLE001
            print("reminders: neighbor asks not read:", err)
            waiting = []
        tell, claimed = [], []
        for s in waiting:
            a = s.to_dict() or {}
            try:
                db.collection("reminderLog").document("ask_" + s.id).create({"at": now.isoformat()})
                if a.get("status") == "new":
                    tell.append(a)
                    claimed.append(s)
                    continue               # stamped once the buzz has gone
            except AlreadyExists:
                pass                       # told before; only the stamp is missing
            _stamp_ask(s, now)
        if tell:
            if len(tell) == 1:
                a = tell[0]
                title = "🙋 %s on %s: %s" % (str(a.get("who") or "A neighbor")[:40],
                                            ASK_SITES.get(a.get("site"), "Nextdoor"),
                                            ASK_SERVICES.get(a.get("service"), "Yard work"))
                body = ((str(a.get("where"))[:50] + ": ") if a.get("where") else "") + str(a.get("text") or "")
            else:
                title = "🙋 %d neighbors asking for work" % len(tell)
                body = "; ".join("%s%s" % (ASK_SERVICES.get(a.get("service"), "Yard work"),
                                           (" · " + str(a.get("where"))[:40]) if a.get("where") else "")
                                 for a in tell)
            body = body[:150] + " — your reply is written, tap to see it"
            turned_away = 0
            for uid in owners:
                try:
                    out.append({"uid": uid, "asks": len(tell), "phones": dg.send_push(
                        uid, {"push": {"title": title, "body": body}},
                        tag="yd-asks", ttl=24 * 3600, opens="asks")})
                except Exception as err:  # noqa: BLE001
                    turned_away += 1
                    print("reminders: neighbor ask push failed:", uid, err)
            # Nobody's phone reached (the push service down): the finds go
            # back to waiting, and the next run tries again -- until they
            # are ASK_RETRY_HOURS old, then they are left to the tab.
            again = bool(owners) and turned_away == len(owners)
            for s in claimed:
                if again and _hours_since((s.to_dict() or {}).get("foundAt"), now) < ASK_RETRY_HOURS:
                    try:
                        db.collection("reminderLog").document("ask_" + s.id).delete()
                    except Exception as err:  # noqa: BLE001
                        print("reminders: neighbor ask claim not given back:", s.id, err)
                        _stamp_ask(s, now)
                else:
                    _stamp_ask(s, now)
        out.extend(_finder_quiet(db, owners, now))
    # Forget old finds, once a day (the claim is the day's).
    try:
        db.collection("reminderLog").document("asksTidy_" + now.astimezone(dg.TZ).strftime("%Y-%m-%d")).create(
            {"at": now.isoformat()})
    except AlreadyExists:
        return out
    except Exception as err:              # noqa: BLE001
        print("reminders: neighbor asks tidy not claimed:", err)
        return out
    cutoff = (now - datetime.timedelta(days=ASKS_KEEP_DAYS)).astimezone(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    try:
        old = list(db.collection("neighborAsks").where("foundAt", "<", cutoff).limit(100).stream())
        for s in old:
            s.reference.delete()
        if old:
            out.append({"asksForgotten": len(old)})
    except Exception as err:              # noqa: BLE001
        print("reminders: old neighbor asks not deleted:", err)
    return out


def _stamp_ask(s, now):
    try:
        s.reference.update({"notifiedAt": now.isoformat()})
    except Exception as err:              # noqa: BLE001
        print("reminders: neighbor ask not stamped:", s.id, err)


def _hours_since(iso, now):
    """Hours from an ISO time (the browser's '...Z') to now; a big number when
    it can't be read, so an unreadable find is never retried for ever."""
    try:
        t = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=datetime.timezone.utc)
        return (now - t).total_seconds() / 3600
    except (TypeError, ValueError):
        return 1e9


def _finder_quiet(db, owners, now):
    """The finder's own word on its last run (settings/postFinder, written by
    YDAsks.ran): a run that was stopped (signed out, a check) or no run for
    ASK_QUIET_HOURS is one buzz, once per run -- the claim names the run's
    time. Never run yet: nothing (it hasn't been set up)."""
    out = []
    try:
        snap = db.collection("settings").document("postFinder").get()
        run = snap.to_dict() if snap.exists else None
    except Exception as err:              # noqa: BLE001
        print("reminders: post finder's run not read:", err)
        return out
    if not run or not run.get("at"):
        return out
    import hashlib
    at = str(run["at"])
    problem = str(run.get("problem") or "").strip()
    if problem:
        key, body = "askstop_", "It couldn't finish: " + problem
    elif _hours_since(at, now) > ASK_QUIET_HOURS:
        key, body = "askquiet_", ("It hasn't looked for neighbors asking since %s. It needs your computer on, "
                                  "the Claude app open and Chrome signed in to Nextdoor and Facebook." % _when_words(at))
    else:
        return out
    try:
        db.collection("reminderLog").document(key + hashlib.sha1(at.encode()).hexdigest()[:16]).create({"at": now.isoformat()})
    except AlreadyExists:
        return out
    for uid in owners:
        try:
            out.append({"uid": uid, "finder": key.rstrip("_"), "phones": dg.send_push(
                uid, {"push": {"title": "⚠️ The post finder needs you", "body": body[:180]}},
                tag="yd-asks-finder", ttl=24 * 3600, opens="asks")})
        except Exception as err:          # noqa: BLE001
            print("reminders: post finder push failed:", uid, err)
    return out


def _when_words(iso):
    try:
        t = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone(dg.TZ)
        return "%s %d %s, %d:%02d %s" % (t.strftime("%a"), t.day, t.strftime("%b"), t.hour % 12 or 12, t.minute,
                                         "am" if t.hour < 12 else "pm")
    except (TypeError, ValueError):
        return "a while"


# How far back the work-done run looks for ticks: the run is every five
# minutes; this covers the server being down a while.
WORK_DONE_HOURS = 6


def work_done(db, people=None, now=None):
    """A job whose every piece of work the crew have ticked off (workdone.js):
    a to-do on the owner's My to-dos to go and look at it. Jonah (22 Oct
    2026): "when a jobs last piece is ticked instead of notifying my phone
    just put something in my to do to lookat the job." The pieces are the
    job's crew page (jobCrew/{id}.work -- the very list the crew tick from),
    and a job has one only while it is booked or in progress and shown to
    the crew, so a finished job is never asked about. Each finish is looked
    at once (reminderLog workdone_<job>_<last tick's time>); its card is the
    job's own (_look_card), so a piece taken back and ticked again makes no
    second card while the first is still on his list."""
    now = now or dg._now()
    out = []
    since = _iso_z(now - datetime.timedelta(hours=WORK_DONE_HOURS))
    try:
        recent = list(db.collection("workDone").where("updatedAt", ">=", since).stream())
    except Exception as err:              # noqa: BLE001
        print("reminders: work done not read:", err)
        return out
    for s in recent:
        lines = (s.to_dict() or {}).get("lines") or {}
        try:
            page = db.collection("jobCrew").document(s.id).get()
        except Exception as err:          # noqa: BLE001
            print("reminders: crew page not read:", s.id, err)
            continue
        if not page.exists:
            continue
        c = page.to_dict() or {}
        work = [w for w in (c.get("work") or []) if isinstance(w, dict) and w.get("id")]
        ticks = [lines.get(str(w["id"])) for w in work]
        if not work or not all(isinstance(t, dict) and t.get("done") is True for t in ticks):
            continue
        last = max(ticks, key=lambda t: str(t.get("at") or ""))
        seen = db.collection("reminderLog").document(
            "workdone_%s_%s" % (s.id, re.sub(r"[^0-9A-Za-z]", "", str(last.get("at") or ""))))
        if seen.get().exists:
            continue
        # Marked seen only once it is on his list (or already was): a card
        # that could not be made is tried again at the next run. Two runs at
        # once cannot make two -- the card's id is the job's.
        try:
            cid = _look_card(db, s.id, c, work, ticks, last, now)
        except Exception as err:          # noqa: BLE001
            print("reminders: look-at card not made:", s.id, err)
            continue
        if cid is None:
            continue
        seen.set({"at": now.isoformat()})
        if cid:
            out.append({"workDone": s.id, "card": cid})
    return out


def _first(name):
    return str(name or "").strip().split(" ")[0] if str(name or "").strip() else ""


def _look_card(db, job_id, page, work, ticks, last, now):
    """The job's "look at it" card on My to-dos (boards/todo): due today, in
    the column he named Today (else the first), linked to the job. One per
    job -- its id is the job's (lk<jobId>): while one is still on his list
    (not done) nothing more is made; once it is done or deleted, the next
    finish puts it back. Returns the card id when made, "" when his card for
    it is still open, None when there is no My to-dos board to put it on."""
    import tidy
    bref = db.collection("boards").document("todo")
    snap = bref.get()
    board = (snap.to_dict() or {}) if snap.exists else {}
    cols = [col for col in (board.get("columns") or []) if isinstance(col, dict) and col.get("id")]
    if not cols:
        return None
    today = next((col["id"] for col in cols if str(col.get("name") or "").strip().lower() == "today"), cols[0]["id"])
    # Done is the column the board's settings name (boards.js doneColOf), not
    # the last one: an open card sitting in a last column that is not Done
    # was taken for done and written over with a fresh one.
    done_col = tidy._done_col(board)
    cid = "lk" + re.sub(r"[^A-Za-z0-9_-]", "", job_id)
    ref = bref.collection("cards").document(cid)
    have = ref.get()
    if have.exists:
        cur = have.to_dict() or {}
        if not cur.get("doneAt") and not (done_col and cur.get("column") == done_col):
            return ""
    name = str(page.get("name") or "").strip() or "Untitled job"
    num = str(page.get("est") or "").strip()
    stamp = _iso_z(now)
    pieces = ["• %s — %s" % (str(w.get("title") or "Work").strip()[:120], _first(t.get("by")) or "ticked")
              for w, t in zip(work, ticks)]
    who = _first(last.get("by"))
    ref.set({
        "title": ("👀 Look at %s%s — every piece is ticked" % (name, (" #" + num) if num else ""))[:200],
        "notes": ("Every piece of work on the job is ticked off%s. Go and have a look; when it is right, mark it "
                  "finished on the Jobs board (it asks for the before and after photos).\n\n"
                  % ((" — the last one by " + who) if who else "") + "\n".join(pieces))[:5000],
        "checklist": [], "column": today, "order": int(now.timestamp() * 1000),
        "due": now.date().isoformat(), "dueTime": None,
        "remindMins": None, "hasReminder": False, "remindUids": [], "noReminder": False,
        "type": None, "urgency": "normal", "labels": [], "color": None, "assignees": [],
        "jobId": job_id, "jobName": name, "jobNum": num or None,
        # His to do, not one for Claude's card runs (cards.py).
        "noClaude": True, "lookAt": job_id,
        # Its button goes where it says to mark it finished (goto.js); the job
        # itself is a second button, from jobId.
        "goTo": "board:jobs",
        "doneAt": None, "createdAt": stamp, "createdBy": "Job Hub", "updatedAt": stamp, "updatedBy": "Job Hub",
    })
    return cid


def _end_of_day(db, people, now):
    import endofday
    return endofday.run(db, people, now)


def crew_shifts(db, people=None, now=None):
    """Shifts the crew typed in -- forgotten clock-ins, any day, any hours
    (timeclock.js submitAddShift: Jonah, 15 Oct 2026, "for me to approve") --
    the owner has not been told about: a buzz each, once, that opens the
    Clock tab where Waiting for You has it. reminderLog shift_<id> makes it
    once whatever else runs at the same moment."""
    people = people if people is not None else dg._people()
    now = now or dg._now()
    owners = [uid for uid, u in people.items() if u.get("role") == "owner"]
    out = []
    try:
        waiting = list(db.collection("timeEntries").where("notifiedAt", "==", None).stream())
    except Exception as err:          # noqa: BLE001
        print("reminders: typed-in shifts not read:", err)
        return out
    for s in waiting:
        e = s.to_dict() or {}
        if e.get("source") != "manual" or e.get("status") != "pending":
            try:
                s.reference.update({"notifiedAt": now.isoformat()})
            except Exception as err:      # noqa: BLE001
                print("reminders: shift not stamped:", s.id, err)
            continue
        try:
            db.collection("reminderLog").document("shift_" + s.id).create({"at": now.isoformat()})
        except AlreadyExists:
            continue
        who = (dg._name(people.get(e.get("uid"))) if people.get(e.get("uid")) else str(e.get("workerName") or "Someone")).split()[0]
        body = dg.shift_place(e)
        try:
            a = datetime.datetime.fromtimestamp(float(e["startedMs"]) / 1000, dg.TZ)
            b = datetime.datetime.fromtimestamp(float(e["endedMs"]) / 1000, dg.TZ)
            # From the stored times, not the two clock times: across the
            # night the clocks go back, a 10 pm-6 am shift is 9 hours.
            mins = int(round((float(e["endedMs"]) - float(e["startedMs"])) / 60000))
            body = "%s %d, %s–%s (%d h %02d m) · %s" % (a.strftime("%a %b"), a.day,
                                                        dg._fmt_time(a.strftime("%H:%M")), dg._fmt_time(b.strftime("%H:%M")),
                                                        mins // 60, mins % 60, body)
        except (KeyError, TypeError, ValueError, OverflowError):
            pass
        if e.get("note"):
            body += " — " + str(e["note"])[:80]
        for uid in owners:
            try:
                out.append({"uid": uid, "shift": s.id, "phones": dg.send_push(
                    uid, {"push": {"title": "🕓 %s sent in a shift to approve" % who, "body": body[:180]}},
                    tag="yd-shift-" + s.id, ttl=48 * 3600, opens="clock")})
            except Exception as err:      # noqa: BLE001
                print("reminders: shift push failed:", uid, err)
        try:
            s.reference.update({"notifiedAt": now.isoformat()})
        except Exception as err:          # noqa: BLE001
            print("reminders: shift not stamped:", s.id, err)
    return out


def _sees_board(user, board, card=None):
    """Whether this person may read this board -- or, given a card, that card
    -- the security rules' test. A card tagged 👷 Crew is read by any crew
    member or admin from a board that is not private (firestore.rules
    cards: 'crew' in labels && openBoard()), whoever the board is shared with."""
    if user.get("role") == "owner" or user["uid"] in (board.get("visibleTo") or []):
        return True
    open_board = board.get("ownerOnly") is not True
    if card is not None and open_board and user.get("role") in ("crew", "admin") \
            and "crew" in (card.get("labels") or []):
        return True
    # A private board (ownerOnly) is the owner's, whatever an admin's access.
    return user.get("role") == "admin" and open_board \
        and (user.get("access") or {}).get("boards", "none") in ("see", "change")


def _card_reminders(db, people, since, now, boards):
    """A card with a due date and a reminder (boards.js: Jonah, 9 Oct 2026)
    buzzes the phone of whoever set it and the people on the card, the way a
    calendar entry does -- once per due date and time (a card moved to
    another day reminds again), never once it is done."""
    out = []
    try:
        for board_id, board, _, cards in boards:
            for card_id, k in cards or []:
                if k.get("hasReminder") is not True:
                    continue
                mins = k.get("remindMins")
                if k.get("doneAt") or not k.get("due") or not isinstance(mins, (int, float)) \
                        or mins < 0 or mins > MAX_LEAD_MIN:
                    continue
                try:
                    day = datetime.date.fromisoformat(str(k["due"]))
                except ValueError:
                    continue
                ev = {"time": k.get("dueTime"), "allDay": not k.get("dueTime")}
                start = _start_of(ev, day)
                due = start - datetime.timedelta(minutes=mins)
                if not (since < due <= now):
                    continue
                key = "card_%s_%s_%s_%s" % (board_id, card_id, day.isoformat(),
                                            str(k.get("dueTime") or "allday").replace(":", ""))
                claim = db.collection("reminderLog").document(key)
                try:
                    claim.create({"board": board_id, "card": card_id, "at": now.isoformat()})
                except AlreadyExists:
                    continue
                uids = set(k.get("remindUids") or [])
                uids.update(a.get("uid") for a in (k.get("assignees") or []) if a.get("uid"))
                when = dg._fmt_time(k["dueTime"]) if k.get("dueTime") else "Due"
                today = dg._now().date()
                on = ("today" if day == today else "tomorrow" if day == today + datetime.timedelta(days=1)
                      else start.strftime("%a %b ") + str(day.day))
                note = {"push": {"title": "🔔 " + str(k.get("title") or "A card")[:80],
                                 "body": " · ".join(x for x in (when + " " + on, board.get("name") or "") if x)}}
                tried, failed = 0, 0
                for uid in uids:
                    u = people.get(uid)
                    if not u or not _sees_board(u, board, k):
                        continue
                    tried += 1
                    try:
                        out.append({"uid": uid, "card": key, "phones": dg.send_push(uid, note, tag="yd-" + key, ttl=2 * 3600)})
                    except Exception as err:      # noqa: BLE001
                        failed += isinstance(err, dg.PushFailed)
                        print("reminders: card push failed:", uid, key, err)
                # No phone reached (the push service down): given back, so the
                # next run tries again, as a calendar entry's own reminder does.
                if tried and failed == tried:
                    _give_back(claim)
    except Exception as err:          # noqa: BLE001
        print("reminders: card reminders not read:", err)
    return out


# ----------------------------------------------------------- the usual ones
#
# Jonah (12 Oct 2026): "i want all of my things on the calendar to auto send
# notifications to my phone", and "every card thats mine", without setting a
# reminder on each -- and to say what each thing is, "because some stuff on
# the calendar just needs to be done that day but not at a specific time".
# remind.js has the same rules for the screens:
#   - at a set time: 30 minutes before; a bid appointment an hour AND half
#     an hour before ("bids should ping 1 hour and 30 min before");
#   - for any time that day (all day, or a card with no time): ONE list at
#     7 am of everything that day, not a buzz apiece -- the calendar's "any
#     time today" checklist, on the phone;
#   - to whoever it is theirs (_is_mine; "my cards are cards i dont select
#     anyone else on or ones i select myself on"): the people on it; with
#     nobody on it, a crew task ("things not for jonah to handle") goes to
#     every crew member (ticked on Your Crew) and anything else to whoever
#     made it -- the owner when that is nobody we know;
#   - "No reminder" on a thing: nobody. Its own set reminder takes the place
#     of the usual one for whoever that one goes to. Ticked off: nothing.
# To each person with autoRemind on (digestPrefs: on unless they switched it
# off -- "make it so crew members can get notifications"), for every calendar
# entry and card of theirs they can see, and the owner for every machine due.
# Each once, logged in reminderLog as auto_<uid>_...

TIMED_LEADS = (30,)
TYPE_LEADS = {"bid": (60, 30)}
# The built-in tags, in remind.js TYPES order (the 7 am list is sorted by it):
# id -> icon.
TYPES = {"bid": "📝", "appt": "🕑", "phone": "📲", "pickup": "🧱", "rental": "🔑", "parts": "⚙️", "check": "💵",
         "equipment": "🚜", "delivery": "🚚", "email": "📧", "todo": "✅", "repair": "🔧", "shop": "🏚️",
         "errand": "🧾", "crew": "👷", "jobday": "🔨", "doctor": "💊", "personal": "🙋"}
# The built-ins that are the crew's wherever they are (remind.js `crew`). Every
# kind of pickup too (Jonah, 10 Nov 2026: "all material pickups should be
# marked as crew tasks visible by the whole crew and [the crew lead]", then "Yes,
# all pickups"): with nobody on it, every crew member's, on any calendar or board.
CREW_TYPES = {"crew", "repair", "shop", "errand", "pickup", "rental", "parts", "check", "equipment"}
# Every kind of pickup (Jonah, 22 Oct 2026: "material, rental, parts, check,
# and equipment (as in our equipment)"): one with no date is ready now
# (remind.js PICKUPS).
PICKUPS = ("pickup", "rental", "parts", "check", "equipment")
# Each board's kinds (Jonah, 26 Oct 2026: no "material pickup" or "bid" on
# the purchase board): what a card on it can be -- the board's own `kinds`
# once the owner changed it in Board settings, else what it starts with
# here; none on a board whose cards are not things to go and do. A private
# board offers nothing of the crew's. remind.js BOARD_KINDS: the same.
WORK_KINDS = ("bid", "appt", "phone", "pickup", "rental", "parts", "check", "equipment", "delivery", "email", "todo", "crew")
OWN_KINDS = ("bid", "appt", "phone", "pickup", "rental", "parts", "check", "equipment", "delivery", "email", "todo",
             "doctor", "personal")
BOARD_KINDS = {
    "todo": WORK_KINDS,
    "inbox": OWN_KINDS,
    "crew": ("pickup", "rental", "parts", "check", "equipment", "delivery", "repair", "shop", "errand", "crew"),
    "pickups": PICKUPS,
    "maintenance": ("repair", "parts", "equipment"),
    "tobuy": (), "wishes": (), "claude-home": (), "winter": (),
}


def _board_kinds(board_id, board):
    """The kinds a card on this board can be (remind.js boardKinds)."""
    board = board or {}
    private = board.get("ownerOnly") is True
    own = board.get("kinds")
    ids = own if isinstance(own, list) else BOARD_KINDS.get(board_id, OWN_KINDS if private else WORK_KINDS)
    return [k for k in ids if k in TYPES and k != "jobday" and not (private and k in CREW_TYPES)]
# Where each built-in is usually done -- in the office or out; the rest
# could be either (remind.js TYPES `place`, Jonah 22 Oct 2026: "stuff that
# i do at home vs stuff i do out of the home"). An entry or card picked one
# of its own keeps `place` ('office' | 'out' | 'either'): _place_of.
PLACE = {"phone": "office", "email": "office", "bid": "out", "errand": "out", "doctor": "out"}
PLACE.update({k: "out" for k in PICKUPS})
PLACES = ("office", "out")

# Each calendar's own tags (remind.js CAL_TAGS, Jonah 16 Oct 2026: "within the
# calendars I want tags"): the list each kind starts with -- the owner's own
# list, once he edits it, is on the calendar as `tags` [{id, name, icon,
# color, appointment}].
CAL_TAGS = {
    "work": ("bid", "appt", "phone") + PICKUPS + ("delivery", "email", "todo"),
    "crew": PICKUPS + ("delivery", "repair", "shop", "errand", "crew"),
    "jobs": ("jobday",),
    "personal": ("doctor", "phone", "personal"),
}
CAL_TAGS["custom"] = CAL_TAGS["work"]
# Built-ins put on a starting list after 16 Oct 2026 (remind.js
# ADDED_LATER): a list the owner saved before one existed never offered it,
# so it joins his list -- until he saves it again having seen it (the
# calendar's `tagsSeen`: the built-ins his editor offered).
ADDED_LATER = ("phone", "rental", "parts", "check", "equipment")
FALLBACK = {"work": "todo", "custom": "todo", "crew": "crew", "jobs": "jobday", "personal": "personal"}
# The guess by where it is, when the title says nothing (remind.js BY_CALENDAR).
BY_CALENDAR = {"visits": "bid", "work": "todo", "custom": "todo"}
# Jonah (22 Oct 2026): "add a phone call tag for calendar items". A title
# starting "Call ..." / "Phone ..." is a call whatever else it says; one
# that only mentions a call further on is one when it says nothing else
# (remind.js PHONE_FIRST / PHONE_ANY -- keep them the same).
PHONE_FIRST = re.compile(r"^\s*(?:call(?:s|ing|ed)?|call\s?-?\s?backs?|phone(?:d|\s?-?\s?calls?)?)\b"
                         r"(?!\s+(?:bills?|plans?|cases?|chargers?|payments?|repairs?|upgrades?|numbers?)\b)", re.I)
PHONE_ANY = re.compile(r"\b(?:phone|zoom|video|conference|facetime)\s?-?\s?calls?\b|\bcall\s?-?\s?backs?\b|"
                       r"\breturn(?:ed)?\b.{0,40}\bcalls?\b|\bcalls?\s*[.!?]?\s*$", re.I)
# Which pickup a title tells (remind.js PICKUP_WORDS / ERRAND_WORDS /
# CHECK_WORDS / PICKUP_KINDS / pickupOf -- keep them the same): a check to
# collect, else -- said to be a pickup, not a pickup truck -- a rental,
# parts or one of our machines, else materials; one at the bank or the post
# office is none of ours.
PICKUP_WORDS = re.compile(r"\bpick\s?-?\s?up\b(?!\s+trucks?\b)", re.I)
ERRAND_WORDS = re.compile(r"\berrands?\b|\bbank\b|\bpost office\b|\bdrop(?:ped|ping)?\s?-?\s?off\b|\bdeposit\b", re.I)
CHECK_WORDS = re.compile(r"\bchecks?\s+from\b|\b(?:pick\s?-?\s?up|get|grab|collect)\s+(?:(?:the|a|his|her|their|my|our)\s+)?"
                         r"(?:\S+['’]s\s+)?(?:checks?|cheques?|payments?)\b(?!-)|\bcheques?\b", re.I)
PICKUP_KINDS = (("rental", re.compile(r"\brent(?:al|als|ed|ing)?\b", re.I)),
                ("parts", re.compile(r"\bparts?\b|\bfilters?\b|\bblades?\b|\bbelts?\b|\bhoses?\b|\btires?\b|"
                                     r"\bbatter(?:y|ies)\b|\bspark\s?plugs?\b|\bbearings?\b", re.I)),
                ("equipment", re.compile(r"\bequipment\b|\bmachines?\b|\bmowers?\b|\btrailers?\b|\btrucks?\b|"
                                         r"\bskid\s?-?\s?steers?\b|\bloaders?\b|\bexcavators?\b|\bmini\s?-?\s?ex\b|"
                                         r"\btractors?\b|\bblowers?\b|\btrimmers?\b|\bsalters?\b|\bspreaders?\b|"
                                         r"\baerators?\b|\bfrom\s+(?:the\s+)?(?:repair|shop|dealer)\b", re.I)))


def _pickup_of(title):
    if CHECK_WORDS.search(title):
        return "check"
    if not PICKUP_WORDS.search(title):
        return ""
    hit = next((kind for kind, w in PICKUP_KINDS if w.search(title)), "")
    return hit or ("" if ERRAND_WORDS.search(title) else "pickup")


# (tag, the words that say it -- or a function telling which tag), asked in
# this order (remind.js WORDS).
WORDS = (("phone", PHONE_FIRST),
         ("pickup", _pickup_of),
         ("email", re.compile(r"^\s*send\b|\be-?mail\b", re.I)),
         ("delivery", re.compile(r"\bdeliver(y|ies|ed)?\b", re.I)),
         # "Quote the Smith patio", "Site visit at ..." (remind.js BID_WORDS).
         ("bid", re.compile(r"^\s*(?:quote|estimate|bid)\b|\b(?:site visit|walk ?-?through|quote appointment)\b", re.I)),
         ("phone", PHONE_ANY))
# On the Crew schedule, asked in this order: "Pickup check from ..." is a
# check pickup, "Drop off at the bank" an errand, "Pick up pavers at the
# yard" a material pickup (remind.js CREW_WORDS).
CREW_WORDS = (("pickup", _pickup_of),
              ("errand", ERRAND_WORDS),
              ("delivery", re.compile(r"\bdeliver(y|ies|ed)?\b", re.I)),
              ("repair", re.compile(r"\b(?:repair\w*|fix(?:ed|ing)?|service|oil change|tires?|broken|brakes?|grease)\b", re.I)),
              ("shop", re.compile(r"\b(?:shop|yard work|the yard)\b", re.I)))
DOCTOR_WORDS = re.compile(r"\b(doctor|dentist|dental|clinic|chiropract\w*|orthodont\w*|optometr\w*|dermatolog\w*|"
                          r"physical therapy|check-?up|physical)\b|\bdr\.\s", re.I)
# Physical therapy as he writes it, "PT" (remind.js PT_WORDS: the same).
PT_WORDS = re.compile(r"\bPT\b|\b[Pp]hysio(?:therap(?:y|ist))?\b", re.A)
DAY_LIST_MAX = 6                  # named in the 7 am buzz; the rest are "+N more"


def _by_words(title, words=WORDS):
    for kind, how in words:
        got = how(title) if callable(how) else kind if how.search(title) else ""
        if got:
            return got
    return ""


def _edited(cal):
    """The owner has made this calendar's list his own (remind.js edited)."""
    return isinstance((cal or {}).get("tags"), list) and \
        any(isinstance(t, dict) and isinstance(t.get("id"), str) and t.get("id") for t in cal["tags"])


def _tags_of(cal):
    """A calendar's tags, in order: {id: tag}, each tag {id, icon,
    appointment, crew} -- the owner's list, else the one its kind starts
    with (remind.js tagsOf). On the Crew schedule every tag is the crew's;
    the built-in Personal tag is nothing to tick off unless he said
    otherwise; on the Job schedule there is only the job's day."""
    cal = cal or {}
    kind = cal.get("kind") or ""
    out = {}

    def one(tid, icon, appointment, place=None):
        out[tid] = {"id": tid, "icon": icon,
                    "appointment": appointment if isinstance(appointment, bool)
                    else tid in APPOINTMENTS or tid == "personal",
                    "crew": kind == "crew" or tid in CREW_TYPES,
                    # Where it is usually done: what he set for it (''
                    # either), else -- a list saved before tags had one --
                    # the built-in's (remind.js fromStored).
                    "place": (place if place in PLACES else "") if isinstance(place, str) else PLACE.get(tid, "")}
    if kind != "jobs" and _edited(cal):
        for t in cal["tags"]:
            if not isinstance(t, dict) or not isinstance(t.get("id"), str) or not t["id"] or t["id"] in out:
                continue
            icon = t.get("icon") if t.get("icon") is not None else TYPES.get(t["id"], "")
            one(t["id"], str(icon or "")[:4], t.get("appointment"), t.get("place"))
        # A built-in his list was made without (remind.js addLater): after
        # the one before it on the starting list, else first.
        seen = cal.get("tagsSeen") if isinstance(cal.get("tagsSeen"), list) else None
        start = CAL_TAGS.get(kind, CAL_TAGS["work"])
        for i, tid in enumerate(start):
            if tid in out or tid not in TYPES or (tid in seen if seen is not None else tid not in ADDED_LATER):
                continue
            ids = list(out)
            at = next((ids.index(p) + 1 for p in reversed(start[:i]) if p in out), 0)
            rest = {k: out.pop(k) for k in ids[at:]}
            one(tid, TYPES[tid], None)
            out.update(rest)
    else:
        for tid in CAL_TAGS.get(kind, CAL_TAGS["work"]):
            one(tid, TYPES.get(tid, ""), None)
    return out


def _known_on(cal, kind):
    """Whether an entry's stored tag still means something on its calendar
    (remind.js knownOn): one of its own, or a built-in of another calendar's
    -- unless the owner took that one off this calendar's list."""
    if not kind:
        return False
    if cal is None:
        return kind in TYPES
    ck = cal.get("kind") or ""
    if ck == "jobs":
        return kind == "jobday"
    if kind in _tags_of(cal):
        return True
    if kind not in TYPES:
        return False
    return not (_edited(cal) and kind in CAL_TAGS.get(ck, CAL_TAGS["work"]))


def _tag_of(kind, cal):
    """Everything about one tag on its calendar ({id, icon, appointment,
    crew}), or None (remind.js tagOf)."""
    if cal is None:
        return {"id": kind, "icon": TYPES[kind], "appointment": kind in APPOINTMENTS,
                "crew": kind in CREW_TYPES, "place": PLACE.get(kind, "")} if kind in TYPES else None
    tags = _tags_of(cal)
    if (cal.get("kind") or "") == "jobs":
        return tags.get("jobday")
    if kind in tags:
        return tags[kind]
    if _known_on(cal, kind):
        return {"id": kind, "icon": TYPES[kind], "appointment": kind in APPOINTMENTS or kind == "personal",
                "crew": (cal.get("kind") == "crew") or kind in CREW_TYPES, "place": PLACE.get(kind, "")}
    return None


def _place_of(item, kind, cal=None):
    """Where a thing is done -- 'office', 'out' or '' (either): picked on it,
    else its tag's usual place on its calendar, else what its own words say
    (remind.js placeOf)."""
    return _place_why(item, kind, cal)[0]


# Jonah's rule for a thing with no place picked and a tag with no usual one
# (10 Nov 2026): "if they are something i need a computer for they are in. if
# they are meetings not marked as virtual they are out, if they are pickups
# etc they are out." remind.js placeWhy explains the order -- KEEP THE WORDS
# AND THE ORDER THE SAME on both sides. ASCII-only (re.A), as JavaScript's
# \b and case-matching are, so an accented name reads the same on both.
_PLACE_FLAGS = re.I | re.A
_PLACE_SPACES = re.compile("[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+")
PLACE_VIRTUAL = re.compile(r"\b(virtual(ly)?|zoom|google meet|meet\.google|microsoft teams|ms teams|teams (call|meeting)|"
                           r"video (call|chat|meeting)|facetime|webinar|online (call|meeting))\b", _PLACE_FLAGS)
PLACE_CALL = re.compile(r"^[^a-z0-9]*(calls?|calling|call ?back|phone ?calls?|texts?|texting)\b|"
                        r"\breturn(ed|ing)?\s+([^\s]+\s+)?(calls?|texts?)\b", _PLACE_FLAGS)
PLACE_GOING = re.compile(r"\b(pick(ing)?[ -]?ups?|picked up|drop(ping)?[ -]?offs?|dropped off|"
                         r"return(ing)?\b(?!\s+([^\s]+\s+)?(call|email|e-mail|text|message)s?\b)|"
                         r"measure|measuring|site visit|walk[ -]?through|on[ -]?site)\b", _PLACE_FLAGS)
PLACE_COMPUTER = re.compile(r"\b(e-?mails?|inbox|gmail|quickbooks|qbo|qb|invoices?|invoicing|websites?|domain|online|"
                            r"instagram|facebook|nextdoor|google|yelp|pinterest|accounts?|log ?in|sign ?up|fill (out|in)|"
                            r"docusign|e-?sign|pdf|print|scan|upload|download|spreadsheet|excel|research|look up|amazon|"
                            r"order(s|ed|ing)?|job hub|claude|computer|laptop|tax(es)?|1099|w-?9|payroll|"
                            r"bookkeep(er|ing)?|pay(?! attention)|paid|payments?|statements?|reconcil\w*|receipts?|send|"
                            r"reply|delete|write|writing|type up|reschedule|confirm|cancel|book|prep|prepare)\b",
                            _PLACE_FLAGS)
PLACE_STORE = re.compile(r"\b(menards|home depot|mds|siteone|site one|walgreens|costco|walmart|target|fleet farm|"
                         r"farm (and|&) fleet|tractor supply|o'?reilly|autozone|sunbelt|post office|ups store|fedex|"
                         r"dmv)\b", _PLACE_FLAGS)
PLACE_MEETING = re.compile(r"\b(meet(ing|ings)?|appointment|appt|consult(ation)?|interview)\b", _PLACE_FLAGS)
PLACE_DESK = re.compile(r"\b(estimates?|proposals?|quotes?|bids?|reviews?|schedule|scheduling|accountant)\b",
                        _PLACE_FLAGS)
PLACE_AWAY = re.compile(r"\b(tarps?|truck|trailer|camry|car|buy|grab|gas|fuel|bank|store|errands?|deliver(y|ies)?|"
                        r"pictures|photos|install|look at|stop by|stop at|swing by|visit|dentist|doctor|haircut|vet|"
                        r"gym|lunch|dinner|breakfast|coffee)\b", _PLACE_FLAGS)


def _set_time(item):
    """A set time he gave it, not the editor's 7:00-8:00 a new entry starts
    on (remind.js setTime)."""
    if item.get("dueTime"):
        return True
    if item.get("allDay") or not item.get("time"):
        return False
    return not (item.get("time") == "07:00" and (not item.get("endTime") or item.get("endTime") == "08:00"))


def _place_why(item, kind, cal=None):
    """(place, why): why is 'picked', 'tag', 'words', 'meeting' or ''
    (remind.js placeWhy)."""
    own = item.get("place")
    if own in PLACES:
        return own, "picked"
    if own == "either":
        return "", "picked"
    tag = _tag_of(kind, cal) or {}
    if tag.get("place") in PLACES:
        return tag["place"], "tag"
    # Every kind of space read as a plain one, the same characters as the
    # app's (JavaScript's \s).
    title = _PLACE_SPACES.sub(" ", item.get("title")) if isinstance(item.get("title"), str) else ""
    more = _PLACE_SPACES.sub(" ", " ".join(w for w in (title, item.get("notes"), item.get("address"))
                                           if isinstance(w, str)))
    if PLACE_VIRTUAL.search(more) or PLACE_CALL.search(title):
        return "office", "words"
    if PLACE_GOING.search(title):
        return "out", "words"
    if PLACE_COMPUTER.search(title):
        return "office", "words"
    if PLACE_STORE.search(title):
        return "out", "words"
    if _set_time(item) or PLACE_MEETING.search(title) or (tag.get("appointment") and tag.get("id") != "personal"):
        return "out", "meeting"
    if PLACE_DESK.search(title):
        return "office", "words"
    address = item.get("address")
    if PLACE_AWAY.search(title) or (isinstance(address, str) and address.strip()):
        return "out", "words"
    return "", ""


def _type_of(item, cal_kind=None, board_id=None, cal=None, board=None):
    """What a thing is -- its tag, if its calendar knows it, else a guess by
    where it is and its title (remind.js typeOf). `cal`: the calendar itself,
    whose own tags count; `board`: a card's board, whose own kinds count."""
    if cal is None and cal_kind:
        cal = {"kind": cal_kind}
    ck = (cal or {}).get("kind") or ""
    if ck == "jobs":
        return "jobday"
    stored = item.get("type")
    if stored and (_known_on(cal, stored) if cal is not None else stored in TYPES):
        return stored
    title = str(item.get("title") or "")
    if ck == "schedule":                  # the old Work schedule
        return "crew"
    if cal is None:
        if board_id == "pickups":
            return "pickup"
        if board_id == "crew" or "crew" in (item.get("labels") or []):
            return "crew"
        # A guess from the title only as one of the board's own kinds.
        guess = _by_words(title)
        return guess if guess in _board_kinds(board_id, board) else ""
    if ck == "personal":
        # "Call the dentist" is a call to make, not the dentist.
        guess = "phone" if PHONE_FIRST.search(title) or PHONE_ANY.search(title) \
            else "doctor" if DOCTOR_WORDS.search(title) or PT_WORDS.search(title) else "personal"
    elif ck == "crew":
        guess = _by_words(title, CREW_WORDS) or "crew"
    else:
        guess = _by_words(title) or BY_CALENDAR.get(ck, "")
    # A guess this calendar has (remind.js onCalendar): its own of that id,
    # else its usual one, else its first.
    if not guess or not _edited(cal):
        return guess
    tags = _tags_of(cal)
    if guess in tags:
        return guess
    if FALLBACK.get(ck) in tags:
        return FALLBACK[ck]
    return next(iter(tags), guess)


def _is_crew_member(u):
    """Ticked as crew on Your Crew (remind.js isCrewMember): a crew account
    unless unticked, an admin only when ticked, the owner never."""
    if u.get("role") == "owner":
        return False
    return u.get("crewMember") is True or (u.get("role") == "crew" and u.get("crewMember") is not False)


def _not_crew(item):
    """A pickup marked not a crew task (Jonah, 15 Dec 2026: "Make it so I can
    mark pickups as not crew tasks"; remind.js notCrew -- keep the same):
    then it is whoever is on it's, else whoever made it's, like any task."""
    return isinstance(item, dict) and item.get("notCrew") is True


def _whose(kind, cal_kind, item=None):
    """remind.js eventIsMine: on the Crew schedule everything is the crew's,
    and a day on the Job schedule is the whole crew's when nobody is on it.
    A pickup marked not a crew task elsewhere is its maker's (_not_crew)."""
    if cal_kind in ("crew", "jobs"):
        return "crew"
    return "" if _not_crew(item) and kind in CREW_TYPES else kind


def _is_mine(on, kind, maker, u):
    """remind.js isMine: theirs when they are on it; with nobody on it, a
    crew task is every crew member's and anything else whoever made it's --
    the owner's when that is nobody we know."""
    if u["uid"] in on:
        return True
    if on:
        return False
    if kind in CREW_TYPES:
        return _is_crew_member(u)
    if maker:
        return maker == u["uid"]
    return u.get("role") == "owner"


# A store's "ready for pickup" card with nobody on it is the crew's until someone
# is on it (Jonah, 5 Nov 2026: "Don't have Menards pickups in my to do's unless
# I click myself on them", and "It should stay on to dos for the crew"): every
# crew member's lists and reminders, not the owner's. remind.js unclaimedPickup
# -- keep the same.
STORE_CARD_MAKER = "Job Hub (email)"


def _unclaimed_pickup(k, board_id, kind):
    if board_id != "pickups" or k.get("createdBy") != STORE_CARD_MAKER or kind in CREW_TYPES or _not_crew(k):
        return False
    return not any(isinstance(a, dict) and a.get("uid") for a in k.get("assignees") or [])


def _whose_card(k, board_id, board, kind):
    """The kind a card's owner is worked out by (_is_mine): an unclaimed store
    pickup is the crew's; on a private board nothing is the crew's -- they can
    never see it -- so a card there still typed a crew kind (a pickup moved onto
    it) is its maker's (remind.js cardIsMine: the same)."""
    if _unclaimed_pickup(k, board_id, kind):
        return "crew"
    if ((board or {}).get("ownerOnly") is True or _not_crew(k)) and kind in CREW_TYPES:
        return ""
    return kind


# ------------------------------------------------- tasks not ticked off
#
# Jonah (14 Oct 2026): "make tasks on the calendar have to be marked done or
# they get included in the end day summary. This goes for all tasks.
# Appointments are different." remind.js isTask has the same rule for the
# screens: a bid, an appointment or the doctor just happens; a Personal
# entry is his own life; anything else is a task -- and, when nobody said
# what it is, any card, anything on Follow-ups, and any entry for no set
# time (one at a set time is taken for an appointment). A task's date is
# done when it is ticked off (an entry's done[date]; a card moved to Done).
# One not done is in that evening's summary (digest.py) and heads the next
# mornings' 7 am lists until it is ticked or deleted -- a fortnight back at
# most (CARRY_DAYS), and never before TICK_FROM, the day this began: nothing
# earlier was ever asked to be ticked. calendar.js carries them the same way.

APPOINTMENTS = {"bid", "appt", "doctor"}
CARRY_DAYS = 14
TICK_FROM = datetime.date(2026, 10, 14)


def _is_job_day(kind, cal_kind=None, typed=False):
    """remind.js isJobDay: everything on the Job schedule (16 Oct 2026: "the
    job calendar will be solely for where the crew is working each day"), or
    picked as a "Job day" before it existed -- never guessed from the entry
    being tied to a job (a to-do tied to a job was left out of the count);
    anything given no kind on the old Work schedule too. Never a task to
    tick."""
    if kind == "jobday" or cal_kind == "jobs":
        return True
    return not typed and cal_kind == "schedule"


def _is_task(kind, timed, card=False, cal_kind=None, typed=False, cal=None):
    """remind.js isTask. A job's day is not a task (Jonah, 15 Oct 2026:
    "schedules job days on calendar dont need a check mark for done"). On a
    calendar, its own tags decide (`cal`): a tag the owner set to "nothing to
    tick off" is not one."""
    if cal is not None and not cal_kind:
        cal_kind = cal.get("kind")
    if _is_job_day(kind, cal_kind, typed):
        return False
    if card:
        return kind not in APPOINTMENTS
    if cal is not None:
        t = _tag_of(kind, cal)
        if t:
            return not t["appointment"]
    elif kind in TYPES:
        return kind not in APPOINTMENTS and kind != "personal"
    return cal_kind == "followups" or not timed


def _overnight(ev, timed):
    """At a set time and ending the next day no later than it started: work
    past midnight, not a two-day job (calendar.js overnight)."""
    try:
        return bool(timed and ev.get("endTime") and ev.get("endDate")) and \
            (datetime.date.fromisoformat(str(ev["endDate"])) - datetime.date.fromisoformat(str(ev["date"]))).days == 1 \
            and str(ev["endTime"]).zfill(5) <= str(ev["time"]).zfill(5)
    except (KeyError, ValueError):
        return False


def carry_from(today):
    """The first day a task not ticked off is still carried from."""
    return max(today - datetime.timedelta(days=CARRY_DAYS), TICK_FROM)


def _names_by(people):
    """A card keeps the NAME of whoever made it; this turns that into them."""
    out = {}
    for uid, u in people.items():
        for n in (u.get("name"), u.get("email")):
            if str(n or "").strip():
                out[str(n).strip().lower()] = uid
    return out


def open_tasks(db, people, first, last, now):
    """{uid: [task]}: every task dated first..last (dates) not ticked off,
    for each person whose it is (_is_mine) and who can see it -- and, for the
    owner, every crew task as well (crew tasks are "things not for jonah to
    handle", but he sees them all). A task is {day, kind, title, where, time
    ('' for any time), on (the names of the people on it), theirs (False: a
    crew task the owner sees), recurring, undated, machine}.

    Today's at a set time still to come are left out: not done is not yet
    late. A material pickup with no date (a store's "ready for pickup" email
    without a "pick up by"; boards.js pickupsWaiting) is ready now: it is
    today's, every day until it is picked up, for a fortnight at most after
    its card was made."""
    today = now.date()
    out = {uid: [] for uid in people}
    if first > last:
        return out
    owners = {uid for uid, u in people.items() if u.get("role") == "owner"}
    by_name = _names_by(people)
    later = now.strftime("%H:%M")

    def names(on):
        return [dg._name(people.get(c.get("uid"))) if people.get(c.get("uid")) else str(c.get("name") or "")
                for c in on if isinstance(c, dict) and (c.get("uid") or c.get("name"))]

    def give(sees, item, on, kind, maker):
        for u in sees:
            theirs = _is_mine(on, kind, maker, u)
            if theirs or (u["uid"] in owners and kind in CREW_TYPES):
                out[u["uid"]].append(dict(item, theirs=theirs))

    def to_come(day, t):
        return day == today and bool(t) and str(t) > later

    try:
        for c in db.collection("calendars").stream():
            cal = c.to_dict() or {}
            # Not on a calendar they may only look at (Jonah's My work, for
            # the crew): the app gives them no tick there, so it headed their
            # "not done" lists for a fortnight with no way to clear it.
            sees = [u for u in people.values() if _can_see(u, cal) and not _looks_only(u, cal)]
            if not sees:
                continue
            for eid, ev in dg.events_near(c.reference, first, last).items():
                try:
                    days = dg._occurrences(ev, first, last)
                except (TypeError, ValueError) as err:
                    print("tasks: skipped", c.id, eid, "-", err)
                    continue
                done = ev.get("done") or {}
                for day, one in days:
                    timed = bool(one.get("time")) and not one.get("allDay")
                    # Work past midnight into the next morning is one task,
                    # on the day it starts (calendar.js overnight).
                    if _overnight(one, timed) and day.isoformat() != str(one.get("date")):
                        continue
                    if done.get(day.isoformat()):
                        continue
                    kind = _type_of(one, cal=cal)
                    if not _is_task(kind, timed, cal_kind=cal.get("kind"), typed=_known_on(cal, one.get("type")), cal=cal) or \
                            to_come(day, timed and one.get("time")):
                        continue
                    on = one.get("crew") or []
                    tag = _tag_of(kind, cal) or {}
                    give(sees, {"day": day, "kind": kind, "icon": tag.get("icon") or "",
                                "title": str(one.get("title") or one.get("jobName") or "An entry"),
                                "where": cal.get("name") or "a calendar", "time": one.get("time") if timed else "",
                                "on": names(on), "recurring": False, "undated": False, "machine": False,
                                "place": _place_of(one, kind, cal), "notCrew": _not_crew(one)},
                         {cr.get("uid") for cr in on if isinstance(cr, dict)}, _whose(kind, cal.get("kind"), one),
                         ev.get("createdBy") or "")
    except Exception as err:          # noqa: BLE001
        print("tasks: calendar entries not read:", err)

    try:
        made_since = now - datetime.timedelta(days=CARRY_DAYS)
        for b in db.collection("boards").stream():
            board = b.to_dict() or {}
            ref = b.reference.collection("cards")
            got = {s.id: s.to_dict() or {} for s in
                   ref.where("due", ">=", first.isoformat()).where("due", "<=", last.isoformat()).stream()}
            if first <= today <= last:
                # The pickups with no date: on Pickups, where every card is
                # one, and any card elsewhere marked a pickup of any kind.
                q = ref.where("due", "==", None) if b.id == "pickups" else ref.where("type", "in", list(PICKUPS))
                for s in q.stream():
                    k = s.to_dict() or {}
                    made = _when(k.get("createdAt")) if k.get("createdAt") else None
                    if not k.get("due") and _type_of(k, board_id=b.id, board=board) in PICKUPS and not (made and made < made_since):
                        got[s.id] = dict(k, due=today.isoformat(), _undated=True)
            for cid, k in got.items():
                if k.get("doneAt"):
                    continue
                try:
                    day = datetime.date.fromisoformat(str(k.get("due")))
                except ValueError:
                    continue
                t = str(k.get("dueTime") or "")
                timed = len(t) == 5 and t[2] == ":"
                kind = _type_of(k, board_id=b.id, board=board)
                if not _is_task(kind, timed, card=True) or to_come(day, timed and t):
                    continue
                sees = [u for u in people.values() if _sees_board(u, board, k)
                        # A machine's own card: the owner has the machine below.
                        and not (k.get("auto") and k.get("equipmentId") and u.get("role") == "owner")]
                on = k.get("assignees") or []
                give(sees, {"day": day, "kind": kind, "icon": TYPES.get(kind) or "", "title": str(k.get("title") or "A card"),
                            "where": board.get("name") or "a board", "time": t if timed else "", "on": names(on),
                            "recurring": bool(k.get("recurring")), "undated": bool(k.get("_undated")), "machine": False,
                            "place": _place_of(k, kind), "notCrew": _not_crew(k)},
                     {a.get("uid") for a in on if isinstance(a, dict)},
                     _whose_card(k, b.id, board, kind),
                     by_name.get(str(k.get("createdBy") or "").strip().lower(), ""))
    except Exception as err:          # noqa: BLE001
        print("tasks: cards not read:", err)

    # A machine due a service is done when the service is logged (that moves
    # its due date on): one still dated in these days is not done. The
    # owner's, as in the 7 am list.
    try:
        if owners:
            for s in db.collection("equipment").where("dueDate", ">=", first.isoformat()) \
                    .where("dueDate", "<=", last.isoformat()).stream():
                g = s.to_dict() or {}
                try:
                    day = datetime.date.fromisoformat(str(g.get("dueDate")))
                except ValueError:
                    continue
                for uid in owners:
                    out[uid].append({"day": day, "kind": "", "icon": "", "title": "🚜 " + str(g.get("name") or "A machine") + " service due",
                                     "where": "Equipment", "time": "", "on": [], "theirs": True, "recurring": False,
                                     "undated": False, "machine": True})
    except Exception as err:          # noqa: BLE001
        print("tasks: equipment not read:", err)

    for uid in out:
        out[uid].sort(key=lambda t: (t["day"], not t["theirs"], t["time"] or "", t["title"].lower()))
    return out


def _lead_words(m):
    return "In 1 hour" if m == 60 else "In %d hours" % (m // 60) if m % 60 == 0 else "In %d minutes" % m


def _usual(db, people, since, now, cals, boards, prefs):
    out = []
    auto = {uid: u for uid, u in people.items() if (prefs.get(uid) or {}).get("autoRemind")}
    if not auto:
        return out
    today = now.date()
    seven = datetime.datetime(today.year, today.month, today.day, ALL_DAY_HOUR, 0, tzinfo=dg.TZ)
    morning = since < seven <= now          # this run sends the day's list
    longest = max(max(v) for v in list(TYPE_LEADS.values()) + [TIMED_LEADS])
    # A card keeps the NAME of whoever made it; this turns that into them.
    by_name = {}
    for uid, u in people.items():
        for n in (u.get("name"), u.get("email")):
            if str(n or "").strip():
                by_name[str(n).strip().lower()] = uid
    first = since.date() - datetime.timedelta(days=1)
    last = (now + datetime.timedelta(minutes=longest)).date() + datetime.timedelta(days=1)
    day_list = {uid: [] for uid in auto}
    # What is at a set time today, for the head of the 7 am list: (time,
    # "icon title"). Jonah (5 Nov 2026) missed an appointment; that list only
    # ever held the any-time things, so the morning said nothing of it.
    day_times = {uid: [] for uid in auto}

    def buzz(uid, key, title, body, tag):
        claim = db.collection("reminderLog").document(key)
        try:
            claim.create({"uid": uid, "at": now.isoformat()})
        except AlreadyExists:
            return
        try:
            out.append({"uid": uid, "usual": key, "phones": dg.send_push(
                uid, {"push": {"title": title[:90], "body": body}}, tag=tag, ttl=2 * 3600)})
        except Exception as err:      # noqa: BLE001
            print("reminders: usual push failed:", uid, key, err)
            # No phone of theirs reached: given back, for the next run.
            if isinstance(err, dg.PushFailed):
                _give_back(claim)

    # `icon`: its tag's, as its calendar has it (one the owner made too).
    def timed(uids, kind, title, start, body, key, tag, icon=None):
        icon = TYPES.get(kind) if icon is None else icon
        for lead in TYPE_LEADS.get(kind, TIMED_LEADS):
            due = start - datetime.timedelta(minutes=lead)
            if since < due <= now:
                for uid in uids:
                    buzz(uid, "auto_%s_%s_%d" % (uid, key, lead), (icon or "🔔") + " " + title,
                         _lead_words(lead) + " · " + body, tag)

    # Calendar entries: the ones starting about now, the repeats, and any
    # running over several days that are still going (read once by run();
    # the days outside first..last give no occurrences here).
    try:
        for cal_id, cal, _, evs in cals:
            sees = [u for u in auto.values() if _can_see(u, cal)]
            if not sees:
                continue
            for eid, ev in (evs or {}).items():
                if ev.get("noReminder"):
                    continue
                try:
                    days = dg._occurrences(ev, first, last)
                except Exception as err:      # noqa: BLE001
                    print("reminders: skipped", cal_id, eid, "-", err)
                    continue
                # One entry with something odd in it (its dates not a list, a
                # time that won't read) is left out, not the calendars after it.
                try:
                    done = ev.get("done") or {}
                    for day, one in days:
                        if done.get(day.isoformat()):
                            continue
                        kind = _type_of(one, cal=cal)
                        tag = _tag_of(kind, cal) or {}
                        on = {cr.get("uid") for cr in (one.get("crew") or []) if isinstance(cr, dict)}
                        who = [u["uid"] for u in sees if _is_mine(on, _whose(kind, cal.get("kind"), one), ev.get("createdBy") or "", u)]
                        # A job's day says it is one, whatever it was once tagged.
                        if _is_job_day(kind, cal.get("kind"), _known_on(cal, one.get("type"))):
                            kind, tag = "jobday", dict(tag, icon=TYPES["jobday"])
                        title = str(one.get("title") or one.get("jobName") or "Calendar")
                        if one.get("time") and not one.get("allDay"):
                            if day.isoformat() != str(one.get("date")):
                                continue            # a timed entry over days reminds on its first
                            mine = (set(ev.get("remindUids") or []) | on) if ev.get("hasReminder") else set()
                            if morning and day == today and kind != "jobday":
                                for uid in who:
                                    day_times[uid].append((str(one.get("time")), (tag.get("icon") or "") + " " + title))
                            # The time in the key: moved later the same day, it
                            # reminds again at the new time.
                            timed([u for u in who if u not in mine], kind, title, _start_of(one, day),
                                  _words(one, cal, _start_of(one, day)),
                                  "ev_%s_%s_%s_%s" % (cal_id, eid, day.isoformat(), _start_of(one, day).strftime("%H%M")),
                                  "yd-remind-%s_%s_%s" % (cal_id, eid, day.isoformat()), tag.get("icon") or "")
                        elif morning and day == today:
                            for uid in who:
                                day_list[uid].append((kind, title, tag.get("icon") or "",
                                                      bool(tag.get("crew")) and _whose(kind, cal.get("kind"), one) != "",
                                                      "" if kind == "jobday" else _place_of(one, kind, cal)))
                except Exception as err:      # noqa: BLE001
                    print("reminders: entry", cal_id, eid, "not looked at:", err)
    except Exception as err:          # noqa: BLE001
        print("reminders: usual calendar reminders not read:", err)

    # Cards with a due date that are theirs (read once by run(), a week and
    # more ahead; only those due first..last can buzz here).
    try:
        for board_id, board, _, cards in boards:
            for card_id, k in cards or []:
                due_on = k.get("due")
                if not isinstance(due_on, str) or not first.isoformat() <= due_on <= last.isoformat():
                    continue
                if k.get("doneAt") or k.get("noReminder"):
                    continue
                # A card tagged 👷 Crew is read by the crew from any board
                # that is not private (the security rules), so it reminds
                # them too (_sees_board with the card).
                sees = [u for u in auto.values() if _sees_board(u, board, k)]
                try:
                    day = datetime.date.fromisoformat(due_on)
                except ValueError:
                    continue
                kind = _type_of(k, board_id=board_id, board=board)
                on = {a.get("uid") for a in (k.get("assignees") or []) if isinstance(a, dict)}
                maker = by_name.get(str(k.get("createdBy") or "").strip().lower(), "")
                who = [u for u in sees if _is_mine(on, _whose_card(k, board_id, board, kind), maker, u)]
                title = str(k.get("title") or "A card")
                t = str(k.get("dueTime") or "")
                if len(t) == 5 and t[2] == ":":
                    mine = (set(k.get("remindUids") or []) | on) if k.get("hasReminder") else set()
                    if morning and day == today:
                        for u in who:
                            day_times[u["uid"]].append((t, (TYPES.get(kind) or "") + " " + title))
                    start = _start_of({"time": t}, day)
                    on_day = ("today" if day == today else "tomorrow" if day == today + datetime.timedelta(days=1)
                              else start.strftime("%a %b ") + str(day.day))
                    timed([u["uid"] for u in who if u["uid"] not in mine], kind, title, start,
                          " · ".join(x for x in (dg._fmt_time(t) + " " + on_day, board.get("name") or "") if x),
                          "card_%s_%s_%s_%s" % (board_id, card_id, day.isoformat(), t.replace(":", "")),
                          "yd-card_%s_%s" % (board_id, card_id))
                elif morning and day == today:
                    for u in who:
                        # A machine's own card: the machine is on the list already.
                        if k.get("auto") and k.get("equipmentId") and u.get("role") == "owner":
                            continue
                        day_list[u["uid"]].append((kind, title, TYPES.get(kind) or "", kind in CREW_TYPES and not _not_crew(k),
                                                   _place_of(k, kind)))
    except Exception as err:          # noqa: BLE001
        print("reminders: usual card reminders not read:", err)

    if not morning:
        return out
    # Machines due a service today: the owner's to see to.
    try:
        eq = [u for u in auto.values() if u.get("role") == "owner"]
        if eq:
            for s in db.collection("equipment").where("dueDate", "==", today.isoformat()).stream():
                g = s.to_dict() or {}
                for u in eq:
                    day_list[u["uid"]].append(("", "🚜 " + str(g.get("name") or "A machine") + " service due", "", False, ""))
    except Exception as err:          # noqa: BLE001
        print("reminders: equipment due not read:", err)

    # Tasks of theirs from the days before that nobody ticked off head the
    # list ("From earlier"), and a pickup with no date -- ready now -- is
    # today's (open_tasks).
    late = {uid: [] for uid in auto}
    try:
        tasks = open_tasks(db, people, carry_from(today), today, now)
        for uid in auto:
            for t in tasks.get(uid) or []:
                if not t["theirs"]:
                    continue
                if t["day"] < today:
                    late[uid].append((t["kind"], t["title"], t.get("icon") or ""))
                elif t["undated"]:
                    day_list[uid].append((t["kind"], t["title"], t.get("icon") or "", t["kind"] in CREW_TYPES and not t.get("notCrew"),
                                          t.get("place") or ""))
    except Exception as err:          # noqa: BLE001 -- the day's list still goes
        print("reminders: tasks from before not read:", err)

    # The day's list, one buzz each. Where they are working that day (the
    # Job schedule) first -- it is not a thing to tick, so not in the count
    # of things to do -- then what was not done before, then the day's.
    # The day's own things go by where they get done (Jonah, 22 Oct 2026:
    # "stuff to do in the office and stuff to do while im out", as Home lists
    # them): the office's, then out, then either -- each group named at its
    # first when the day has more than one. A day all one place (a crew
    # member's: out) reads as it did.
    order = list(TYPES)
    place_rank = {"office": 0, "out": 1}
    place_say = {"office": "💻 Office: ", "out": "🚗 Out: ", "": "Either: "}

    def named(icon, title):
        return (icon + " " if icon else "") + title

    for uid, items in day_list.items():
        old = late.get(uid) or []
        times = sorted(day_times.get(uid) or [])
        if not items and not old and not times:
            continue
        jobs = sorted((x for x in items if x[0] == "jobday"), key=lambda x: x[1].lower())
        items = [x for x in items if x[0] != "jobday"]
        items.sort(key=lambda x: (x[3], place_rank.get(x[4], 2), order.index(x[0]) if x[0] in order else len(order),
                                  x[1].lower()))
        # The same thing left on several days (a repeat, a job over days)
        # is named once, with how many.
        seen = {}
        for kind, title, icon in old:
            seen[(icon, title)] = seen.get((icon, title), 0) + 1
        groups = {x[4] if x[4] in PLACES else "" for x in items if not x[3]}
        said = set()

        def placed(x):
            text = named(x[2], x[1])
            place = x[4] if x[4] in PLACES else ""
            if len(groups) < 2 or x[3] or place in said:
                return text
            said.add(place)
            return place_say[place] + text
        names = [named(TYPES["jobday"], x[1]) for x in jobs] + \
            ["🕑 %s%s" % (dg._fmt_time(t), (" " + what.strip()) if what.strip() else "") for t, what in times] + \
            ["⏰ " + named(icon, title) + (" ×%d" % n if n > 1 else "") for (icon, title), n in seen.items()] + \
            [placed(x) for x in items]
        more = len(names) - DAY_LIST_MAX
        names = names[:DAY_LIST_MAX]
        if items:
            head = "✅ Today, any time: %d thing%s" % (len(items), "" if len(items) == 1 else "s")
            if old:
                head += " · ⏰ %d not done before" % len(old)
        elif old:
            head = "⏰ %d thing%s not done from before" % (len(old), "" if len(old) == 1 else "s")
        else:
            head = ""
        if times:
            at = "🕑 %d at a set time" % len(times)
            head = at + (" · " + head if head else " today")
        if jobs:
            where = "%s %s" % (TYPES["jobday"], jobs[0][1] if len(jobs) == 1 else "%d job sites" % len(jobs))
            head = where + (" · " + head if head else " today")
        buzz(uid, "auto_%s_day_%s" % (uid, today.isoformat()), head,
             " · ".join(names) + (" +%d more" % more if more > 0 else ""), "yd-day-" + today.isoformat())
    return out


# ------------------------------------------------ put on someone's day
#
# Jonah (2 Nov 2026): "if i write have cesar pickup blank itll auto add to
# calendar" (home.js, jot.js). Something put on a person's day for TODAY by
# somebody else, once the 7 am list has gone, would otherwise reach them
# only at its time (and an any-time one not at all) -- so they are told
# as it is made, once: "📅 Jonah put this on your day". One for a later
# day is in that day's 7 am list as usual.

def _put_on(db, people, since, now, cals, prefs):
    out = []
    today = now.date()
    seven = datetime.datetime(today.year, today.month, today.day, ALL_DAY_HOUR, 0, tzinfo=dg.TZ)
    for cal_id, cal, _, evs in cals:
        for eid, ev in (evs or {}).items():
            try:
                made = _when(ev.get("createdAt"))
                # Made before 7 am: the day's list carries it.
                if made is None or made < max(since, seven) or str(ev.get("date") or "") != today.isoformat():
                    continue
                if ev.get("noReminder") or (ev.get("done") or {}).get(today.isoformat()):
                    continue
                maker = ev.get("createdBy") or ""
                kind = _type_of(ev, cal=cal)
                icon = (_tag_of(kind, cal) or {}).get("icon") or ""
                when = dg._fmt_time(ev.get("time")) if ev.get("time") and not ev.get("allDay") else "any time"
                by = (dg._name(people.get(maker)) or "Someone").split()[0] if maker in people else "Someone"
                for cr in ev.get("crew") or []:
                    uid = cr.get("uid") if isinstance(cr, dict) else None
                    u = people.get(uid) if uid else None
                    if not u or uid == maker or not _can_see(u, cal) or not (prefs.get(uid) or {}).get("autoRemind"):
                        continue
                    claim = db.collection("reminderLog").document("puton_%s_%s_%s" % (cal_id, eid, uid))
                    try:
                        claim.create({"uid": uid, "at": now.isoformat()})
                    except AlreadyExists:
                        continue
                    title = (icon + " " if icon else "") + str(ev.get("title") or "Something to do")
                    try:
                        out.append({"uid": uid, "putOn": eid, "phones": dg.send_push(
                            uid, {"push": {"title": "📅 %s put this on your day" % by,
                                           "body": "%s · %s today · %s" % (title[:80], when, cal.get("name") or "Calendar")}},
                            tag="yd-puton-%s_%s" % (cal_id, eid), ttl=6 * 3600, opens="calendar")})
                    except Exception as err:      # noqa: BLE001
                        print("reminders: put-on push failed:", uid, eid, err)
                        if isinstance(err, dg.PushFailed):
                            _give_back(claim)
            except Exception as err:          # noqa: BLE001
                print("reminders: entry", cal_id, eid, "not looked at for put-on:", err)
    return out


# ------------------------------------------------------- what the crew did
#
# Jonah (12 Oct 2026): "i want to get notifications on my phone whenever the
# guys adds a card or something to a calendar or makes a change to an
# existing card on a baord or calendar." Each run looks at the cards and
# calendar entries changed since the last one (updatedAt), and tells the
# owner -- one buzz per run, however many -- about those changed by anybody
# but him: added, finished / ticked off, or changed. A card names who changed
# it (updatedBy, a name); an entry carries their uid (calendar.js write). A
# deletion leaves nothing to find, so it is not told.
#
# Phone clocks are not the server's: each look reaches ACTIVITY_OVERLAP_MIN
# back past the last, and reminderLog act_... keeps anything from being told
# twice.

ACTIVITY_OVERLAP_MIN = 10
ACTIVITY_NAMED = 4          # changes named in one buzz; the rest are "+N more"


def _when(iso):
    """A stored ISO time (the app's ...Z, or the server's +00:00) as a datetime."""
    try:
        t = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=dg.TZ)


def _iso_z(t):
    """The app's way of writing a time (JavaScript toISOString), to compare
    stored times as text in a query."""
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _activity(db, people, now, cals, boards, prefs):
    out = []
    owners = [uid for uid, u in people.items()
              if u.get("role") == "owner" and (prefs.get(uid) or {}).get("crewActivity")]
    if not owners:
        return out
    owner_uids = {uid for uid, u in people.items() if u.get("role") == "owner"}
    by_name = {}
    for uid, u in people.items():
        for n in (u.get("name"), u.get("email")):
            if str(n or "").strip():
                by_name[str(n).strip().lower()] = uid
    cursor = db.collection("reminderLog").document("activity_cursor")
    try:
        snap = cursor.get()
        last = _when((snap.to_dict() or {}).get("at")) if snap.exists else None
    except Exception as err:          # noqa: BLE001
        print("reminders: activity cursor not read:", err)
        return out
    since = (last or now - datetime.timedelta(minutes=WINDOW_MIN)) - datetime.timedelta(minutes=ACTIVITY_OVERLAP_MIN)
    news = []       # (log key, uid, verb, title, where, tab)

    def fresh(t):
        return t is not None and t >= since

    def same_moment(a, b):
        """This change is the one that made it (or finished it), not a later one."""
        a, b = _when(a), _when(b)
        return a is not None and b is not None and abs((a - b).total_seconds()) < 60

    try:
        for board_id, board, ref, _ in boards:
            # Change orders tell their own news (changeorders.py).
            if board_id == "changeorders":
                continue
            for s in ref.collection("cards").where("updatedAt", ">", _iso_z(since)).stream():
                k = s.to_dict() or {}
                by = str(k.get("updatedBy") or "").strip().lower()
                who = by_name.get(by)
                if not who or who in owner_uids:
                    continue
                verb = ("added" if same_moment(k.get("createdAt"), k.get("updatedAt"))
                        and str(k.get("createdBy") or "").strip().lower() == by
                        else "finished" if same_moment(k.get("doneAt"), k.get("updatedAt")) else "changed")
                news.append(("act_card_%s_%s_%s" % (board_id, s.id, k.get("updatedAt")), who, verb,
                             str(k.get("title") or "a card"), board.get("name") or "a board", "boards"))
        for cal_id, cal, ref, _ in cals:
            for s in ref.collection("events").where("updatedAt", ">", _iso_z(since)).stream():
                ev = s.to_dict() or {}
                who = ev.get("updatedBy")
                if not who or who in owner_uids or who not in people:
                    continue
                ticked = any(isinstance(m, dict) and m.get("by") == who and same_moment(m.get("at"), ev.get("updatedAt"))
                             for m in (ev.get("done") or {}).values())
                verb = ("added" if same_moment(ev.get("createdAt"), ev.get("updatedAt")) and ev.get("createdBy") == who
                        else "ticked off" if ticked else "changed")
                news.append(("act_ev_%s_%s_%s" % (cal_id, s.id, ev.get("updatedAt")), who, verb,
                             str(ev.get("title") or ev.get("jobName") or "an entry"), cal.get("name") or "a calendar",
                             "calendar"))
    except Exception as err:          # noqa: BLE001
        print("reminders: crew changes not read:", err)
        return out

    told = []
    for key, who, verb, title, where, tab in news:
        try:
            db.collection("reminderLog").document(key).create({"at": now.isoformat()})
        except AlreadyExists:
            continue
        told.append((who, verb, title, where, tab))
    try:
        cursor.set({"at": now.isoformat()})
    except Exception as err:          # noqa: BLE001
        print("reminders: activity cursor not saved:", err)
    if not told:
        return out

    def first(uid):
        return (dg._name(people.get(uid)) or "Someone").split()[0]
    if len(told) == 1:
        who, verb, title, where, tab = told[0]
        head = "👷 %s %s %s" % (first(who), verb, "a card" if tab == "boards" else "an entry")
        body = "“%s” · %s" % (title[:80], where)
    else:
        head = "👷 %d changes from the crew" % len(told)
        body = " · ".join("%s %s “%s” (%s)" % (first(w), v, t[:40], wh) for w, v, t, wh, _ in told[:ACTIVITY_NAMED]) + \
            (" +%d more" % (len(told) - ACTIVITY_NAMED) if len(told) > ACTIVITY_NAMED else "")
    tabs = {x[4] for x in told}
    opens = next(iter(tabs)) if len(tabs) == 1 else "calendar"
    for uid in owners:
        try:
            out.append({"uid": uid, "activity": len(told), "phones": dg.send_push(
                uid, {"push": {"title": head, "body": body}}, tag="yd-activity-" + now.strftime("%H%M"),
                ttl=6 * 3600, opens=opens)})
        except Exception as err:      # noqa: BLE001
            print("reminders: activity push failed:", uid, err)
    return out


URGENT_TOLD = "urgent_told"     # reminderLog/urgent_told {cards: {"urgent_<board>_<card>": when}}


def _urgent_cards(db, people, now, boards):
    """A card marked 🟠 Urgent (boards.js) pings the owner's phone, once
    (WISHLIST #1: "a new Urgent card pings Jonah's phone"). Not one he made
    himself, and not one already done.

    The urgent cards already dealt with are listed in one record, read once
    a run: trying to write a log entry for every open urgent card every five
    minutes was a write a card a run for nothing (review, 12 Oct 2026). The
    per-card log entry still settles two runs at once."""
    out = []
    owners = {uid: u for uid, u in people.items() if u.get("role") == "owner"}
    if not owners:
        return out
    names = {str(u.get("name") or "").strip().lower() for u in owners.values()} - {""}
    try:
        told_ref = db.collection("reminderLog").document(URGENT_TOLD)
        snap = told_ref.get()
        told = ((snap.to_dict() or {}).get("cards") or {}) if snap.exists else {}
        for board_id, board, ref, _ in boards:
            for s in ref.collection("cards").where("urgency", "==", "urgent").stream():
                k = s.to_dict() or {}
                key = "urgent_%s_%s" % (board_id, s.id)
                if k.get("doneAt") or key in told:
                    continue
                try:
                    db.collection("reminderLog").document(key).create({"board": board_id, "card": s.id,
                                                                       "at": now.isoformat()})
                    fresh = True
                except AlreadyExists:
                    fresh = False           # told before this list was kept, or by an overlapping run
                told[key] = now.isoformat()
                told_ref.set({"cards": {key: told[key]}}, merge=True)
                if not fresh:
                    continue
                if str(k.get("createdBy") or "").strip().lower() in names:
                    continue
                note = {"push": {"title": "🟠 Urgent: " + str(k.get("title") or "a card")[:80],
                                 "body": (board.get("name") or "Boards") +
                                         ((" — from " + str(k.get("createdBy"))) if k.get("createdBy") else "")}}
                for uid in owners:
                    try:
                        out.append({"uid": uid, "card": key, "phones": dg.send_push(uid, note, tag="yd-" + key)})
                    except Exception as err:      # noqa: BLE001
                        print("reminders: urgent push failed:", err)
    except Exception as err:          # noqa: BLE001
        print("reminders: urgent cards not read:", err)
    return out

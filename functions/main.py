"""YD Job Hub -- the Claude server piece.

Why this exists at all: Claude's API needs a secret key, and anything in the app
itself is readable by anyone who opens it. So the key lives here, on Google's
servers, and the app asks this function instead of asking Claude directly. The
key never reaches a phone or a browser.

Three rules this file is built around:

1. NAMED TASKS ONLY. The app cannot send a free-form prompt. It sends a task
   name and some data; the wording lives here. That keeps a compromised or
   curious client from running up the bill with arbitrary requests, and it means
   adding a Claude-powered feature later is a new entry in TASKS -- not new
   plumbing, not a new deployment pattern, not new security review.

2. PROVE WHO IS ASKING. Every call must carry a Firebase sign-in token, and the
   caller's record in Firestore must say owner. Without this, the URL is a free
   Claude account for anyone who finds it.

3. SPEND IS CAPPED AND LOGGED. A daily call ceiling, bounded output length, and
   every call's token usage written to Firestore so the cost is visible instead
   of arriving as a surprise on a statement.
"""

import datetime
import hmac
import json
import os
import re
import time

import anthropic
import firebase_admin
import functions_framework
from firebase_admin import auth as fb_auth
from firebase_admin import firestore

# ---------------------------------------------------------------- setup

firebase_admin.initialize_app()
_db = firestore.client()

# Built on first use, not at import. Reading the key at import means a missing or
# not-yet-set key stops the container from starting at all, which surfaces as an
# opaque deployment failure rather than "the key isn't set". This way the service
# deploys and starts fine, and says plainly what is wrong if the key is absent.
_claude_client = None


def _claude():
    global _claude_client
    if _claude_client is None:
        key = os.environ.get("ANTHROPIC_API_KEY")
        if not key:
            raise RuntimeError(
                "ANTHROPIC_API_KEY is not set on this service. Add it under "
                "Cloud Run -> yd-claude -> Edit & deploy new revision -> "
                "Variables & Secrets."
            )
        _claude_client = anthropic.Anthropic(api_key=key)
    return _claude_client

# Writing a scope of work is plain writing: the mid-priced model does it well
# (Jonah, 7 Oct: nothing in the app should spend more than it needs to).
MODEL = "claude-sonnet-5-5"
# The board cards are worked twice a day, not every hour (Jonah, 7 Oct): at
# these Chicago hours, unless settings/claude.cardHours says otherwise. The
# scheduler still calls every hour -- the QuickBooks check rides on it.
# And only while settings/claude.cardRuns is true: switched off 9 Oct (Jonah:
# not enough on the boards yet, more useful next year). The switch is on
# Pricing rules -> Claude; "Ask Claude now" on a card works either way.
CARD_HOURS = (7, 19)
# The hourly /cards/run request: no new step (QuickBooks look, cards) is
# started after this many seconds. Cloud Run and the scheduler give it 900.
RUN_BUDGET = 600
SEASON_BUDGET = 240
TONIGHT_BUDGET = 300            # the morning's cards set for Claude (cards.py)
DAILY_CALL_LIMIT = 200          # a working day of heavy use is nowhere near this
# The live app only. A local copy (localhost) never needs to call the real
# server: its signed-in screens are tested against a fake database.
ALLOWED_ORIGINS = {
    "https://jonahlinfieldydexteriorvisionsllc.github.io",
    "https://jobhub.ydexteriorvisions.com",
}

# ---------------------------------------------------------------- the tasks
#
# Adding a feature means adding an entry here. `build` turns the app's data into
# the user turn; everything else is wording that stays server-side.

def _scope_prompt(d):
    return (
        "Write the scope of work for this landscaping estimate.\n\n"
        f"Customer: {d.get('customer', '(not given)')}\n"
        f"Location: {d.get('location', '(not given)')}\n"
        f"Services: {', '.join(d.get('services', [])) or '(not given)'}\n"
        f"Measurements and site notes: {d.get('notes', '(none)')}\n"
        f"Price: {d.get('price', '(not set)')}\n"
    )


TASKS = {
    "estimate_scope": {
        "system": (
            "You write scopes of work for YD Exterior Visions, a landscaping and "
            "hardscaping company near Madison, Wisconsin. Write the way a working "
            "contractor writes for a homeowner: plain, specific, and confident. "
            "Say what will be done, in what order, and what the customer will end "
            "up with.\n\n"
            "Rules that matter:\n"
            "- Never invent a measurement, material, quantity or price. If a "
            "detail is missing, write around it rather than guessing.\n"
            "- No marketing language, no adjectives doing the work of facts, no "
            "'we pride ourselves'.\n"
            "- Short paragraphs or bullets. This gets read on a phone.\n"
            "- Do not restate the price; it appears elsewhere on the estimate."
        ),
        "build": _scope_prompt,
        "max_tokens": 2000,
        "effort": "medium",
    },
}

# ---------------------------------------------------------------- helpers


def _cors(origin):
    headers = {"Vary": "Origin"}
    if origin in ALLOWED_ORIGINS:
        headers["Access-Control-Allow-Origin"] = origin
        headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
        headers["Access-Control-Allow-Methods"] = "POST, GET, OPTIONS"
        headers["Access-Control-Max-Age"] = "3600"
    return headers


LEVELS = {"none": 0, "see": 1, "change": 2}


def _caller(req, area=None, level="change"):
    """Return the uid of the signed-in caller, or raise PermissionError.

    The owner may do everything here. An admin may only when an `area` is
    named and the owner gave them at least `level` in it (users/{uid}.access,
    the same table firestore.rules enforces). Nothing else gets through.
    """
    header = req.headers.get("Authorization", "")
    if not header.startswith("Bearer "):
        raise PermissionError("not signed in")
    try:
        token = fb_auth.verify_id_token(header[7:])
    except Exception:
        raise PermissionError("sign-in could not be verified")

    uid = token["uid"]
    snap = _db.collection("users").document(uid).get()
    if not snap.exists:
        raise PermissionError("no access")
    user = snap.to_dict()
    if user.get("active") is not True:
        raise PermissionError("no access")
    if user.get("role") == "owner":
        return uid
    if area and user.get("role") == "admin":
        have = (user.get("access") or {}).get(area, "none")
        if LEVELS.get(have, 0) >= LEVELS.get(level, 2):
            return uid
    raise PermissionError("owner access required")


def _member(req):
    """(uid, user record) for anyone signed in and active -- owner, admin or
    crew. For the few things every crew member may do (a receipt photo)."""
    header = req.headers.get("Authorization", "")
    if not header.startswith("Bearer "):
        raise PermissionError("not signed in")
    try:
        token = fb_auth.verify_id_token(header[7:])
    except Exception:
        raise PermissionError("sign-in could not be verified")
    snap = _db.collection("users").document(token["uid"]).get()
    user = snap.to_dict() if snap.exists else None
    if not user or user.get("active") is not True or user.get("role") not in ("owner", "admin", "crew"):
        raise PermissionError("no access")
    return token["uid"], user


CREW_PHOTOS_PER_DAY = 15


def _crew_photo_allowance(uid):
    """A crew member's receipt photos come out of the same daily Claude
    allowance as Jonah's estimates; each has a smaller one of their own, so a
    stuck camera button cannot use the day up."""
    day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    ref = _db.collection("claudeUsage").document(day)
    snap = ref.get()
    used = (((snap.to_dict() or {}).get("photosBy") or {}).get(uid, 0)) if snap.exists else 0
    if used >= CREW_PHOTOS_PER_DAY:
        raise RuntimeError("That's %d receipt photos today — the rest can wait for tomorrow" % CREW_PHOTOS_PER_DAY)
    ref.set({"photosBy": {uid: firestore.Increment(1)}}, merge=True)


def _check_and_count_usage(uid, cap_checked=False):
    """Daily call ceiling and spending ceiling. Refuses rather than quietly
    spending. cap_checked: the caller has just asked spend.over_cap itself
    (a ~30-read question), so it is not asked twice."""
    import spend
    why = None if cap_checked else spend.over_cap(_db)
    if why:
        raise RuntimeError(why)
    day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    ref = _db.collection("claudeUsage").document(day)
    snap = ref.get()
    used = (snap.to_dict() or {}).get("calls", 0) if snap.exists else 0
    if used >= DAILY_CALL_LIMIT:
        raise RuntimeError(
            "Daily limit reached (%d calls). This resets at midnight UTC."
            % DAILY_CALL_LIMIT
        )
    ref.set({"calls": firestore.Increment(1), "lastUid": uid}, merge=True)
    return day


def _record_spend(day, task, usage, model=MODEL):
    """Write what each call cost -- in cents, cache tokens included -- so
    spend is visible, not inferred (spend.py)."""
    import spend
    spend.record(_db, day, task, model, usage)


# ---------------------------------------------------------------- quickbooks
#
# The routing and the guards live here; what each one actually does is in
# quickbooks.py. Two of these are deliberately not owner-authenticated, and the
# reasons matter:
#
#   /qb/callback  is where Intuit sends the owner's browser back. A redirect
#                 cannot carry an Authorization header, so it is tied to the
#                 person who started it by a one-use state value instead.
#
#   /qb/keepalive is called by a scheduler, not a person. It is protected by a
#                 shared secret in a header, and it can only refresh a token --
#                 it cannot read a customer, raise an invoice, or disconnect.


def _quickbooks(request, path, headers):
    # Imported here rather than at the top so a problem in the QuickBooks half
    # -- a missing dependency, a bad deploy -- cannot stop the container
    # starting and take the Claude features down with it.
    import quickbooks as qb

    json_headers = {**headers, "Content-Type": "application/json"}

    if request.method == "OPTIONS":
        return ("", 204, headers)

    # The browser lands here from Intuit, so it answers with a page, not JSON.
    if path == "/qb/callback":
        try:
            html, status = qb.callback(request)
        except Exception as e:                          # noqa: BLE001
            print("quickbooks callback error:", e)
            html, status = ("<p>Something went wrong connecting QuickBooks.</p>", 500)
        return (html, status, {"Content-Type": "text/html; charset=utf-8"})

    if path == "/qb/keepalive":
        expected = os.environ.get("QB_KEEPALIVE_SECRET", "")
        given = request.headers.get("X-Keepalive-Secret", "")
        # A missing secret refuses rather than waves everything through: an
        # endpoint that stops being protected when a variable goes missing is
        # worse than one that stops working.
        # Compared in constant time, so the answer's timing gives nothing of
        # the secret away.
        if not expected or not hmac.compare_digest(given.encode(), expected.encode()):
            return (json.dumps({"error": "not allowed"}), 403, json_headers)
        try:
            return (json.dumps(qb.keepalive()), 200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("keepalive failed:", e)
            return (json.dumps({"error": str(e)}), 500, json_headers)

    # Everything else is from the app. Connecting and disconnecting are the
    # owner's alone; using the connection to send storms is Billing, which the
    # owner can give an admin.
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    billing = path in ("/qb/status", "/qb/customers", "/qb/items", "/qb/invoice",
                       "/qb/estimate", "/qb/estimate-status", "/qb/estimate-invoice", "/qb/invoice-status",
                       "/qb/invoice-remind", "/qb/invoices-now", "/qb/payments-now", "/qb/change-order",
                       "/qb/estimates-now", "/qb/invoice-take")
    # A customer's contact details, from the Customers tab: whoever may change Contacts.
    contacts = path in ("/qb/customer-save", "/qb/customers-now")
    # A snow estimate put on the Snow route by hand: whoever may change the Snow tab.
    snowyes = path == "/qb/snow-yes"
    try:
        uid = _caller(request, "billing", "change") if billing else             _caller(request, "contacts", "change") if contacts else             _caller(request, "snow", "change") if snowyes else _caller(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)

    body = request.get_json(silent=True) or {}
    try:
        if path == "/qb/connect-url":
            result = qb.connect_url(uid)
        elif path == "/qb/status":
            result = qb.status()
        elif path == "/qb/disconnect":
            result = qb.disconnect()
        elif path == "/qb/customers":
            result = qb.customers()
        elif path == "/qb/items":
            result = qb.items()
        elif path == "/qb/invoice":
            result = qb.create_invoice(body)
        elif path in ("/qb/estimate", "/qb/estimate-invoice") and qb._env("QB_ENV", "sandbox") != "production" \
                and not body.get("testOk"):
            # Intuit's TEST company is connected (Jonah, 13 Oct 2026: a real
            # bid went into it). Nothing goes there unless he typed TEST --
            # an older copy of the app on a phone cannot send one by mistake.
            return (json.dumps({"error": "QuickBooks is connected to Intuit's TEST company, not your real QuickBooks. "
                                         "Switch to your real company before sending bids.", "testCompany": True}),
                    412, json_headers)
        elif path == "/qb/estimate":
            result = qb.save_estimate(body)
        elif path == "/qb/estimate-status":
            result = qb.estimate_status(body)
        elif path == "/qb/estimate-invoice":
            result = qb.invoice_from_estimate(body)
        elif path == "/qb/invoice-status":
            result = qb.invoice_status(body)
        elif path == "/qb/invoice-remind":
            # A reminder emailed from QuickBooks (invoices.js Send reminder).
            who = (_db.collection("users").document(uid).get().to_dict() or {}).get("name") or ""
            result = qb.invoice_remind(body, who)
        elif path == "/qb/invoice-take":
            # "Make it the price" under a job's price (app.js): the job takes
            # its invoice now. Read from QuickBooks, written to the job only.
            who = (_db.collection("users").document(uid).get().to_dict() or {}).get("name") or ""
            with qb._holding_tokens():
                result = qb.invoice_take(body, who)
        elif path == "/qb/payments-now":
            # A payment just logged on a job (app.js): to QuickBooks now, not
            # at the next hourly look -- and QuickBooks' payments back onto it.
            jid = str(body.get("jobId") or "").strip()
            snap = _db.collection("jobs").document(jid).get() if jid else None
            if not snap or not snap.exists or (snap.to_dict() or {}).get("deletedAt"):
                raise RuntimeError("No such job")
            with qb._holding_tokens():
                jobs = qb.live_jobs({s.id: (s.to_dict() or {}) for s in _db.collection("jobs").select(qb.SWEEP_FIELDS).stream()})
                qb.sync_invoices(jobs)
                result = {"ok": True, "changed": qb.sync_payments({jid: snap.to_dict() or {}}, only=jid)}
        elif path == "/qb/change-order":
            # A signed change order's price onto the job's invoice (signatures.js, his tap).
            result = qb.add_change_order(body)
        elif path == "/qb/invoices-now":
            # The Invoices list brought up to date now, not at the next hourly look.
            jobs = qb.live_jobs({s.id: (s.to_dict() or {}) for s in _db.collection("jobs").select(qb.SWEEP_FIELDS).stream()})
            with qb._holding_tokens():
                news = qb.sync_invoices(jobs)
                # And jobs tied to a QuickBooks estimate or invoice filled from it now,
                # each line in QuickBooks' words.
                filled = qb.fill_imported(jobs)
                qb.keep_qb_words(jobs)
            _tell_owner(news)
            result = {"ok": True, "filled": filled}
        elif path == "/qb/estimates-now":
            # The Bids list looked at (app.js bidsFromQbNow): every estimate
            # still out asked about now, not at the next hourly look -- so a
            # bid just emailed from QuickBooks says Sent, and a yes is told.
            every = {s.id: (s.to_dict() or {}) for s in _db.collection("jobs").select(qb.SWEEP_FIELDS).stream()}
            jobs = qb.live_jobs(every)
            with qb._holding_tokens():
                # A bid whose estimate Jonah made in QuickBooks by hand is
                # joined to it first, so it says Sent too (link_hand_jobs).
                try:
                    qb.link_hand_jobs(jobs, bids_only=True, every=every)
                except qb.ReconnectNeeded:
                    raise
                except Exception as err:            # noqa: BLE001 -- the hourly look tries again
                    print("estimates-now: bids not joined to their estimates:", err)
                news = qb.check_estimates(jobs, [])
                # And an estimate said yes to in QuickBooks itself becomes its
                # job now too, not at the next hourly look -- which runs 7 am
                # to 7 pm only (22 Oct 2026: a bid accepted at 9 pm waited
                # until morning to be a job). The same import as the sweep's, handed
                # every job, deleted ones too (import_accepted: a deleted
                # job's estimate never comes back as a new job).
                try:
                    news.extend(qb.import_accepted(every) or [])
                except Exception as err:            # noqa: BLE001 -- the hourly look tries again
                    print("estimates-now: accepted estimates not brought in:", err)
            _tell_owner(news)
            result = {"ok": True, "news": len(news)}
        elif path == "/qb/snow-yes":
            # "They said yes" on a snow quote (customers.js): a snow estimate
            # the customer accepted some other way, on the Snow route now --
            # one stop per property. QuickBooks is only read.
            who = (_db.collection("users").document(uid).get().to_dict() or {}).get("name") or ""
            with qb._holding_tokens():
                result = qb.snow_yes(body, who)
        elif path == "/qb/customer-save":
            # A customer's details changed in Job Hub (customers.js): into
            # QuickBooks now. {id, fields, was, force}
            import customers
            with qb._holding_tokens():
                result = customers.save(body.get("id"), body.get("fields") or {}, body.get("was") or {},
                                        force=body.get("force") is True)
        elif path == "/qb/customers-now":
            # The customer list brought up to date now, not at the next
            # hourly look -- only once the owner has switched it on.
            import customers
            with qb._holding_tokens():
                result = {"ok": True, "result": customers.sync()}
        else:
            return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    except PermissionError as e:
        # QuickBooks itself refused -- the connection needs remaking.
        return (json.dumps({"error": str(e), "reconnect": True}), 409, json_headers)
    except Exception as e:                              # noqa: BLE001
        print("quickbooks %s failed: %s" % (path, e))
        return (json.dumps({"error": str(e)}), 502, json_headers)

    return (json.dumps(result), 200, json_headers)


def origin_blocked(request):
    origin = request.headers.get("Origin", "")
    return bool(origin) and origin not in ALLOWED_ORIGINS


# ---------------------------------------------------------------- summaries
#
#   /digest/run      called by Cloud Scheduler three times a day. Proven to be
#                    the scheduler by a Google-signed identity token for this
#                    service's own account -- no shared secret to keep.
#   /digest/preview  the owner, from the app: see a summary now, or have one
#                    sent to themselves to check it arrives.


def _from_scheduler(request):
    from google.auth.transport.requests import Request
    from google.oauth2 import id_token
    import digest
    header = request.headers.get("Authorization", "")
    if not header.startswith("Bearer "):
        return False
    try:
        claims = id_token.verify_oauth2_token(header[7:], Request(), audience="https://" + request.host)
    except Exception as e:                              # noqa: BLE001
        print("digest: scheduler token refused:", e)
        return False
    return claims.get("email") == digest._service_account_email() and claims.get("email_verified")


def _digest(request, path, headers):
    import digest
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    body = request.get_json(silent=True) or {}
    slot = body.get("slot") or request.args.get("slot") or "morning"

    # The PUBLIC half of the notification key, which a phone needs in order to
    # sign up. Worked out from the private key in Secret Manager rather than
    # copied anywhere by hand, so the two can never disagree.
    if path == "/digest/pushkey":
        import base64
        from cryptography.hazmat.primitives.serialization import (Encoding, PublicFormat,
                                                                  load_der_private_key)
        key = os.environ.get("VAPID_PRIVATE", "").strip()
        if not key:
            return (json.dumps({"error": "phone notifications are not set up yet"}), 503, json_headers)
        der = base64.urlsafe_b64decode(key + "=" * (-len(key) % 4))
        pub = load_der_private_key(der, None).public_key().public_bytes(
            Encoding.X962, PublicFormat.UncompressedPoint)
        return (json.dumps({"key": base64.urlsafe_b64encode(pub).rstrip(b"=").decode()}), 200, json_headers)

    # Calendar reminders, every five minutes, from Cloud Scheduler only.
    if path == "/digest/reminders":
        if not _from_scheduler(request):
            return (json.dumps({"error": "not allowed"}), 403, json_headers)
        try:
            import reminders
            return (json.dumps({"sent": reminders.run(client_fn=_claude)}), 200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("reminders run failed:", e)
            return (json.dumps({"error": str(e)}), 500, json_headers)

    if path == "/digest/run":
        if not _from_scheduler(request):
            return (json.dumps({"error": "not allowed"}), 403, json_headers)
        # The summary FIRST, on time (it used to wait behind the clean-up
        # below, photo by photo).
        try:
            report, failed = digest.run(slot), None
        except Exception as e:                          # noqa: BLE001
            print("digest run failed:", e)
            report, failed = None, str(e)
        # Then, once a day after the morning summary: finished cards done
        # more than a week ago are deleted (tidy.py), and jobs in Recently
        # deleted over 30 days, with their photos. Whatever happens there,
        # the summary has gone.
        tidied = None
        if slot == "morning":
            try:
                import tidy
                tidied = tidy.run()
            except Exception as e:                      # noqa: BLE001
                print("tidy run failed:", e)
            try:
                import tidy
                tidy.purge_jobs()
            except Exception as e:                      # noqa: BLE001
                print("tidy: deleted jobs not cleared:", e)
            try:
                import digest as dg_
                import endofday
                endofday.archive(_db, dg_._people())
            except Exception as e:                      # noqa: BLE001
                print("endofday: reports not put away:", e)
        # Friday evening (or the next evening, when Friday's was missed or
        # left some): Jonah's notes on receipts, gone through by Claude and
        # done (receiptnotes.py), then one push to say so.
        noted = None
        if slot == "evening":
            try:
                import receiptnotes
                if receiptnotes.due(_db):
                    noted = receiptnotes.go_through(_claude())
                    receiptnotes.tell_owner(noted)
            except Exception as e:                      # noqa: BLE001
                print("receipt notes not gone through:", e)
        # Every evening, after the summary: each job worked today gets its
        # daily log (joblog.py) -- hours, ticks, photos and notes in code,
        # Claude only for notes to read.
        logged = None
        if slot == "evening":
            try:
                import joblog
                logged = joblog.evening(_claude())
            except Exception as e:                      # noqa: BLE001
                print("daily logs not written:", e)
            # Then a job finished lately, with logs or notes to read, gets
            # Claude's lessons for next time -- once (lessons.py).
            try:
                import lessons
                lessons.after_finish(_claude())
            except Exception as e:                      # noqa: BLE001
                print("lessons not written:", e)
        elif slot == "morning":
            # Yesterday's again, for what came in after the evening run
            # (Claude only where there is something new to read).
            try:
                import joblog
                logged = joblog.catch_up(_claude())
            except Exception as e:                      # noqa: BLE001
                print("yesterday's logs not caught up:", e)
            # The to-dos he set for Claude, with his notes, done before he is
            # up (cards.py). Its own limit on time: the run has more to do.
            try:
                import cards
                cards.tell_tonight(cards.run(_claude(), tonight=True, deadline=time.monotonic() + TONIGHT_BUDGET))
            except Exception as e:                      # noqa: BLE001
                print("tonight's cards not worked:", e)
            # Mondays in an outreach window: the week's season emails, in his
            # Drafts; the 1st: what he changed in them (seasonmail.py).
            try:
                import seasonmail
                seasonmail.run(_claude(), deadline=time.monotonic() + SEASON_BUDGET)
            except Exception as e:                      # noqa: BLE001
                print("season emails not written:", e)
        # Morning and evening, after the summary: the posting schedule's next
        # days filled (social.py -- Claude only for words not yet written),
        # and in the evening his phone told what goes up tomorrow.
        planned = None
        if slot in ("morning", "evening"):
            try:
                import social
                planned = social.plan(_claude())
            except Exception as e:                      # noqa: BLE001
                print("social posts not planned:", e)
            # On its own: the planning failing (Claude down) must not keep
            # him from hearing what already goes up tomorrow.
            if slot == "evening":
                try:
                    import social
                    social.tell_tomorrow()
                except Exception as e:                  # noqa: BLE001
                    print("tomorrow's posts not told:", e)
        if failed is not None:
            return (json.dumps({"error": failed}), 500, json_headers)
        return (json.dumps({"slot": slot, "report": report, "tidied": tidied, "notes": noted,
                            "logs": logged, "social": planned}), 200, json_headers)

    if path == "/digest/site-check":
        # The daily website check, now (searchwatch.py). The owner only.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        try:
            import searchwatch
            r = searchwatch.check(_db)
            return (json.dumps({k: r[k] for k in ("at", "site", "google", "counts", "issues", "fresh")}), 200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("site check failed:", e)
            return (json.dumps({"error": str(e)[:300]}), 500, json_headers)

    if path in ("/digest/seo-report", "/digest/seo-idea"):
        # The website's weekly report (seoweekly.py), the owner only: worked
        # out now (and emailed only when asked: send), or one of its ideas
        # put on the wish board for the night run (Have Claude do it).
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        import seoweekly
        try:
            if path == "/digest/seo-idea":
                me = (_db.collection("users").document(uid).get().to_dict() or {}).get("name") or "Jonah"
                r = seoweekly.idea_card(_db, str(body.get("week") or ""), str(body.get("id") or ""), me)
                return (json.dumps(r), 400 if r.get("error") else 200, json_headers)
            rep = seoweekly.build(_db)
            if body.get("send"):
                seoweekly.send_email(rep)
            return (json.dumps({"week": rep["week"], "headline": seoweekly.headline(rep),
                                "ideas": len(rep.get("ideas") or []),
                                "analytics": "off" if (rep.get("analytics") or {}).get("error") else "on"}),
                    200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("website report failed:", e)
            return (json.dumps({"error": str(e)[:300]}), 500, json_headers)

    if path == "/digest/seo-trends":
        # The website's trends (seotrends.py), the owner only: days of the
        # week, hours, phone or computer and month by month, worked out now
        # (Media → Website → Trends). Otherwise once a month by itself.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        import seotrends
        try:
            rep = seotrends.build(_db)
            return (json.dumps({"window": rep["window"],
                                "analytics": "off" if (rep.get("analytics") or {}).get("error") else "on"}),
                    200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("website trends failed:", e)
            return (json.dumps({"error": str(e)[:300]}), 500, json_headers)

    if path in ("/digest/ads-check", "/digest/ads-sync", "/digest/ads-lead"):
        # His Google ad, read only (googleads.py), the owner only: a look at
        # what Google gives back (check), the hourly read now (sync), or one
        # caller from before made a Job Hub lead (his Add to Leads).
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        import googleads
        try:
            if path == "/digest/ads-sync":
                r = googleads.sync(_db)
            elif path == "/digest/ads-lead":
                r = googleads.add_by_hand(_db, str(body.get("id") or ""))
            else:
                r = googleads.check(_db, body.get("query"))
            return (json.dumps(r), 400 if r.get("error") and path == "/digest/ads-lead" else 200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("google ads failed:", e)
            return (json.dumps({"error": str(e)[:300]}), 500, json_headers)

    if path == "/digest/preview":
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        try:
            report = digest.run(slot, only_uid=uid, dry=not body.get("send"))
            return (json.dumps({"slot": slot, "report": report}), 200, json_headers)
        except Exception as e:                          # noqa: BLE001
            print("digest preview failed:", e)
            return (json.dumps({"error": str(e)}), 500, json_headers)

    return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)


# ---------------------------------------------------------------- board cards
#
# Claude working the cards it can do by itself (cards.py). The hourly run comes
# from Cloud Scheduler only; "Ask Claude now" on one card comes from the owner.


def _cards(request, path, headers):
    import cards
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path == "/cards/run":
        if not _from_scheduler(request):
            return (json.dumps({"error": "not allowed"}), 403, json_headers)
        only = None
        # Only the morning and evening calls work cards, and only while card
        # runs are switched on; the others just do the QuickBooks check below.
        if not _card_hour():
            only = "skip"
    elif path == "/cards/now":
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request)            # the owner only: it spends Claude credit
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        body = request.get_json(silent=True) or {}
        board_id, card_id = str(body.get("boardId") or ""), str(body.get("cardId") or "")
        if not board_id or not card_id:
            return (json.dumps({"error": "which card?"}), 400, json_headers)
        only = (board_id, card_id)
    else:
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    # The hourly run asks QuickBooks about estimates out with customers and
    # invoices not yet paid off (quickbooks.sweep): a "yes" or a payment
    # reaches the job, and Jonah's phone, without him looking. That comes
    # FIRST -- it is the part that matters every hour; Claude's cards (slow:
    # a web search each) only get the time left. The request has RUN_BUDGET
    # seconds in all: past it nothing new is started, so it ends well inside
    # Cloud Run's limit instead of being cut off half way.
    deadline = time.monotonic() + RUN_BUDGET
    if only is None or only == "skip":
        try:
            _tell_owner(qb_sweep_news(deadline))
        except Exception as e:                      # noqa: BLE001
            print("quickbooks sweep failed:", e)
        # The follow-up plan (followup.py auto): email steps that are due
        # sent, "mark it lost?" cards, thank-yous for jobs paid off. After
        # QuickBooks (an answer there takes a bid off the plan, and a payment
        # there is what a thank-you waits for). The bids' emails are Claude's
        # writing, inside the same spending limits as everything Claude does;
        # the thank-you is plain code and goes whatever the day's spend.
        try:
            import spend
            import followup
            why = spend.over_cap(_db)
            if why:
                print("followups: no Claude-written emails this run --", why)
            if time.monotonic() < deadline:
                client = None
                if not why:
                    try:
                        client = _claude()
                    except Exception as e:          # noqa: BLE001
                        print("followups: Claude not reachable --", e)
                day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
                # Each of the three on its own: one that broke used to take
                # the ones after it with it for the hour.
                try:
                    _tell_owner(followup.auto(client, deadline,
                                              lambda usage: _record_spend(day, "followup", usage, followup.MODEL),
                                              claude=client is not None))
                except Exception as e:              # noqa: BLE001
                    print("followups failed:", e)
                # New leads in the inbox (leads.py): a Lead in Customers and a
                # reply in his Gmail Drafts, the same hour they wrote. Claude
                # reads only the strangers plain code could not pass over.
                if time.monotonic() < deadline:
                    try:
                        import leads
                        _tell_owner(leads.run(client, deadline,
                                              lambda usage: _record_spend(day, "leads", usage, leads.MODEL)))
                    except Exception as e:          # noqa: BLE001
                        print("leads failed:", e)
                # Customers writing in about a booked or under-way job
                # (inboxdesk.py): onto Home's Waiting on you. Plain code.
                if time.monotonic() < deadline:
                    try:
                        import inboxdesk
                        _tell_owner(inboxdesk.run(deadline))
                    except Exception as e:          # noqa: BLE001
                        print("inbox desk failed:", e)
                # Google reviews with no reply yet (gbpreviews.py): a reply
                # written for each, onto the Media tab, one buzz for new ones.
                # Claude writes the replies to reviews with words, inside the
                # same spending limit (client None = plain code writes them).
                if time.monotonic() < deadline:
                    try:
                        import gbpreviews
                        gbpreviews.check(client=client, deadline=deadline,
                                         spent=lambda usage: _record_spend(day, "reviews", usage, gbpreviews.MODEL))
                    except Exception as e:          # noqa: BLE001
                        print("google reviews failed:", e)
        except Exception as e:                      # noqa: BLE001
            print("followups failed:", e)
    failed, report = None, [{"skipped": "not a card run (switched off, or not one of the card hours)"}]
    try:
        if only is None and time.monotonic() > deadline:
            report = [{"skipped": "out of time after the QuickBooks look -- the next card run takes them"}]
        elif only != "skip":
            report = cards.run(_claude(), only)
    except Exception as e:                          # noqa: BLE001
        print("cards run failed:", e)
        failed = str(e)
    if failed is not None:
        return (json.dumps({"error": failed}), 500, json_headers)
    return (json.dumps({"report": report}), 200, json_headers)


def _card_hour():
    """Whether this scheduler call is one of the day's card runs."""
    from zoneinfo import ZoneInfo
    try:
        snap = _db.collection("settings").document("claude").get()
        conf = (snap.to_dict() or {}) if snap.exists else {}
    except Exception as e:                          # noqa: BLE001
        print("cards: could not read the card settings:", e)
        return False
    # Off unless switched on: spending Claude credit is the thing to ask for.
    if conf.get("cardRuns") is not True:
        return False
    hours = CARD_HOURS
    got = conf.get("cardHours")
    if isinstance(got, list) and got and all(isinstance(h, int) and 0 <= h <= 23 for h in got):
        hours = tuple(got)
    return datetime.datetime.now(ZoneInfo("America/Chicago")).hour in hours


def qb_sweep_news(deadline=None):
    import quickbooks
    return quickbooks.sweep(deadline)


def _money(v):
    try:
        return "${:,.2f}".format(float(v))
    except (TypeError, ValueError):
        return ""


def _tell_owner(news):
    """One phone notification per thing that happened in QuickBooks."""
    if not news:
        return
    import digest
    owners = [s.id for s in digest._db().collection("users").where("role", "==", "owner").stream()]
    for n in news:
        num = (" #" + str(n["docNumber"])) if n.get("docNumber") else ""
        if n["kind"] == "estimate":
            title = {"Accepted": "✅ Estimate accepted", "Rejected": "Estimate turned down",
                     "Closed": "Estimate made into an invoice"}.get(n["status"], "Estimate " + str(n["status"]).lower())
            body = "%s — estimate%s %s" % (n["name"], num, _money(n.get("total")))
            if n["status"] == "Accepted":
                # Booked by the owner's device (sync.js bookIfAccepted).
                body += ". It's booked as a job — make the invoice from the job."
            elif n.get("accepted"):
                # Accepted and invoiced in QuickBooks between two looks.
                title = "✅ Estimate accepted — and invoiced in QuickBooks"
                body += ". It's booked as a job."
        elif n["kind"] == "notBrought":
            # quickbooks.import_accepted could not make or link its job.
            title = "📥 Estimate accepted in QuickBooks"
            why = ("%d jobs here have that number, so it wasn't linked to one" % n.get("count", 2)
                   if n.get("why") == "several" else "its job couldn't be made here")
            body = "%s accepted estimate%s %s — %s. Book it by hand." % (n["name"], num, _money(n.get("total")), why)
        elif n["kind"] == "copy":
            # quickbooks.import_accepted: a copy of an estimate already a job here.
            title = "📥 Estimate accepted again in QuickBooks"
            body = "%s accepted estimate%s %s — the same as #%s, already their job here, so no second job was made." % (
                n["name"], num, _money(n.get("total")), n.get("sameAs") or "?")
        elif n["kind"] == "imported":
            # An estimate made in QuickBooks itself (quickbooks.import_accepted).
            title = "📥 New job from QuickBooks"
            body = "%s accepted estimate%s %s. It's on the Jobs board." % (n["name"], num, _money(n.get("total")))
        elif n["kind"] in ("snowAdded", "snowLinked"):
            # A snow contract accepted in QuickBooks (quickbooks.snow_account).
            title = "❄ Snow contract accepted"
            places = int(n.get("places") or 1)
            if places > 1:
                # One estimate for several properties: one stop each (snow_account).
                body = "%s accepted estimate%s — %d properties, each its own stop on the Snow route." % (n["name"], num, places)
            else:
                body = ("%s accepted estimate%s — added to the Snow route." if n["kind"] == "snowAdded"
                        else "%s accepted estimate%s — joined to their Snow account (your prices kept).") % (n["name"], num)
        elif n["kind"] == "followup":
            # The follow-up plan (followup.auto): its own words.
            title, body = n["title"], n["body"]
        elif n["kind"] == "linked":
            title = "✅ Estimate accepted"
            body = "%s accepted estimate%s %s in QuickBooks — linked to their job here." % (n["name"], num, _money(n.get("total")))
        else:
            title = "💵 Payment received"
            body = "%s paid %s on invoice%s — %s still owed" % (n["name"], _money(n.get("paid")), num, _money(n.get("balance")))
        for uid in owners:
            try:
                digest.send_push(uid, {"push": {"title": title, "body": body}}, tag="qb-" + str(n["jobId"]))
            except Exception as e:                  # noqa: BLE001
                print("quickbooks sweep: push failed:", e)


# ---------------------------------------------------------------- receipts
#
# Receipts read out of the owner's email (receipts.py). The half-hourly look
# comes from Cloud Scheduler only; "Check email now" comes from the owner, or
# an admin who may change jobs (sorting receipts writes into jobs).


def _receipts(request, path, headers):
    import receipts
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path == "/receipts/run":
        if not _from_scheduler(request):
            return (json.dumps({"error": "not allowed"}), 403, json_headers)
        manual = False
    elif path == "/receipts/now":
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request, "jobs", "change")
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        manual = True
    elif path == "/receipts/photo":
        # A paper receipt photographed in the app. Anyone on the crew may send
        # one (Jonah, 6 Oct 2026); it lands in Receipts, and the reply tells
        # them what was read -- they never see the list itself. The job (or
        # vehicle) it is sent for is checked in receipts.from_photo
        # (_sent_for): it must exist, else the receipt waits for Jonah.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        body = request.get_json(silent=True) or {}
        # A photo the phone could not get read after its tries, or Claude
        # turned away: KEPT, unread, so it is never lost (receiptphotos.py).
        # No Claude call, so none of the Claude limits below.
        if body.get("keep"):
            try:
                uid, user = _member(request)
            except PermissionError as e:
                return (json.dumps({"error": str(e)}), 401, json_headers)
            import receiptphotos
            try:
                out = receiptphotos.keep_unread(_db, body, uid, user.get("name") or user.get("email") or "someone",
                                                user.get("role") == "owner")
            except Exception as e:                  # noqa: BLE001
                print("receipt photo not kept:", e)
                return (json.dumps({"error": "The photo couldn't be kept. Try again."}), 502, json_headers)
            return (json.dumps(out), 400 if out.get("error") else 200, json_headers)
        try:
            uid, user = _member(request)
            # The spending limit first: a photo refused for it must not use up
            # one of the crew member's photos for the day.
            import spend
            why = spend.over_cap(_db)
            if why:
                raise RuntimeError(why)
            if user.get("role") == "crew":
                _crew_photo_allowance(uid)
            day = _check_and_count_usage(uid, cap_checked=True)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        except RuntimeError as e:
            return (json.dumps({"error": str(e)}), 429, json_headers)
        try:
            result, usage = receipts.from_photo(_claude(), body, uid,
                                                user.get("name") or user.get("email") or "someone",
                                                user.get("role") == "owner")
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("receipt photo failed:", e)
            return (json.dumps({"error": "The receipt could not be read. Try again."}), 502, json_headers)
        if usage is not None:
            _record_spend(day, "receiptphoto", usage, receipts.MODEL)
        return (json.dumps(result), 400 if result.get("error") else 200, json_headers)
    elif path == "/receipts/read-again":
        # "📖 Read it again" on a receipt still to sort that was read wrong
        # (receipts.read_again): one Claude read, inside the day's limits.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request, "jobs", "change")
            day = _check_and_count_usage(uid)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        except RuntimeError as e:
            return (json.dumps({"error": str(e)}), 429, json_headers)
        rid = str((request.get_json(silent=True) or {}).get("id") or "").strip()
        if not rid:
            return (json.dumps({"error": "Which receipt?"}), 400, json_headers)
        try:
            result, usage = receipts.read_again(_claude(), _db, rid)
        except receipts.NeedsPermission:
            return (json.dumps({"error": "Reading email is not switched on."}), 403, json_headers)
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("receipt read-again failed:", e)
            return (json.dumps({"error": "It could not be read again. Try once more."}), 502, json_headers)
        if usage is not None:
            _record_spend(day, "receipts", usage, receipts.MODEL)
        return (json.dumps(result), 400 if result.get("error") else 200, json_headers)
    elif path == "/receipts/notes-now":
        # "Go through them now" on the Receipts tab: the Friday pass over the
        # notes on receipts (receiptnotes.py), at once. It sorts receipts, so
        # whoever may sort them (jobs change); its calls count to the day's.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request, "jobs", "change")
            _check_and_count_usage(uid)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        except RuntimeError as e:
            return (json.dumps({"error": str(e)}), 429, json_headers)
        import receiptnotes
        try:
            out = receiptnotes.go_through(_claude(), by="now", budget=receiptnotes.BUDGET_NOW_S)
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("receipt notes failed:", e)
            return (json.dumps({"error": "The notes could not be gone through. Try once more."}), 502, json_headers)
        return (json.dumps(out), 400 if out.get("error") else 200, json_headers)
    elif path == "/receipts/qb-send":
        # A receipt photo sent to QuickBooks again (receipts.forward_to_qb) --
        # one whose send failed, or sent before the address was set.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            send_uid = _caller(request, "jobs", "change")
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        body = request.get_json(silent=True) or {}
        rid = str(body.get("id") or "").strip()
        if not rid or not _db.collection("receipts").document(rid).get().exists:
            return (json.dumps({"error": "Which receipt?"}), 400, json_headers)
        r = _db.collection("receipts").document(rid).get().to_dict() or {}
        how = str(body.get("how") or "")
        # From "Not in QuickBooks yet": he put it in QuickBooks himself, or a
        # photo Claude turned away is a receipt after all (receiptphotos.mark).
        if how in ("byHand", "anyway"):
            import receiptphotos
            out = receiptphotos.mark(_db, rid, how, send_uid)
            if out.get("error"):
                return (json.dumps(out), 400 if how == "byHand" else 502, json_headers)
            return (json.dumps(out), 200 if out.get("ok") else 502, json_headers)
        # A photo goes as its picture; a receipt from email as that email.
        # Never twice, never a Personal one (receiptphotos.should_send).
        if r.get("photoPath") or r.get("source") == "photo":
            if (r.get("qbForward") or {}).get("ok"):
                return (json.dumps(dict(r["qbForward"], already=True)), 200, json_headers)
            if receipts._not_for_qb(r):
                return (json.dumps({"error": "It's filed as Personal (or isn't a receipt) — never sent to QuickBooks"}),
                        400, json_headers)
            out = receipts.forward_to_qb(_db, rid, by_hand=True)
        else:
            out = receipts.forward_one(_db, rid)
        return (json.dumps(out), 200 if out.get("ok") else 502, json_headers)
    elif path == "/receipts/read-photo":
        # "📖 Read it again" on a receipt photo kept unread
        # (receiptphotos.read_kept): one Claude read, inside the day's limits.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request, "jobs", "change")
            day = _check_and_count_usage(uid)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        except RuntimeError as e:
            return (json.dumps({"error": str(e)}), 429, json_headers)
        rid = str((request.get_json(silent=True) or {}).get("id") or "").strip()
        if not re.match(r"^rc[a-z0-9]{6,40}$", rid):
            return (json.dumps({"error": "Which receipt?"}), 400, json_headers)
        import receiptphotos
        try:
            out, usage = receiptphotos.read_kept(_claude(), _db, rid)
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("receipt photo read again failed:", e)
            return (json.dumps({"error": "The photo could not be read. Try again."}), 502, json_headers)
        if usage is not None:
            _record_spend(day, "receiptphoto", usage, receipts.MODEL)
        return (json.dumps(out), 400 if out.get("error") else 200, json_headers)
    elif path in ("/receipts/qb-photos-check", "/receipts/photos-delete"):
        # The end of a season (Receipts → Season cleanup): which photos
        # QuickBooks has, then those photos deleted from Job Hub's storage --
        # the owner's alone (receiptphotos.qb_check, delete_photos).
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        body = request.get_json(silent=True) or {}
        import receiptphotos
        try:
            if path == "/receipts/qb-photos-check":
                year = str(body.get("year") or "").strip()
                out = receiptphotos.qb_check(_db, year if re.match(r"^\d{4}$", year) else None)
            else:
                out = receiptphotos.delete_photos(_db, body.get("ids") or [], uid, bool(body.get("personal")))
        except PermissionError as e:                # quickbooks.ReconnectNeeded
            return (json.dumps({"error": str(e), "reconnect": True}), 401, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("receipt photos season step failed:", e)
            return (json.dumps({"error": "QuickBooks couldn't be asked just now. Try again."}), 502, json_headers)
        return (json.dumps(out), 200, json_headers)
    elif path == "/books/audit-now":
        # Money -> Books check -> "Check the books now": the quarter so far
        # (booksaudit.py). The owner's alone; one Claude call, counted.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            uid = _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        import booksaudit
        import spend
        if spend.over_cap(_db):
            return (json.dumps({"error": "Today's Claude spending limit is reached — try again tomorrow."}), 429, json_headers)
        try:
            body = request.get_json(silent=True) or {}
            rec, usage = booksaudit.run_now(_db, _claude(), booksaudit.dg._now(), uid,
                                            "year" if body.get("span") == "year" else "quarter", str(body.get("again") or ""))
        except Exception as e:                      # noqa: BLE001
            print("books check failed:", e)
            return (json.dumps({"error": "The books couldn't be checked just now. Try again."}), 502, json_headers)
        if usage is not None:
            _record_spend(spend.today(), "booksaudit", usage, booksaudit.rc.MODEL)
        return (json.dumps({"id": rec["id"], "items": len(rec.get("items") or []),
                            "error": rec.get("error") or rec.get("lastError")}), 200, json_headers)
    elif path == "/receipts/qb-forward-recent":
        # "Send the ones from the last 14 days now" (Receipts tab): the email
        # receipts not yet sent to QuickBooks. The owner's alone -- it sends
        # mail from his account. One at a time with the read (same lock), so
        # the two never send the same email.
        if origin_blocked(request):
            return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
        try:
            _caller(request)
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        if not receipts._claim(_db):
            return (json.dumps({"busy": True}), 200, json_headers)
        try:
            out = receipts.forward_emails(_db, days=receipts.FORWARD_DAYS)
        except Exception as e:                      # noqa: BLE001
            print("receipts forward failed:", e)
            return (json.dumps({"error": str(e)[:200]}), 500, json_headers)
        finally:
            _db.collection("settings").document("receipts").set({"runningSince": None}, merge=True)
        return (json.dumps(out), 200, json_headers)
    else:
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    try:
        report = receipts.run(_claude(), manual)
    except Exception as e:                          # noqa: BLE001
        print("receipts run failed:", e)
        return (json.dumps({"error": str(e)}), 500, json_headers)
    # Each subcontractor's invoices, for their visit counts (subvisits.py):
    # plain code, no Claude, on the same half-hourly run.
    try:
        import subvisits
        report["subVisits"] = subvisits.scan(_db)
    except Exception as e:                          # noqa: BLE001
        print("subcontractor visits not read:", e)
    return (json.dumps({"report": report}), 200, json_headers)


# ------------------------------------------------------- notes from the crew
#
# A crew member's phone, just after saving a note (crewnotes.js): "tell him
# now". Anyone on the crew may ask; it only sends the notes not yet told,
# which the five-minute reminders run would send anyway.


def _notes(request, path, headers):
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path == "/notes/sort":
        return _notes_sort(request, json_headers)
    if path != "/notes/ping":
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        _member(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    import reminders
    import endofday
    try:
        # An end-of-day report (eod.js) asks the same way: whatever is waiting
        # to be told, of either, goes now.
        sent = len(reminders.crew_notes(_db))
        try:
            sent += len(endofday.tell_owner(_db))
        except Exception as e:                      # noqa: BLE001 -- the notes were still told
            print("end-of-day ping failed:", e)
        return (json.dumps({"sent": sent}), 200, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("notes ping failed:", e)
        return (json.dumps({"error": "not sent yet — it goes within five minutes"}), 502, json_headers)


# Where the notes jotted on Home go (notesort.py; Jonah, 30 Nov 2026: "i
# want claude to be learning from the tasks i quick write on the home page so
# it can be sorting them"). Whoever has the note box -- the owner, or an admin
# who may change boards -- for the notes on their own inbox. One call for up
# to eight notes, inside the day's limits.


def _notes_sort(request, json_headers):
    import notesort
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid, user = _member(request)
        role = user.get("role")
        have = (user.get("access") or {}).get("boards", "none")
        if role != "owner" and not (role == "admin" and LEVELS.get(have, 0) >= LEVELS["change"]):
            raise PermissionError("no access")
        day = _check_and_count_usage(uid)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    try:
        result, usage = notesort.sort(_claude(), _db, uid, user, request.get_json(silent=True) or {})
    except notesort.Refused as e:
        return (json.dumps({"error": str(e)}), 400, json_headers)
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("note sort failed:", e)
        return (json.dumps({"error": "Claude couldn't read the notes just now"}), 502, json_headers)
    if usage is not None:
        _record_spend(day, "notesort", usage, notesort.MODEL)
    return (json.dumps(result), 200, json_headers)


# ------------------------------------------------------------ signed papers
#
# "Email a copy" of a signed change order or sign-off (signatures.js): whoever
# may change jobs, on their tap -- never by itself.


def _docs(request, path, headers):
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path != "/docs/email":
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request, "jobs", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    import jobdocs
    body = request.get_json(silent=True) or {}
    try:
        who = (_db.collection("users").document(uid).get().to_dict() or {}).get("name") or ""
        return (json.dumps(jobdocs.email_copy(_db, str(body.get("docId") or ""), who)), 200, json_headers)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 400, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("docs email failed:", e)
        return (json.dumps({"error": "Not sent — try again in a minute"}), 502, json_headers)


# ---------------------------------------------------------- subcontractors
#
# "Check their email now" on the Subcontractors section: the owner's alone,
# like the section. {full: true} reads the whole year again.


def _subs(request, path, headers):
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path != "/subs/scan":
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        _caller(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    import receipts
    import subvisits
    body = request.get_json(silent=True) or {}
    try:
        report = subvisits.scan(_db, full=bool(body.get("full")))
    except receipts.NeedsPermission:
        return (json.dumps({"error": "Reading email is not switched on"}), 403, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("subs scan failed:", e)
        return (json.dumps({"error": "Their email could not be read just now"}), 502, json_headers)
    # And their clients' invoices and payments, and what was paid to them,
    # from QuickBooks now (subclients.py) -- not at the next hourly look. The
    # email's news stands if QuickBooks can't be asked just now.
    try:
        import quickbooks as qb
        import subclients
        with qb._holding_tokens():
            report["clients"] = subclients.sync(_db)
    except Exception as e:                          # noqa: BLE001
        print("subs clients not read:", e)
        report["clientsError"] = "QuickBooks could not be asked just now"
    return (json.dumps({"report": report}), 200, json_headers)


# ---------------------------------------------------------------- follow-ups
#
# "Write the email" on a bid waiting for an answer (followup.py). The app says
# which job; the job, and the address the draft goes to, are read here. It
# writes into nothing but the owner's Drafts, so it is for whoever may change
# jobs -- the same as the scope of work -- and counts against the daily cap.


def _followup(request, path, headers):
    # The same guard writes the plant-care email (care.py): a draft in the
    # owner's Gmail from one job, for whoever may change jobs, counted. And a
    # finished job's social posts (posts.py), kept for the posting schedule.
    import care
    import followup
    import posts
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/followup/draft", "/care/draft", "/posts/draft", "/followup/thanks"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    # "Send it now" on a finished job: the thank-you goes from the owner's
    # Gmail to the customer, so it is for whoever may send bills -- and no
    # Claude is asked (plain code writes it), so nothing is counted.
    thanks = path == "/followup/thanks"
    try:
        uid = _caller(request, "billing", "change") if thanks else _caller(request, "jobs", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    body = request.get_json(silent=True) or {}
    job_id = str(body.get("jobId") or "")
    if not job_id or "/" in job_id:
        return (json.dumps({"error": "which job?"}), 400, json_headers)
    if thanks:
        try:
            result = followup.thanks_now(job_id, uid)
        except Exception as e:                      # noqa: BLE001
            print("thank-you send failed:", e)
            return (json.dumps({"error": "The thank-you could not be sent. Try again."}), 502, json_headers)
        return (json.dumps(result), 400 if result.get("error") else 200, json_headers)
    try:
        day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    task = "care" if path == "/care/draft" else "posts" if path == "/posts/draft" else "followup"
    try:
        if task == "care":
            result, usage = care.draft(_claude(), job_id, auto=body.get("auto") is True)
        elif task == "posts":
            result, usage = posts.draft(_claude(), job_id, auto=body.get("auto") is True)
        else:
            result, usage = followup.draft(_claude(), job_id)
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("%s draft failed: %s" % (task, e))
        return (json.dumps({"error": ("The posts" if task == "posts" else "The email") + " could not be written. Try again."}),
                502, json_headers)
    if usage is not None:
        _record_spend(day, task, usage, care.MODEL if task == "care" else posts.MODEL if task == "posts" else followup.MODEL)
    return (json.dumps(result), 400 if result.get("error") else 200, json_headers)


# ---------------------------------------------------------------- inbox desk
#
# "✍️ Draft a reply" on a customer's email in Needs you, or on a lead from
# email (inboxdesk.py): Claude writes it in his voice into his Gmail Drafts,
# never sent. His inbox: the owner's only. Counted under the cap.


def _inbox(request, path, headers):
    import inboxdesk
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/inbox/draft", "/inbox/form-threads"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    if path == "/inbox/form-threads":
        # Website form leads from before their replies went in the form
        # email's thread (websiteleads.rethread). The owner only; {look: true}
        # says what it would do and changes nothing. No Claude.
        import websiteleads
        look = (request.get_json(silent=True) or {}).get("look") is not False
        try:
            return (json.dumps({"look": look, "leads": websiteleads.rethread(_db, look)}), 200, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("form threads failed:", e)
            return (json.dumps({"error": str(e)[:300]}), 500, json_headers)
    body = request.get_json(silent=True) or {}
    kind, rid = str(body.get("kind") or ""), str(body.get("id") or "")
    if kind not in ("need", "lead") or not rid or "/" in rid:
        return (json.dumps({"error": "which email?"}), 400, json_headers)
    try:
        day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    try:
        result, usage = inboxdesk.draft(_claude(), kind, rid, uid)
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("inbox draft failed:", e)
        return (json.dumps({"error": "The reply could not be written. Try again."}), 502, json_headers)
    if usage is not None:
        _record_spend(day, "inbox", usage, inboxdesk.MODEL)
    return (json.dumps(result), 400 if result.get("error") else 200, json_headers)


# ---------------------------------------------------------------- daily logs
#
# A job's day (joblog.py): "Write today's log now" and "Draft an update to
# the customer" on the Job tab, for whoever may change jobs. The job is read
# here, not taken from the app; the update goes to Gmail Drafts only.


def _joblog(request, path, headers):
    import joblog
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/joblog/now", "/joblog/update"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request, "jobs", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    body = request.get_json(silent=True) or {}
    job_id = str(body.get("jobId") or "")
    day = str(body.get("day") or joblog.today())
    if not job_id or "/" in job_id or not re.match(r"^\d{4}-\d{2}-\d{2}$", day):
        return (json.dumps({"error": "which job and day?"}), 400, json_headers)
    try:
        cost_day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    try:
        if path == "/joblog/now":
            result = joblog.write(_claude(), _db, job_id, day, by=uid)
            if result.get("empty"):
                result = {"error": "Nothing on this job that day yet — no hours, ticks, photos or notes."}
        else:
            result, usage = joblog.draft_update(_claude(), _db, job_id, day, uid)
            if usage is not None:
                _record_spend(cost_day, "joblog", usage, joblog.MODEL)
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("joblog %s failed: %s" % (path, e))
        return (json.dumps({"error": "Not written. Try again."}), 502, json_headers)
    return (json.dumps(result, default=str), 400 if result.get("error") else 200, json_headers)


# ---------------------------------------------------------------- estimates
#
# The estimate on the Job tab (estimates.py): the site-visit notes and the
# conversation in, labour and takeoff lines out (the app prices them). Writes
# nothing -- the lines go back to the form to be checked -- so it is for
# whoever may change jobs, under the cap. /estimate/trip (trip.py) gives the
# road miles to the job and the week's fuel prices; /estimate/source
# (sourcing.py) finds a price on the web for a material Supplies lacks.


# ---------------------------------------------------------------- social posts
#
# The posting schedule (social.py, socialposts.js): the owner's alone. As with
# QuickBooks, /social/fb/callback is where Facebook sends his browser back --
# no Authorization header can come with it, so it is tied to him by a
# one-use state value instead.


def _reviews(request, path, headers):
    """Google reviews (gbpreviews.py): /reviews/reply puts his reply on Google
    (the owner pressed Post reply); /reviews/check looks at the profile now."""
    import gbpreviews
    json_headers = {**headers, "Content-Type": "application/json"}
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/reviews/reply", "/reviews/check"):
        return (json.dumps({"error": "not found"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    body = request.get_json(silent=True) or {}
    try:
        if path == "/reviews/reply":
            result = gbpreviews.post(_db, str(body.get("id") or ""), body.get("reply"), by=uid)
        else:
            import spend
            client = None
            if not spend.over_cap(_db):
                try:
                    client = _claude()
                except Exception as e:                  # noqa: BLE001
                    print("reviews: Claude not reachable --", e)
            day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
            result = gbpreviews.check(_db, client, lambda usage: _record_spend(day, "reviews", usage, gbpreviews.MODEL),
                                      deadline=time.monotonic() + 100)
    except Exception as e:                              # noqa: BLE001
        print("reviews", path, "failed:", e)
        return (json.dumps({"error": str(e)[:300]}), 500, json_headers)
    return (json.dumps(result), 400 if result.get("error") and path == "/reviews/reply" else 200, json_headers)


def _social(request, path, headers):
    import social
    json_headers = {**headers, "Content-Type": "application/json"}
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path == "/social/fb/callback":
        try:
            html, status = social.fb_callback(request)
        except Exception as e:                          # noqa: BLE001
            print("facebook callback error:", e)
            html, status = ("<p>Something went wrong hooking up Facebook.</p>", 500)
        return (html, status, {"Content-Type": "text/html; charset=utf-8"})
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request)
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    body = request.get_json(silent=True) or {}
    try:
        if path == "/social/status":
            result = social.status()
        elif path == "/social/fb/app":
            result = social.fb_set_app(body.get("appId"), body.get("appSecret"), uid)
        elif path == "/social/fb/connect-url":
            result = social.fb_connect_url(uid)
        elif path == "/social/fb/page":
            result = social.fb_pick_page(str(body.get("pageId") or ""))
        elif path == "/social/fb/disconnect":
            result = social.fb_disconnect()
        elif path == "/social/instagram/check":
            result = social.ig_find()
        elif path == "/social/google/check":
            result = social.google_find()
        elif path == "/social/post-now":
            pid = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or ""))
            if not pid:
                return (json.dumps({"error": "which post?"}), 400, json_headers)
            social.publish(_db, pid, by_hand=True)
            snap = _db.collection("socialPosts").document(pid).get()
            d = (snap.to_dict() or {}) if snap.exists else {}
            result = {"status": d.get("status"), "link": d.get("link"), "error": d.get("error")}
        elif path == "/social/instagram/story":
            result = social.ig_story(body.get("url"))
        elif path == "/social/plan-now":
            result = social.plan(_claude())
        elif path == "/social/same-spot":
            result = social.same_spot_look()
        elif path == "/social/profile-repeats":
            result = social.profile_repeats()
        elif path == "/social/profile-repeat-off":
            result = social.take_off_repeat(pid=re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or "")))
        elif path == "/social/rewrite":
            note = body.get("note")
            result = social.rewrite(_claude(), re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or "")),
                                    None if note is None else str(note))
        else:
            return (json.dumps({"error": "not found"}), 404, json_headers)
    except Exception as e:                              # noqa: BLE001
        print("social", path, "failed:", e)
        return (json.dumps({"error": str(e)[:300]}), 500, json_headers)
    return (json.dumps(result), 200, json_headers)


def _estimate(request, path, headers):
    import estimates
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/estimate/draft", "/estimate/trip", "/estimate/source", "/estimate/crew"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request, "jobs", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    # Miles to the job and the week's fuel prices: lookups, not Claude, so not
    # counted against the day's Claude allowance.
    if path == "/estimate/trip":
        import trip
        try:
            return (json.dumps(trip.trip(request.get_json(silent=True) or {})), 200, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("estimate trip failed:", e)
            return (json.dumps({"error": "The miles could not be worked out just now"}), 502, json_headers)
    try:
        day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    # Where to buy a material Supplies has no price for (sourcing.py): Claude
    # searches the web; the app saves the option the owner picks.
    if path == "/estimate/source":
        import sourcing
        import spend
        # Counted whatever happens: a search that fails on its third call
        # has still paid for the first two (and their web searches).
        meter = {"cents": 0.0}
        try:
            result, _ = sourcing.find(_claude(), request.get_json(silent=True) or {}, meter)
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("estimate source failed:", e)
            return (json.dumps({"error": "The prices could not be looked up. Try again."}), 502, json_headers)
        finally:
            if meter["cents"]:
                spend.add(_db, day, "source", meter["cents"], meter)
        return (json.dumps(result), 400 if result.get("error") else 200, json_headers)
    # The crew's notes for a booked job's lines that have none (estimates.py
    # crew_notes) -- by itself for a job made in QuickBooks, or on a tap: a
    # few bullets per line, written into the job by the app.
    if path == "/estimate/crew":
        try:
            result, usage = estimates.crew_notes(_claude(), request.get_json(silent=True) or {})
        except anthropic.RateLimitError:
            return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("estimate crew notes failed:", e)
            return (json.dumps({"error": "The crew notes could not be written. Try again."}), 502, json_headers)
        model = result.pop("model", estimates.CREW_MODEL)
        if usage is not None:
            _record_spend(day, "crewnotes", usage, model)
        return (json.dumps(result), 400 if result.get("error") else 200, json_headers)
    try:
        result, usage = estimates.draft(_claude(), request.get_json(silent=True) or {})
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("estimate draft failed:", e)
        return (json.dumps({"error": "The estimate could not be built. Try again."}), 502, json_headers)
    model = result.pop("model", estimates.MODEL)
    if usage is not None:
        _record_spend(day, "estimate", usage, model)
    return (json.dumps(result), 400 if result.get("error") else 200, json_headers)


# ---------------------------------------------------------------- addresses
#
# The app finds an address on the map through here (geo.py): the US Census
# geocoder knows Wisconsin's rural fire numbers that OpenStreetMap misses,
# but it cannot be called from a browser. For whoever may change anything an
# address is typed on: jobs, snow accounts, contacts, suppliers. Look-ups
# only -- nothing is written.


def _geo(request, path, headers):
    import geo
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path not in ("/geo/find", "/geo/suggest", "/geo/towns", "/geo/pin", "/geo/link", "/geo/map-draft"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    # Claude's first draft of a snow property's map from the satellite photo
    # (snowmap.py): for whoever may change Snow. Nothing is saved here -- the
    # app shows the draft for fixing, and saving it is the app's own write.
    if path == "/geo/map-draft":
        import snowmap
        d = request.get_json(silent=True) or {}
        try:
            uid = _caller(request, "snow", "change")
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        try:
            day = _check_and_count_usage(uid)
        except RuntimeError as e:
            return (json.dumps({"error": str(e)}), 429, json_headers)
        try:
            out, usage = snowmap.draft(_claude(), _db, d.get("id"))
        except ValueError as e:
            return (json.dumps({"error": str(e)}), 400, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("map draft failed:", e)
            return (json.dumps({"error": "Claude couldn't draft this map just now. Try again, or draw it by hand."}), 502, json_headers)
        _record_spend(day, "snowmap", usage, snowmap.MODEL)
        out.pop("box", None)
        return (json.dumps(out), 200, json_headers)
    # A pin placed by hand for an address no map knows (pins.py): on a snow
    # account for whoever may change Snow, on a job for whoever may change jobs.
    if path == "/geo/pin":
        import pins
        d = request.get_json(silent=True) or {}
        try:
            who = _caller(request, "snow" if d.get("kind") == "snow" else "jobs", "change")
        except PermissionError as e:
            return (json.dumps({"error": str(e)}), 401, json_headers)
        try:
            out = pins.place(_db, who, d)
        except Exception as e:                      # noqa: BLE001
            print("geo pin failed:", e)
            return (json.dumps({"error": "The pin couldn't be saved just now"}), 502, json_headers)
        return (json.dumps(out), 400 if out.get("error") else 200, json_headers)
    # Addresses are typed on jobs and snow accounts, contacts and suppliers
    # -- and each of their forms fills its town and ZIP in (addr.js).
    areas = ("snow", "jobs", "contacts", "supplies")
    who = None
    for area in areas:
        try:
            who = _caller(request, area, "change")
            break
        except PermissionError as e:
            why = e
    if who is None:
        return (json.dumps({"error": str(why)}), 401, json_headers)
    d = request.get_json(silent=True) or {}
    # The spot in a Google Maps link pasted into the pin window (pins.py).
    if path == "/geo/link":
        import pins
        out = pins.read_link(d.get("text"))
        return (json.dumps(out), 400 if out.get("error") else 200, json_headers)
    if path == "/geo/suggest":
        try:
            return (json.dumps({"hits": geo.suggest(d.get("q"))}), 200, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("geo suggest failed:", e)
            return (json.dumps({"error": "The map could not be reached just now"}), 502, json_headers)
    # A street typed with no town yet: the towns it is in (geo.towns).
    if path == "/geo/towns":
        try:
            return (json.dumps({"towns": geo.towns(d.get("street"), d.get("state") or "WI")}), 200, json_headers)
        except Exception as e:                      # noqa: BLE001
            print("geo towns failed:", e)
            return (json.dumps({"error": "The map could not be reached just now"}), 502, json_headers)
    try:
        hit = geo.find(d.get("street"), d.get("city"), d.get("state") or "WI", d.get("zip"))
    except Exception as e:                          # noqa: BLE001
        print("geo find failed:", e)
        return (json.dumps({"error": "The map could not be reached just now"}), 502, json_headers)
    return (json.dumps({"found": bool(hit), "geo": hit}), 200, json_headers)


# ---------------------------------------------------------------- supplies
#
# A supplier's price sheet as a PDF or a photo, read into rows for the price
# list (sheets.py). Writes nothing -- the rows go back to the check-then-save
# screen. For whoever may change Supplies, under the day's Claude cap.


def _supplies(request, path, headers):
    import sheets
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if path != "/supplies/read-sheet":
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    if origin_blocked(request):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    try:
        uid = _caller(request, "supplies", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, json_headers)
    try:
        day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, json_headers)
    try:
        result, usage = sheets.read(_claude(), request.get_json(silent=True) or {})
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, json_headers)
    except Exception as e:                          # noqa: BLE001
        print("price sheet read failed:", e)
        return (json.dumps({"error": "The sheet could not be read. Try again."}), 502, json_headers)
    if usage is not None:
        _record_spend(day, "pricesheet", usage, sheets.MODEL)
    return (json.dumps(result), 400 if result.get("error") else 200, json_headers)


# ---------------------------------------------------------------- store lists
#
# Whether the routine on Jonah's computer that makes Menards / Home Depot
# lists (storelists.js) has anything to do. It asks at 7 am every other day
# (Jonah, 2 Nov 2026 -- it was every ten minutes) and, with nothing waiting,
# stops there -- his Chrome is opened only when there is work. Two counts,
# nothing about any job, so no sign-in, like /version:
#   waiting: lists asked for (or one left "working" by a run that died);
#   unbooked: estimates the customer said yes to in the last three days that
#     are not booked yet. The owner's device books those (sync.js
#     bookIfAccepted) and asks for their lists as it does -- the routine's
#     own Job Hub tab is one, so a yes becomes a list without waiting for
#     Jonah to open the app. Three days, so a yes just after one run is
#     still counted at the next, two days later.
STORE_LIST_STALE_S = 2 * 3600
STORE_LIST_UNBOOKED_DAYS = 3


def _store_lists_waiting():
    from digest import qb_accepted
    now = datetime.datetime.now(datetime.timezone.utc)
    waiting = 0
    for d in _db.collection("storeLists").where("status", "in", ["asked", "working"]).stream():
        r = d.to_dict() or {}
        if r.get("status") == "asked":
            waiting += 1
            continue
        try:
            started = datetime.datetime.fromisoformat(str(r.get("startedAt") or "").replace("Z", "+00:00"))
        except ValueError:
            started = None
        if started is None or (now - started).total_seconds() > STORE_LIST_STALE_S:
            waiting += 1
    # The same tests as bookIfAccepted: a bid still, said yes to, not a snow
    # contract, not moved by hand after the yes was seen.
    since = (now - datetime.timedelta(days=STORE_LIST_UNBOOKED_DAYS)).strftime("%Y-%m-%dT%H:%M:%S")
    unbooked = 0
    # Only the fields the test needs: this answers anyone who asks (it says
    # only counts), so it must not read whole jobs each time.
    for d in _db.collection("jobs").where("acceptedSeenAt", ">=", since).select(
            ["qbEstimate", "jobStatus", "bidStage", "bidStageAt", "acceptedSeenAt", "removeWhy", "deletedAt"]).stream():
        j = d.to_dict() or {}
        q = j.get("qbEstimate") or {}
        if not qb_accepted(q) or q.get("snowBid") or j.get("removeWhy") or j.get("deletedAt"):
            continue
        if j.get("jobStatus") in ("booked", "inprogress", "complete", "active") or j.get("bidStage") == "won":
            continue
        if str(j.get("bidStageAt") or "") > str(j.get("acceptedSeenAt") or ""):
            continue
        unbooked += 1
    return {"waiting": waiting, "unbooked": unbooked}


# ---------------------------------------------------------------- the website
#
# The website's contact form (websiteleads.py). The one POST here anyone may
# make: no sign-in, no scheduler's proof, so what comes in is a stranger's
# data. The lead, its card and the buzz are done before the browser hears
# anything. His email and Claude's reply come after: the answer is sent as the
# first piece of the response and those two done while the response stays open,
# because Cloud Run gives a request no time once it has ended, and a person
# shouldn't wait on them. The form only looks at the status.


def _spam_filed(ok, sent):
    """The visitor's answer first, then the spam form's email moved into its
    Gmail label (websiteleads.file_spam), which a seller has no need to wait for."""
    import websiteleads as wl
    try:
        yield ok
    finally:                                        # also when the visitor has left
        wl.file_spam(sent)


def _site(request, path):
    import websiteleads as wl
    origin = request.headers.get("Origin", "")
    headers = wl.cors(origin)
    json_headers = dict(headers, **{"Content-Type": "application/json"})
    ok = json.dumps({"ok": True})
    if path not in ("/site/lead", "/site/nominate"):
        return (json.dumps({"error": "unknown endpoint"}), 404, json_headers)
    nominating = path == "/site/nominate"
    if not wl.origin_ok(origin):
        return (json.dumps({"error": "origin not allowed"}), 403, json_headers)
    if request.method == "OPTIONS":
        return ("", 204, headers)
    if request.method != "POST":
        return (json.dumps({"error": "POST only"}), 405, json_headers)
    if not 0 < (request.content_length or 0) <= wl.BODY_MAX:
        return (json.dumps({"error": "wrong size"}), 413, json_headers)
    body = request.get_json(silent=True)
    form = wl.clean_nomination(body) if nominating else wl.clean(body)
    if wl.is_bot(body):
        # A robot learns nothing from the answer; a real person whose autofill
        # filled that box has to be told if it didn't reach him.
        filed = []
        if not form or wl.just_email(_db, form, wl.MAYBE_SPAM, " (may be spam)", robot=True, sent=filed):
            return (_spam_filed(ok, filed), 200, json_headers)
        return (json.dumps({"error": "too many"}), 429, json_headers)
    if not form:
        return (json.dumps({"error": "a name and a way to reach you are needed"}), 400, json_headers)
    pitch = [] if nominating else wl.pitch(form)
    if pitch:
        # Someone selling something (Jonah, 9 Nov 2026: "ive already gotten two
        # spam leads"): no lead, card, buzz or reply, only his inbox marked spam.
        # The words only flag it; Claude has to say it's clearly a pitch, and
        # anything less is a lead ("make sure that this doesnt prevent actual
        # customers"). Answered like the hidden box: a seller learns nothing,
        # and a real person caught by mistake is told if it didn't reach him.
        import leads
        day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
        judged, why = wl.selling(_claude, form, pitch, lambda usage: _record_spend(day, "leads", usage, leads.MODEL))
        print("website form: flagged as a pitch (%s); Claude: %s, %s" % ("; ".join(pitch), judged, why))
        if judged is True:
            filed = []
            if wl.just_email(_db, form, wl.pitch_why(pitch, why), " (spam)", robot=True, sent=filed):
                return (_spam_filed(ok, filed), 200, json_headers)
            return (json.dumps({"error": "too many"}), 429, json_headers)
    # Every way a form can't go in below still tries his inbox first, and the
    # visitor only sees the failure, with the phone number, if that fails too.
    done, failed = None, None
    try:
        room, news = wl.room(_db, wl.sender(request))
        if room:
            done = wl.take_nomination(_db, form) if nominating else wl.take(_db, form)
        else:
            failed = (wl.PAST_LIMIT, "too many", 429)
            _tell_owner(news)
    except Exception as e:                          # noqa: BLE001
        print("website form not saved:", e)
        failed = failed or (wl.NOT_SAVED, "not saved", 500)
    if failed:
        if not wl.just_email(_db, form, failed[0], " (not in Job Hub)"):
            return (json.dumps({"error": failed[1]}), failed[2], json_headers)
        try:
            _tell_owner(wl.inbox_news(form))
        except Exception as e:                      # noqa: BLE001 -- it's in his inbox
            print("website form: buzz failed:", e)
        return (ok, 200, json_headers)
    if not done:
        return (ok, 200, json_headers)
    try:
        _tell_owner(done if nominating else done["news"])
    except Exception as e:                          # noqa: BLE001 -- the lead is saved, and on My to-dos
        print("website form: buzz failed:", e)

    def answer_then_the_rest():
        try:
            yield ok
        finally:                                    # also when the visitor has left
            if nominating:
                wl.tell_nomination(form)
                return
            # The reply is drafted inside this email's thread (wl.reply).
            done["mail"] = wl.tell_by_email(done)
            if done["drafting"]:
                import leads
                day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
                wl.reply(_claude, done, lambda usage: _record_spend(day, "leads", usage, leads.MODEL))

    return (answer_then_the_rest(), 200, json_headers)


# ---------------------------------------------------------------- version

# Which code is running, so whether a deploy went live can be checked from
# outside -- the Cloud console needs Jonah's sign-in (7 Oct 2026: "how about
# instead of asking me to do it you just check"). A fingerprint of this
# folder's own .py files, which can be worked out from the repo for any
# commit, plus Cloud Run's revision name. Nothing in it is private.
_FINGERPRINT = None


def _code_fingerprint():
    global _FINGERPRINT
    if _FINGERPRINT is None:
        import hashlib
        here = os.path.dirname(os.path.abspath(__file__))
        h = hashlib.sha1()
        for name in sorted(n for n in os.listdir(here) if n.endswith(".py")):
            with open(os.path.join(here, name), "rb") as f:
                h.update(name.encode() + b"\0" + f.read().replace(b"\r\n", b"\n") + b"\0")
        _FINGERPRINT = h.hexdigest()[:12]
    return _FINGERPRINT


# ---------------------------------------------------------------- entry point


@functions_framework.http
def claude(request):
    origin = request.headers.get("Origin", "")
    headers = _cors(origin)

    # One Cloud Run service, two jobs. The entry point keeps its original name
    # so the existing deployment configuration still points at it; what it does
    # is decided by the path. Anything under /qb/ is QuickBooks, everything else
    # is the Claude behaviour this service started as.
    path = (request.path or "/").rstrip("/")
    if path == "/version":
        return (json.dumps({"revision": os.environ.get("K_REVISION", ""), "code": _code_fingerprint()}), 200,
                dict(headers, **{"Content-Type": "application/json"}))
    if path == "/storelists/waiting":
        try:
            body, code = _store_lists_waiting(), 200
        except Exception as e:                      # noqa: BLE001
            print("store lists count failed:", e)
            body, code = {"error": "not counted"}, 500
        return (json.dumps(body), code, dict(headers, **{"Content-Type": "application/json"}))
    if path.startswith("/site"):
        return _site(request, path)
    if path.startswith("/qb"):
        return _quickbooks(request, path, headers)
    if path.startswith("/digest"):
        return _digest(request, path, headers)
    if path.startswith("/cards"):
        return _cards(request, path, headers)
    if path.startswith("/receipts"):
        return _receipts(request, path, headers)
    if path.startswith("/subs"):
        return _subs(request, path, headers)
    if path.startswith("/notes"):
        return _notes(request, path, headers)
    if path.startswith("/followup") or path.startswith("/care") or path.startswith("/posts"):
        return _followup(request, path, headers)
    if path.startswith("/social"):
        return _social(request, path, headers)
    if path.startswith("/estimate"):
        return _estimate(request, path, headers)
    if path.startswith("/geo"):
        return _geo(request, path, headers)
    if path.startswith("/supplies"):
        return _supplies(request, path, headers)
    if path.startswith("/docs"):
        return _docs(request, path, headers)
    if path.startswith("/joblog"):
        return _joblog(request, path, headers)
    if path.startswith("/inbox"):
        return _inbox(request, path, headers)
    if path.startswith("/reviews"):
        return _reviews(request, path, headers)

    if request.method == "OPTIONS":
        return ("", 204, headers)
    if request.method != "POST":
        return (json.dumps({"error": "POST only"}), 405, headers)
    if origin and origin not in ALLOWED_ORIGINS:
        return (json.dumps({"error": "origin not allowed"}), 403, headers)

    # Every Claude task so far writes into a job (the scope of work), so it
    # is for whoever may change jobs.
    try:
        uid = _caller(request, "jobs", "change")
    except PermissionError as e:
        return (json.dumps({"error": str(e)}), 401, headers)

    body = request.get_json(silent=True) or {}
    task_name = body.get("task")
    spec = TASKS.get(task_name)
    if not spec:
        return (
            json.dumps({"error": "unknown task", "known": sorted(TASKS)}),
            400,
            headers,
        )

    try:
        day = _check_and_count_usage(uid)
    except RuntimeError as e:
        return (json.dumps({"error": str(e)}), 429, headers)

    try:
        _claude()
    except RuntimeError as e:
        print("configuration problem:", e)
        return (json.dumps({"error": str(e)}), 500, headers)

    try:
        response = _claude().beta.messages.create(
            model=MODEL,
            max_tokens=spec["max_tokens"],
            system=spec["system"],
            messages=[{"role": "user", "content": spec["build"](body.get("data", {}))}],
            thinking={"type": "adaptive"},
            output_config={"effort": spec["effort"]},
            # Routes around a safety-classifier refusal automatically rather than
            # handing the user a dead end. Irrelevant for patio descriptions, but
            # it costs nothing to have on.
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
    except anthropic.RateLimitError:
        return (json.dumps({"error": "Claude is busy — try again shortly"}), 429, headers)
    except anthropic.APIStatusError as e:
        print("claude api error:", e.status_code, e.message)
        return (json.dumps({"error": "Claude could not be reached"}), 502, headers)
    except anthropic.APIConnectionError:
        return (json.dumps({"error": "Could not reach Claude"}), 502, headers)

    if response.stop_reason == "refusal":
        return (
            json.dumps({"error": "Claude declined this request"}),
            422,
            headers,
        )

    text = "".join(b.text for b in response.content if b.type == "text")
    _record_spend(day, task_name, response.usage)

    return (
        json.dumps(
            {
                "task": task_name,
                "text": text,
                "usage": {
                    "input": response.usage.input_tokens,
                    "output": response.usage.output_tokens,
                },
            }
        ),
        200,
        {**headers, "Content-Type": "application/json"},
    )

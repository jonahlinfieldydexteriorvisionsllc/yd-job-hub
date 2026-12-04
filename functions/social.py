"""Facebook, Instagram, Google Business Profile and Nextdoor posts, on a schedule.

Jonah (30 Oct 2026): "lets setup automatic facebook, nextdoors, and google
profile posting. i want a set schedule for all this where posts go up at the
right times on the right days."

The schedule is a short list of slots (settings/social.slots; DEFAULT_SLOTS
until he changes them): a place, a day of the week, a time, every week or
every other week, all year or only in the growing or the winter months. The
defaults (30 Oct 2026, from what each place says works for a local service
business):
  - Facebook Tue 9:30 am and Thu 1:00 pm all year, Sat 9:00 am Apr-Oct:
    weekday mid-morning and early afternoon are the steadiest windows;
    Saturday morning is when homeowners plan their yard in season.
  - Google Tue 8:30 am weekly: a post stays on the profile, so the point is a
    fresh one every week, up before the week's searches; the week's new After
    photos go into the profile's photos with it (older jobs' After photos
    fill the spare spots, so past jobs reach the profile too).
  - Nextdoor Thu 6:00 pm every other week: Nextdoor's own advice is Thursday
    or Friday, 5-7 pm, and a new post about every two weeks.
  - Instagram Wed noon and Sat 10:00 am (Jonah, 4 Nov 2026: "we'll be adding
    instagram to this list"): days Facebook doesn't already have the same job.

What goes in a slot, in this order:
  1. a new Yard Talk post live on the site (Jonah, 4 Nov 2026: yes, put it on
     the schedule by itself): Facebook, Instagram and Nextdoor, once each. It
     takes the next planned post's place; that job goes back in line;
  2. a job finished in the last RECENT_DAYS days with After photos, not yet
     posted there (oldest first, so they go in the order finished);
  3. an older finished job with After photos, never posted there (newest
     first) -- the season's work, shown off through the winter;
  4. one of the month's seasonal posts (socialIdeas/{YYYY-MM}), written once
     a month by Claude, with a photo of a past job when one fits.
Never the same job twice in one place. A job ticked "Don't post" (noPost) is
never used.

Instagram has no words of its own: it takes Facebook's, so it costs no Claude
call, and it only ever takes a post with a photo (the place is photos).

The words for a job are Claude's (posts.words -> socialWords/{jobId}),
written once per job -- when it is marked Complete, or here the first time
it is picked. A job's photos are picked by plain code and looked at once by
Claude (photopick.py, kept in socialPicks/{jobId}), because code can't see a
hand in a corner. Everything else is plain code: which slot, which job, the
checks, the posting. No post, and no week's photos for the Google profile,
shows two photos from one spot or a spot its place showed lately (Jonah,
2 Dec 2026; "the same spot twice" below).

plan() runs after the morning and evening summaries (main.py /digest/run)
and on "Plan them now": it fills the next HORIZON_DAYS days. publish_due()
runs every five minutes (reminders.py): a post whose time has come goes up.
The evening run tells his phone what goes up tomorrow, so he can stop or
change one first (Jonah wants it automatic; this is the look before it goes).

A post is HELD for his OK instead of going up by itself when:
  - "Posts go up by themselves" is off (settings/social.auto false), or
  - the words name the customer, give their street, a price, a phone number,
    or say something YD never says in public: "licensed" (insured, not
    licensed), subcontractors, the owner speaking, "small"/"family-run"
    (business voice, growing), pressure washing (not a service YD sells).
    Claude is told all of this; code checks it.

Facebook: a Page token from his own Meta app (Standard Access needs no App
Review for a Page its own admin manages). He puts the app's id and secret in
once (/social/fb/app, kept in integrations/facebook, which no app can read)
and connects; a Page token made from a long-lived user token does not
expire. Google: domain-wide delegation as the owner's Workspace account
(digest._gmail_access_token) with the business.manage scope -- no stored
key -- once Google has approved the project for the Business Profile API.
Instagram: the business account linked to the Facebook Page, reached with the
Page's token (the same hookup: Instagram API with Facebook Login). Nextdoor:
its Publish API is not for a business promoting itself, so a Nextdoor post is
"ready" at its time, his phone is told, and a card on the Media tab opens Nextdoor with
the words already in (socialposts.js).

Post records: socialPosts/{place}_{YYYYMMDD}_{HHMM} (one per slot time) or
socialPosts/sph... (one he wrote himself):
  place, at (ISO, Chicago), day, slotId, kind job|idea|own, jobId, jobName,
  town, ideaId, topic, words, signOff, text (what goes up), photos
  [{id, url, thumb}], status, heldWhy, tries, error, postedAt, postId, link,
  galleryAdded, createdAt, updatedAt, by.
status: queued -> posting -> posted | failed (| queued again to retry);
held -> (his OK) queued; nextdoor queued -> ready -> posted (his tick);
notConnected (the place is not hooked up -- nothing to push about);
missed (its time passed by more than LATE); skipped (his).
"""

import base64
import concurrent.futures
import datetime
import email.utils
import io
import json
import os
import re
import secrets
import time
import urllib.parse
import uuid
import xml.etree.ElementTree as ET
from html import unescape

import requests
from google.api_core.exceptions import AlreadyExists
from google.cloud import firestore

import digest as dg
import photopick

MODEL = "claude-sonnet-5-5"

PLACES = ("facebook", "instagram", "google", "nextdoor")
NAMES = {"facebook": "Facebook", "instagram": "Instagram", "google": "Google", "nextdoor": "Nextdoor"}
# The places Claude writes for. Instagram takes Facebook's words (_words_for).
WRITTEN = ("facebook", "google", "nextdoor")
SEASONS = ("all", "growing", "winter")
GROWING_MONTHS = (4, 5, 6, 7, 8, 9, 10)

# day: 0 Sunday .. 6 Saturday (as JavaScript's getDay, so socialposts.js and
# this agree without converting).
DEFAULT_SLOTS = [
    {"id": "fb1", "place": "facebook", "day": 2, "time": "09:30", "every": 1, "season": "all"},
    {"id": "fb2", "place": "facebook", "day": 4, "time": "13:00", "every": 1, "season": "all"},
    {"id": "fb3", "place": "facebook", "day": 6, "time": "09:00", "every": 1, "season": "growing"},
    {"id": "ig1", "place": "instagram", "day": 3, "time": "12:00", "every": 1, "season": "all"},
    {"id": "ig2", "place": "instagram", "day": 6, "time": "10:00", "every": 1, "season": "all"},
    {"id": "gb1", "place": "google", "day": 2, "time": "08:30", "every": 1, "season": "all"},
    {"id": "nd1", "place": "nextdoor", "day": 4, "time": "18:00", "every": 2, "season": "all"},
]
# "Every other week" counts weeks from this Monday: the same weeks every
# time, whatever day the plan runs.
WEEK_ANCHOR = datetime.date(2026, 11, 2)

HORIZON_DAYS = 8
RECENT_DAYS = 45
LATE = datetime.timedelta(hours=3)        # a post this late is missed, not put up
MAX_TRIES = 3
STUCK = datetime.timedelta(minutes=30)    # 'posting' this long: the run died mid-post
MAYBE_UP = ("%s took too long to answer, so it may have gone up -- look at the page "
            "before you tap Try again, or it could go up twice")
WRITES_PER_RUN = 6                        # Claude writes for this many jobs a run at most
PLAN_BUDGET_S = 150                       # ... and is not asked again after this many seconds
IDEAS_PER_MONTH = 10
PHOTOS = {"facebook": 4, "instagram": 4, "google": 1, "nextdoor": 4}
LOOKS_PER_RUN = 6                         # jobs' photos Claude looks at in one plan() at most
GALLERY_A_WEEK = 5                        # After photos added to the Google profile each week
GALLERY_LOOKS = 60                        # ... compared with the profile's photos a week at most
GALLERY_READ = 8                          # ... their thumbnails read this many at a time
LIMITS = {"facebook": 5000, "instagram": 2200, "google": 1500, "nextdoor": 3400}

SETTINGS = ("settings", "social")
FB_DOC = ("integrations", "facebook")
STATE_COLLECTION = "integrationState"     # shared with quickbooks.py (its sweep tidies both)
STATE_MINUTES = 15

GRAPH = "https://graph.facebook.com/v26.0"
FB_DIALOG = "https://www.facebook.com/v26.0/dialog/oauth"
# business_management: a Page owned by a business portfolio (his is) hands its
# key to an app only with it -- without it Facebook lists no Page at all.
# instagram_*: posting to the Instagram account linked to the Page;
# instagram_manage_engagement: the business account liking its own new posts
# (like_new). ads_*: Meta asks for them too when someone's role on that Page
# comes through a business portfolio, which his does; Job Hub never touches an ad.
FB_SCOPES = ("pages_show_list,pages_read_engagement,pages_manage_posts,business_management,"
             "instagram_basic,instagram_content_publish,instagram_manage_engagement,ads_management,ads_read")

# Jonah (30 Nov 2026): "whenever a instagram post goes up the business account
# automatically likes the post". Meta's like call (April 2026: POST
# /{ig-user}/likes with media_id, permission instagram_manage_engagement,
# Instagram API with Facebook Login only; Stories can't be liked).
LIKE_EVERY_MIN = 15                       # how often the account's newest posts are looked at
LIKE_LOOK_DAYS = 3                        # a post older than this is never liked (old news)
LIKE_AGAIN_H = 6                          # refused (no permission): asked again after this, or at once on a new hookup
LIKE_KEEP_DAYS = 30                       # how long a liked post's id is remembered
LIKE_LIST = 10                            # newest posts looked at each time
LIKE_AGAIN_OTHER_H = 1                    # Facebook trouble / posts refused: looked at again after this
LIKE_WAIT_S = 15                          # each call waits this long at most (the hook-up page waits on it)
LIKE_PERMISSION = "instagram_manage_engagement"
NO_LIKE_PERMISSION = ("Facebook hasn't allowed Job Hub to like posts yet: tap Hook up again under Facebook and "
                      "allow everything it asks")

# Instagram takes only a JPEG, between 4:5 upright and 1.91:1 wide.
IG_TALLEST, IG_WIDEST = 0.8, 1.91
IG_WAIT_TRIES = 20                        # every 3 seconds, for the photos to be ready
IG_ACCOUNT = re.compile(r"ydexterior|exteriorvisions|yarddudes", re.I)
IG_NOT_LINKED = ("No Instagram business account is linked to the Facebook Page yet. In the Instagram app, make the "
                 "account a Business account and link it to the YD Exterior Visions Page, then check again.")

SITE = "https://ydexteriorvisions.com"
YARD_TALK_FEED = SITE + "/yard-talk/rss.xml"
YARD_TALK_FROM = "2026-11-04"             # earlier posts were never announced, and stay that way
YARD_TALK_DAYS = 21                       # one older than this is old news
YARD_TALK_PLACES = ("facebook", "instagram", "nextdoor")
YARD_TALK_TAGS = "#YardTalk #MadisonWI #DaneCounty #Landscaping"
YARD_TALK_LINK = re.compile(r"^https://(?:www\.)?ydexteriorvisions\.com/yard-talk/([A-Za-z0-9_-]+)/?$")
OG_IMAGE = re.compile(r"""<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)""", re.I)

GBP_SCOPE = "https://www.googleapis.com/auth/business.manage"
GBP_ACCOUNTS = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts"
GBP_INFO = "https://mybusinessbusinessinformation.googleapis.com/v1/"
GBP_V4 = "https://mybusiness.googleapis.com/v4/"

LATER = object()      # plan(): a job's words not written yet, and this run may not ask Claude


def _db():
    return dg._db()


def _now():
    return dg._now()


def _iso(t):
    return t.isoformat() if t else None


# Why a post waits when "Posts go up by themselves" is off (plan, publish_due).
HELD_NO_AUTO = "Waiting for your OK (posts going up by themselves is switched off)"


def _parse(s):
    """A stored time, in Chicago time: a post moved or written in the app is
    saved in UTC ("...Z"), and its hour and day are read as he sees them."""
    try:
        t = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return t.astimezone(dg.TZ) if t.tzinfo else t.replace(tzinfo=dg.TZ)


def _stamp():
    import quickbooks
    return quickbooks._stamp()


def settings(db=None):
    snap = (db or _db()).collection(SETTINGS[0]).document(SETTINGS[1]).get()
    return (snap.to_dict() or {}) if snap.exists else {}


def _set(db, patch):
    db.collection(SETTINGS[0]).document(SETTINGS[1]).set(patch, merge=True)


def _claim(db, key, now):
    """True the first time `key` is claimed (reminderLog), so two runs that
    overlap never both do it."""
    try:
        db.collection("reminderLog").document(key).create({"at": now.isoformat()})
        return True
    except AlreadyExists:
        return False


def _owners(people):
    return [uid for uid, u in (people or {}).items() if u.get("role") == "owner"]


def _push(db, people, title, body, tag, opens="posts"):
    out = []
    for uid in _owners(people if people is not None else dg._people()):
        try:
            out.append({"uid": uid, "phones": dg.send_push(uid, {"push": {"title": title, "body": body}},
                                                            tag=tag, ttl=20 * 3600, opens=opens)})
        except Exception as e:          # noqa: BLE001
            print("social: push failed:", uid, e)
    return out


# ---------------------------------------------------------------- the schedule


def _hm(s):
    m = re.match(r"^([01]\d|2[0-3]):([0-5]\d)$", str(s or ""))
    return (int(m.group(1)), int(m.group(2))) if m else None


def slots(cfg):
    """His slots, checked; the defaults while he has never changed them (an
    empty list is his: no slots)."""
    raw = cfg.get("slots")
    raw = DEFAULT_SLOTS if not isinstance(raw, list) else raw
    out = []
    for s in raw:
        if not isinstance(s, dict) or s.get("place") not in PLACES or _hm(s.get("time")) is None:
            continue
        try:
            day = int(s.get("day"))
        except (TypeError, ValueError):
            continue
        if not 0 <= day <= 6:
            continue
        out.append({"id": str(s.get("id") or "s%d%s" % (day, s.get("time"))), "place": s["place"], "day": day,
                    "time": s["time"], "every": 2 if s.get("every") == 2 else 1,
                    "season": s.get("season") if s.get("season") in SEASONS else "all"})
    return out


def _place_on(cfg, place):
    return ((cfg.get("places") or {}).get(place) or {}).get("on") is not False


def in_season(season, day):
    if season == "growing":
        return day.month in GROWING_MONTHS
    if season == "winter":
        return day.month not in GROWING_MONTHS
    return True


def right_week(every, day):
    if every != 2:
        return True
    monday = day - datetime.timedelta(days=day.weekday())
    return ((monday - WEEK_ANCHOR).days // 7) % 2 == 0


def occurrences(cfg, start, end):
    """[(slot, at)] for every slot time from `start` to `end` (Chicago,
    aware), soonest first. Places switched off are left out."""
    out = []
    want = [s for s in slots(cfg) if _place_on(cfg, s["place"])]
    d = start.astimezone(dg.TZ).date()
    last = end.astimezone(dg.TZ).date()
    while d <= last:
        js_day = (d.weekday() + 1) % 7
        for s in want:
            if s["day"] != js_day or not in_season(s["season"], d) or not right_week(s["every"], d):
                continue
            hh, mm = _hm(s["time"])
            at = datetime.datetime(d.year, d.month, d.day, hh, mm, tzinfo=dg.TZ)
            if start <= at <= end:
                out.append((s, at))
        d += datetime.timedelta(days=1)
    return sorted(out, key=lambda x: (x[1], x[0]["place"]))


def post_id(place, at):
    return "%s_%s" % (place, at.astimezone(dg.TZ).strftime("%Y%m%d_%H%M"))


# ---------------------------------------------------------------- what to post


def _finished(j):
    if j.get("noPost") or j.get("removeWhy") or j.get("deletedAt"):
        return None
    done = str(j.get("completedAt") or "")[:10]
    return done if re.match(r"^\d{4}-\d{2}-\d{2}$", done) else None


def after_photos(db):
    """{jobId: [{id, url, thumb, at}]} -- every job's After photos, newest first."""
    out = {}
    for s in db.collection("jobPhotos").where("stage", "==", "after").stream():
        p = s.to_dict() or {}
        url = str(p.get("url") or "")
        if p.get("deleteAsked") or not url.startswith("https://") or not p.get("jobId"):
            continue
        out.setdefault(p["jobId"], []).append({"id": s.id, "url": url, "thumb": str(p.get("thumbUrl") or url),
                                               "at": str(p.get("at") or "")})
    for v in out.values():
        v.sort(key=lambda x: x["at"], reverse=True)
    return out


def _job_rows(db, jid):
    """Every photo on a job that a post may use, with its stage."""
    rows = []
    for s in db.collection("jobPhotos").where("jobId", "==", jid).stream():
        p = s.to_dict() or {}
        url, stage = str(p.get("url") or ""), str(p.get("stage") or "")
        if p.get("deleteAsked") or not url.startswith("https://") or stage not in photopick.STAGES:
            continue
        rows.append({"id": s.id, "url": url, "thumb": str(p.get("thumbUrl") or url), "stage": stage,
                     "at": str(p.get("at") or "")})
    return rows


def _fetch(url):
    """A photo's bytes, None when it can't be read."""
    try:
        r = requests.get(url, timeout=15)
        return r.content if r.status_code < 300 else None
    except requests.RequestException as e:
        print("social: photo not read:", e)
        return None


def _shot(row):
    """(row, a JPEG big enough to read a corner), None when it can't be read."""
    from PIL import Image, ImageOps
    raw = _fetch(row["url"])
    if not raw:
        return None
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
            im.thumbnail((photopick.LOOK_PX, photopick.LOOK_PX))
            out = io.BytesIO()
            im.save(out, "JPEG", quality=80)
        return row, out.getvalue()
    except Exception as e:              # noqa: BLE001 -- anything can be in a bad file
        print("social: photo not read:", row.get("id"), e)
        return None


def _side_by_side(fn, items):
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(fn, items))


def job_picks(db, jid, client=None):
    """The photos a job's posts use, in order. Returns {photos: rows, looked,
    held, left, asked, failed, usage}. Kept in socialPicks/{jobId}, so Facebook,
    Instagram and Nextdoor show one set, Claude looks once per job, and a
    photo added to the job means it is picked again. `client`: Claude may
    look now; without it the plain order stands and a later run looks. When
    Claude says no to every photo, photos is empty and `held` says why, so a
    post can't carry one of them up."""
    rows = _job_rows(db, jid)
    key = photopick.key_of(rows)
    ref = db.collection("socialPicks").document(jid)
    snap = ref.get()
    kept = (snap.to_dict() or {}) if snap.exists else {}
    same = kept.get("key") == key
    tries = int(kept.get("tries") or 0) if same else 0
    if tries >= photopick.LOOK_TRIES:
        client = None
    out = {"photos": [], "looked": False, "held": "", "left": [], "asked": False, "failed": False, "usage": None}
    if same and (kept.get("looked") or client is None):
        by_id = {p["id"]: p for p in rows}
        return dict(out, photos=[by_id[i] for i in kept.get("photos") or [] if i in by_id],
                    looked=bool(kept.get("looked")), held=str(kept.get("held") or ""), left=kept.get("leftOut") or [])
    read = photopick.thin(rows)
    for p, raw in zip(read, _side_by_side(lambda x: _fetch(x["thumb"]), read)):
        p["sig"] = photopick.signature(raw) if raw else None
    plain = photopick.order(read)
    most = max(PHOTOS.values())
    out["photos"] = plain[:most]
    if client is not None and plain:
        shots = [x for x in _side_by_side(_shot, photopick.for_look(plain)) if x]
        if shots:
            out["asked"] = True
            try:
                got, out["usage"] = photopick.look(client, MODEL, shots, most)
            except Exception as e:      # noqa: BLE001 -- Claude down: the plain order stands
                print("social: photos not looked at for", jid, e)
                got, out["failed"] = None, True
            if got is None:
                tries += 0 if out["failed"] else 1
            else:
                # Only photos Claude really saw can go up from here.
                out["photos"] = photopick.settle([row for row, _ in shots], got, most)
                out["left"] = got.get("leftOut") or []
                out["looked"] = True
                if not out["photos"]:
                    out["held"] = "Every photo picked has something wrong with it (%s) -- choose the photos by hand" % (
                        "; ".join(str(x.get("why") or "")[:80] for x in out["left"][:3]) or "no photo was usable")
    ref.set({"key": key, "photos": [p["id"] for p in out["photos"]], "looked": out["looked"], "held": out["held"],
             "leftOut": out["left"], "tries": tries, "at": _now().isoformat()})
    return out


def _post_photos(got, place):
    """A post's own copy of the picks, as many as the place takes."""
    return [{k: p[k] for k in ("id", "url", "thumb", "stage")} for p in got["photos"][:PHOTOS[place]]]


# ---------------------------------------------------------------- the same spot twice
#
# Jonah, 2 Dec 2026: "have a check for instagram or any other media posts to
# ensure we dont post a ton of pics from the exact same angle." The posts
# already picked a job's photos one per spot (photopick.py), but nothing
# looked past the one post: a seasonal post showed a job's newest photo again
# and again, and the Google profile took five photos a week from one job,
# five of a boulder edging taken in 17 seconds one week. photopick.fresh is
# the check (what counts as one spot is said there); it runs on
#   - every post, when it is planned and again as it goes up: no two photos
#     on it from one spot, and none from a spot its place showed in the last
#     FEED_DAYS. A seasonal post takes another view of its job instead, or
#     goes without a photo where the place allows one;
#   - the photos added to the Google profile each week (_gallery_picks):
#     never two from one spot, nor one from a spot already on the profile.
# Photos he put on a post himself (photosByHand) go up as he set them.
# Each photo's grid of colours is kept in photoSigs/{photoId} (server only),
# so a thumbnail is read once, not at every check.

FEED_DAYS = 90
SIGS = "photoSigs"
SIG_AGAIN = datetime.timedelta(days=1)     # a thumbnail that couldn't be read is tried again after this
SHOWN = ("posted", "posting", "ready", "queued", "held")    # up, or planned to go up
UP = ("posted", "posting", "ready")
SWAP_MOST = 12                             # other views of a job a seasonal post looks through


def _sig_row(pid, rec):
    raw = None
    try:
        raw = base64.b64decode(rec["sig"]) if rec.get("sig") else None
    except (TypeError, ValueError):
        raw = None
    return {"id": pid, "job": str(rec.get("job") or ""), "stage": str(rec.get("stage") or ""),
            "at": str(rec.get("at") or ""), "sig": raw}


def _sig_of(db, p, now):
    """One photo as photopick compares it, from photoSigs or read now. Never
    raises: a photo that can't be read is compared by when it was taken."""
    pid = str(p.get("id") or "")
    plain = {"id": pid, "job": str(p.get("job") or ""), "stage": str(p.get("stage") or ""),
             "at": str(p.get("at") or ""), "sig": None}
    try:
        ref = db.collection(SIGS).document(pid)
        snap = ref.get()
        kept = (snap.to_dict() or {}) if snap.exists else {}
        tried = _parse(kept.get("failedAt"))
        if kept and (kept.get("sig") or (tried and now - tried < SIG_AGAIN)):
            return _sig_row(pid, kept)
        s = db.collection("jobPhotos").document(pid).get()
        d = (s.to_dict() or {}) if s.exists else {}
        thumb = str(d.get("thumbUrl") or d.get("url") or p.get("thumb") or p.get("url") or "")
        raw = _fetch(thumb) if thumb.startswith("https://") else None
        sig = photopick.signature(raw) if raw else None
        rec = {"sig": base64.b64encode(sig).decode("ascii") if sig else None,
               "job": str(d.get("jobId") or p.get("job") or ""), "stage": str(d.get("stage") or p.get("stage") or ""),
               "at": str(d.get("at") or p.get("at") or ""), "readAt": now.isoformat(),
               "failedAt": None if sig else now.isoformat()}
        ref.set(rec)
        return _sig_row(pid, rec)
    except Exception as e:              # noqa: BLE001 -- a check never stops a post
        print("social: photo not compared:", pid, e)
        return plain


def _sig_rows(db, photos, cache, now):
    """`photos` (a post's: id, thumb, stage; job when known) as photopick
    compares them, in order. `cache` ({photoId: row}) holds each photo once
    a run. What the caller knows of a photo's job and stage wins. A Yard
    Talk photo (yt-) belongs to no job, so it can only repeat itself: it is
    never read."""
    need = {}
    for p in photos:
        pid = str(p.get("id") or "")
        if pid and pid not in cache and pid not in need:
            need[pid] = p
    for p in need.values():
        if p["id"].startswith("yt-"):
            cache[p["id"]] = {"id": p["id"], "job": "", "stage": str(p.get("stage") or ""), "at": "", "sig": None}
    todo = [p for pid, p in need.items() if pid not in cache]
    for row in _side_by_side(lambda x: _sig_of(db, x, now), todo):
        cache[row["id"]] = row
    out = []
    for p in photos:
        pid = str(p.get("id") or "")
        if not pid:
            continue
        row = dict(cache[pid])
        for k in ("job", "stage"):
            if p.get(k):
                row[k] = str(p[k])
        out.append(row)
    return out


def _post_time(d):
    """When a post went up (or goes up)."""
    return (d.get("status") == "posted" and _parse(d.get("postedAt"))) or _parse(d.get("at"))


def _shown(posts, place, before, pid=None, up_only=False):
    """The photos `place` shows before `before`: those of its posts up, or
    planned (unless up_only), in the FEED_DAYS before it. A job's post says
    whose photos they are."""
    since = before - datetime.timedelta(days=FEED_DAYS)
    out = []
    for qid, d in posts.items():
        if qid == pid or d.get("place") != place or d.get("takenDownAt") or \
                d.get("status") not in (UP if up_only else SHOWN):
            continue
        t = _post_time(d)
        if t is None or t < since or t > before:
            continue
        job = d.get("jobId") if d.get("kind") == "job" else None
        for p in d.get("photos") or []:
            if isinstance(p, dict) and p.get("id"):
                out.append(dict(p, job=job) if job else dict(p))
    return out


def _left(gone):
    """photopick.fresh's `gone` as kept on a post (viewLeftOut): [{id, like
    (the photo it repeats), why: post | shown}]."""
    return [{"id": row["id"], "like": like["id"], "why": why} for row, like, why in gone]


def _more_left(was, left):
    """viewLeftOut so far plus `left`, each photo once."""
    out = [x for x in was or [] if isinstance(x, dict) and x.get("id")]
    have = {x["id"] for x in out}
    return out + [x for x in left if x["id"] not in have]


def _view_note(place, left, swapped=None, job=True):
    """What the check did to a post, in his words ('' for nothing). `left`:
    viewLeftOut records. `swapped`: a seasonal post's photo was a spot shown
    lately -- True: another view of its job went on instead; False: there
    was none (`job` False: the photo belongs to no job)."""
    here = sum(1 for x in left if x.get("why") == "post")
    seen = len(left) - here
    plural = lambda n: "" if n == 1 else "s"       # noqa: E731
    where = "a spot already on another %s post in the last 3 months" % NAMES.get(place, "")
    out = ""
    if here and seen:
        out = "Left out %d photo%s taken from the same spot as another on this post, and %d from %s." % (
            here, plural(here), seen, where)
    elif here:
        out = "Left out %d photo%s taken from the same spot as another on this post." % (here, plural(here))
    elif seen:
        out = "Left out %d photo%s from %s." % (seen, plural(seen), where)
    if swapped is not None:
        out = (out + " " if out else "") + "Its photo's spot is already on another %s post in the last 3 months, " %             NAMES.get(place, "") + ("so it shows another view of the same job." if swapped else
                                    "and there's no other view of that job to use instead." if job else
                                    "and there's no other photo to use instead.")
    return out


def _view_fields(place, left):
    return {"viewNote": _view_note(place, left) or None, "viewLeftOut": left or None}


def _check_photos(db, cache, pid, d, posts, now, before=None, up_only=False):
    """(photos, gone) for post `d`: its photos (its own dicts, in order) less
    any from the same spot as one before it on the post, or as one its
    place shows before it (_shown)."""
    photos = [p for p in d.get("photos") or [] if isinstance(p, dict) and p.get("id")]
    if not photos:
        return list(d.get("photos") or []), []
    job = d.get("jobId") if d.get("kind") == "job" else None
    before = before or _post_time(d) or now
    rows = _sig_rows(db, [dict(p, job=job) if job else p for p in photos], cache, now)
    for i, r in enumerate(rows):
        r["_i"] = i
    shown = _sig_rows(db, _shown(posts, d.get("place"), before, pid, up_only), cache, now)
    kept, gone = photopick.fresh(rows, shown)
    return [photos[r["_i"]] for r in kept], gone


def _other_views(db, job, photos_by_job, skip):
    """A job's other After photos for a seasonal post, as post photos: the
    ones Claude looked at and picked first, then the rest, newest first."""
    rows = [p for p in photos_by_job.get(job) or [] if p["id"] not in skip]
    try:
        snap = db.collection("socialPicks").document(job).get()
        kept = (snap.to_dict() or {}) if snap.exists else {}
    except Exception as e:              # noqa: BLE001
        print("social: picks not read:", job, e)
        kept = {}
    first = (kept.get("photos") or []) if kept.get("looked") else []
    rows.sort(key=lambda p: (first.index(p["id"]) if p["id"] in first else len(first)))
    return [{"id": p["id"], "url": p["url"], "thumb": p["thumb"], "stage": "after"} for p in rows[:SWAP_MOST]]


def _idea_photo(db, cache, place, photo, posts, at, now, photos_by_job, pid=None):
    """(photo, note) for a seasonal post in `place` at `at`: its own photo,
    or when the place showed that spot in the last FEED_DAYS another view of
    the same job, or None (note says so)."""
    if not (isinstance(photo, dict) and photo.get("id")):
        return None, ""
    shown = _sig_rows(db, _shown(posts, place, at, pid), cache, now)
    first = _sig_rows(db, [dict(photo, stage=photo.get("stage") or "after")], cache, now)[0]
    if photopick.fresh([first], shown)[0]:
        return photo, ""
    job = first.get("job") or ""
    if not job:
        return None, _view_note(place, [], False, job=False)
    for alt in _other_views(db, job, photos_by_job, {photo["id"]}):
        row = _sig_rows(db, [dict(alt, job=job)], cache, now)[0]
        if photopick.fresh([row], shown)[0]:
            return dict(alt, job=job), _view_note(place, [], True)
    return None, _view_note(place, [], False)


def _job_post_photos(db, cache, got, place, jid, posts, at, now, pid=None):
    """(photos, left) for a job's post in `place` at `at`: the job's picks
    less any from a spot already on the post or shown there lately (_shown),
    as many as the place takes; `left` = viewLeftOut records."""
    d = {"kind": "job", "jobId": jid, "place": place, "at": at.isoformat(),
         "photos": [{k: p[k] for k in ("id", "url", "thumb", "stage")} for p in got["photos"]]}
    photos, gone = _check_photos(db, cache, pid, d, posts, now, before=at)
    # A pick past what the place takes was never going up, so it isn't said
    # to be left off (the next pick fills a place one left).
    room = PHOTOS[place]
    return photos[:room], _left([g for g in gone if g[0]["_i"] < room])


def _jobs(db, photos):
    """[(jobId, job, finished day)] -- finished, postable, with After photos."""
    out = []
    for s in db.collection("jobs").where("completedAt", ">=", "2000").stream():
        j = s.to_dict() or {}
        day = _finished(j)
        if day and photos.get(s.id):
            out.append((s.id, j, day))
    return out


NEVER_UP = ("notConnected", "missed", "failed")


def _used(db, now=None):
    """{place: {jobIds}}, {place: {ideaIds}} and every post by id -- from
    every post planned (a skipped one counts: he did not want it). One whose
    time passed without it going up (not hooked up, missed, failed) gives
    its job back, so hooking a place up later loses nothing."""
    now = now or _now()
    jobs = {p: set() for p in PLACES}
    ideas = {p: set() for p in PLACES}
    posts = {}
    for s in db.collection("socialPosts").stream():
        d = s.to_dict() or {}
        posts[s.id] = d
        place = d.get("place")
        if place not in jobs:
            continue
        if d.get("status") in NEVER_UP and (_parse(d.get("at")) or now) <= now:
            continue
        if d.get("jobId"):
            jobs[place].add(d["jobId"])
        if d.get("ideaId"):
            ideas[place].add(d["ideaId"])
    return jobs, ideas, posts


def _candidates(place, jobs, used, today):
    """The jobs that may go in `place`, in the order they should."""
    recent, older = [], []
    cut = (today - datetime.timedelta(days=RECENT_DAYS)).isoformat()
    for jid, j, day in jobs:
        if jid in used[place]:
            continue
        (recent if day >= cut else older).append((jid, j, day))
    recent.sort(key=lambda x: x[2])
    older.sort(key=lambda x: x[2], reverse=True)
    return recent + older


def _town(j):
    return str(j.get("city") or "").strip()[:60]


# ---------------------------------------------------------------- checks

MONEY = re.compile(r"[$＄]\s*\.?\d[\d,]*(\.\d+)?|\b\d[\d,]*(\.\d+)?\s?(k|grand|dollars?|bucks|usd)\b", re.I)
PHONE = re.compile(r"\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b")
NEVER_SAID = [
    (re.compile(r"\blicen[cs]ed\b", re.I), "says licensed (YD is insured, not licensed)"),
    (re.compile(r"\bsub-?contract", re.I), "talks about subcontractors"),
    (re.compile(r"\b(pressure|power)[- ]?wash", re.I), "talks about pressure washing (not a service YD sells)"),
    (re.compile(r"\bowner[- ]operated\b|\bthe owner\b|\bjonah\b", re.I), "speaks as the owner, not the company"),
    (re.compile(r"\bsmall (crew|team|company|business|outfit|operation)\b|\bfamily[- ](owned|run)\b|\bone[- ]man\b",
                re.I), "makes YD sound small"),
]
STREET_WORDS = r"(st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|way|blvd|cir|circle|pl|place|trl|trail|pkwy|hwy)"
COMMON = {"the", "and", "home", "house", "yard", "lawn", "garden", "patio", "wall", "stone", "properties", "property",
          "landscaping", "llc", "inc", "company", "group", "level", "top", "park", "lake", "hill", "hills", "view",
          "green", "brown", "white", "black", "young", "king", "wood", "woods", "rose", "stone"}


def problems(words, j=None):
    """Why these words may not go up by themselves ('' when they may)."""
    text = str(words or "")
    why = []
    if MONEY.search(text):
        why.append("gives a price")
    if PHONE.search(text):
        why.append("has a phone number in the words")
    for pat, what in NEVER_SAID:
        if pat.search(text):
            why.append(what)
    if j:
        low = " " + re.sub(r"[^a-z0-9]+", " ", text.lower()) + " "
        name = re.sub(r"[^a-z0-9]+", " ", str(j.get("customerName") or "").lower()).strip()
        business = str(j.get("business") or "").strip()
        parts = [w for w in name.split() if len(w) >= 4 and w not in COMMON]
        if name and (" " + name + " ") in low:
            why.append("names the customer")
        elif not business and parts and (" " + parts[-1] + " ") in low:
            why.append("names the customer")
        m = re.match(r"^\s*(\d+)\s+([A-Za-z]+)", str(j.get("address") or ""))
        if m:
            num, street = m.group(1), m.group(2).lower()
            if re.search(r"\b%s\s+%s\b" % (num, re.escape(street)), text, re.I) or \
                    (len(street) >= 4 and street not in COMMON and
                     re.search(r"\b%s\s+%s\b" % (re.escape(street), STREET_WORDS), text, re.I)):
                why.append("gives the customer's street")
    return "; ".join(dict.fromkeys(why))


def _clean(place, words):
    """A place's words tidied: no hashtags on Google or Nextdoor."""
    t = str(words or "").strip()
    if place in ("google", "nextdoor"):
        t = re.sub(r"(^|\s)#\w+", " ", t)
        t = re.sub(r"[ \t]{2,}", " ", t).strip()
    return t


def _words_for(place, got):
    """A place's words out of a job's words or a seasonal post. Instagram has
    none of its own: Facebook's fit it, hashtags and all, with no Claude call."""
    got = got or {}
    return _clean(place, got.get(place) or (got.get("facebook") if place == "instagram" else ""))


def _with_sign_off(place, words, cfg):
    sign = str(((cfg.get("signOff") or {}).get(place)) or "").strip()
    text = words + ("\n\n" + sign if sign and place != "google" else "")
    return text[:LIMITS[place]], sign


# ---------------------------------------------------------------- seasonal posts

IDEA_SYSTEM = (
    "You write social media posts for YD Exterior Visions LLC, a landscaping and hardscaping company serving Dane "
    "and Green County, Wisconsin (the Madison area): paver patios, retaining walls, walkways, fire pits, plantings "
    "and garden beds, mulch and rock, sod and seed, artificial turf, drainage, lawn care and snow removal. Job Hub "
    "posts them on a schedule on Facebook, Instagram, the Google Business Profile and Nextdoor in the weeks when there is no "
    "freshly finished job to show.\n\n"
    "Write the given number of posts for the given month, each on its own topic that fits that month in southern "
    "Wisconsin (what homeowners are thinking about then: fall clean-up and winter prep in autumn, snow removal "
    "and planning next year's project in winter, booking spring work early in late winter, spring clean-up and "
    "planting in spring, enjoying and caring for the yard in summer). Mix useful seasonal tips with what YD does; "
    "most should help a homeowner, not sell. For each post give:\n"
    "- topic: a few words, for Jonah's list.\n"
    "- facebook: friendly, 1-3 short paragraphs, one or two emojis at most, then 3-6 hashtags on their own line "
    "(e.g. #MadisonWI #Landscaping).\n"
    "- google: a Google Business Profile update, 60-140 words, plain and specific, words people search for, no "
    "hashtags, no emojis.\n"
    "- nextdoor: a neighbourly note, 50-110 words, no hashtags, no hard selling.\n"
    "- photo: the number of the listed photo of a past job that fits this post, or 0 when none fits. Only pick a "
    "photo that shows what the post is about.\n\n"
    "Rules, all of them: write as the company ('we'), never as one person; never name anyone. Never give a price, "
    "phone number, address or website (the app adds them). Never say licensed, never mention pressure washing or "
    "subcontractors, never "
    "call the company small, family-run or a one-man shop -- it is a growing company. Never invent facts: no years "
    "in business, numbers of projects, awards, reviews, guarantees or offers. 'Free estimates' is fine. Plain "
    "English, no jargon."
)

IDEA_SCHEMA = {
    "type": "object",
    "properties": {"ideas": {"type": "array", "items": {
        "type": "object",
        "properties": {"topic": {"type": "string"}, "facebook": {"type": "string"}, "google": {"type": "string"},
                       "nextdoor": {"type": "string"}, "photo": {"type": "integer"}},
        "required": ["topic", "facebook", "google", "nextdoor", "photo"],
        "additionalProperties": False,
    }}},
    "required": ["ideas"],
    "additionalProperties": False,
}


def _write_ideas(client, db, month, jobs, photos):
    """The month's seasonal posts (socialIdeas/{YYYY-MM}). Returns (ideas, usage)."""
    listed = []
    for jid, j, _ in sorted(jobs, key=lambda x: x[2], reverse=True)[:30]:
        est = j.get("estimate") or {}
        work = ", ".join(str((w or {}).get("title") or "")[:60] for w in (est.get("work") or [])[:4] if w) or \
            ", ".join(str(s) for s in (j.get("serviceTypes") or [])[:4])
        listed.append({"n": len(listed) + 1, "work": MONEY.sub("", work)[:200], "town": _town(j),
                       "photo": photos[jid][0], "jid": jid})
    first = datetime.date(int(month[:4]), int(month[5:7]), 1)
    ask = {"month": first.strftime("%B %Y"), "posts": IDEAS_PER_MONTH,
           "photos": [{"n": x["n"], "work": x["work"], "town": x["town"]} for x in listed]}
    resp = client.beta.messages.create(
        model=MODEL, max_tokens=12000, system=IDEA_SYSTEM,
        messages=[{"role": "user", "content": json.dumps(ask, ensure_ascii=False)}],
        thinking={"type": "adaptive"},
        output_config={"effort": "medium", "format": {"type": "json_schema", "schema": IDEA_SCHEMA}},
        betas=["server-side-fallback-2026-07-01"], fallbacks="default",
    )
    if resp.stop_reason == "refusal":
        return [], resp.usage
    text = next((b.text for b in resp.content if b.type == "text"), "")
    try:
        got = json.loads(text).get("ideas") or []
    except ValueError:
        return [], resp.usage
    ideas = []
    for i, x in enumerate(got[:IDEAS_PER_MONTH]):
        if not isinstance(x, dict):
            continue
        pick = next((p for p in listed if p["n"] == x.get("photo")), None)
        idea = {"id": "%s-%d" % (month, i + 1), "topic": str(x.get("topic") or "")[:80],
                "photo": {"id": pick["photo"]["id"], "url": pick["photo"]["url"], "thumb": pick["photo"]["thumb"],
                          "stage": "after", "job": pick["jid"]} if pick else None}
        for place in WRITTEN:
            idea[place] = _clean(place, x.get(place))[:LIMITS[place]]
        if all(idea[p] for p in WRITTEN):
            ideas.append(idea)
    if ideas:
        db.collection("socialIdeas").document(month).set({"ideas": ideas, "at": _now().isoformat(), "by": "Claude"})
    return ideas, resp.usage


# ---------------------------------------------------------------- Yard Talk


def _talk_photo(link, iid):
    """The post's share photo, from its page. False when the page isn't live;
    None when it has no photo."""
    try:
        r = requests.get(link, timeout=15, headers={"User-Agent": "YD Job Hub"})
    except requests.RequestException as e:
        print("social: yard talk page not read:", link, e)
        return False
    if r.status_code != 200:
        return False
    m = OG_IMAGE.search(r.text)
    url = unescape(m.group(1)).strip() if m else ""
    url = SITE + url if url.startswith("/") else url
    return {"id": iid, "url": url, "thumb": url} if url.startswith("https://") else None


def _talk_words(title, excerpt, link):
    """Plain code, no Claude call: the post's own title and short text, which
    were written for this. Instagram can't link from a caption, so it names
    the site; a link Nextdoor or Facebook shows opens the post."""
    lead = excerpt[:400].rsplit(" ", 1)[0] + "..." if len(excerpt) > 400 else excerpt
    head = "New on Yard Talk: %s" % title

    def lines(*parts):
        return "\n\n".join(x for x in parts if x)       # a post with no short text leaves no gap

    return {"facebook": lines(head, lead, "Read it here: " + link, YARD_TALK_TAGS),
            "instagram": lines(head, lead, "The whole post is on our website: ydexteriorvisions.com/yard-talk",
                               YARD_TALK_TAGS),
            "nextdoor": lines("We just put up a new post on our Yard Talk blog: " + title, lead, link)}


def yard_talk(cfg, used_ideas, now):
    """Yard Talk posts live on the site and still to be announced, oldest
    first, shaped as seasonal posts (ideaId yt-<address>), so the schedule, the
    checks and the Media tab treat them the same way. The site's own feed
    says what is live: a post waiting on his OK isn't in it, and nothing is
    announced before it can be read. settings/social.yardTalk false = off."""
    if cfg.get("yardTalk") is False:
        return []
    try:
        r = requests.get(YARD_TALK_FEED, timeout=15, headers={"User-Agent": "YD Job Hub"})
        if r.status_code >= 300:
            return []
        items = list(ET.fromstring(r.content).iter("item"))
    except (requests.RequestException, ET.ParseError) as e:
        print("social: yard talk feed not read:", e)
        return []
    cut = max(YARD_TALK_FROM, (now - datetime.timedelta(days=YARD_TALK_DAYS)).date().isoformat())
    places = [p for p in YARD_TALK_PLACES if _place_on(cfg, p)]
    out = []
    for item in items:
        title = str(item.findtext("title") or "").strip()
        excerpt = str(item.findtext("description") or "").strip()
        link = str(item.findtext("link") or "").strip()
        m = YARD_TALK_LINK.match(link)
        try:
            stamped = email.utils.parsedate_to_datetime(str(item.findtext("pubDate") or ""))
        except (TypeError, ValueError):
            continue
        when = stamped.astimezone(dg.TZ)
        # The cut goes by the date on the post, which is the feed's own: a post
        # dated the 4th reads as the evening of the 3rd in Madison's time, and
        # all four of the first batch were passed over that way.
        if not (title and m) or when > now or stamped.date().isoformat() < cut:
            continue
        iid = "yt-" + m.group(1)[:100]
        if all(iid in used_ideas[p] for p in places):
            continue
        photo = _talk_photo(link, iid)
        if photo is False:
            continue
        out.append((when, dict(_talk_words(title, excerpt, link), id=iid, topic=("Yard Talk: " + title)[:80],
                               photo=photo)))
    return [x for _, x in sorted(out, key=lambda y: y[0])]


def _talk_for(place, talk, used_ideas):
    """The Yard Talk post this place should have next. Instagram needs a photo."""
    return next((x for x in talk if x.get(place) and x["id"] not in used_ideas[place] and
                 (place != "instagram" or x.get("photo"))), None)


def _make_room(db, talk, times, existing, used_jobs, used_ideas, now):
    """The week ahead is planned days early, so a new Yard Talk post would wait
    a week behind it. It takes the next time instead: the post planned there
    comes off and its job goes back in line. One he changed or OK'd is his and
    stays, and nothing about to go up (the next hour) is touched."""
    soon = now + datetime.timedelta(hours=1)
    for place in YARD_TALK_PLACES:
        if not _talk_for(place, talk, used_ideas):
            continue
        for slot, at in times:
            if slot["place"] != place or at <= soon:
                continue
            pid = post_id(place, at)
            d = existing.get(pid)
            if d is None:
                break                   # an empty time: the post takes it
            if d.get("edited") or d.get("okAt") or d.get("kind") not in ("job", "idea") or \
                    str(d.get("ideaId") or "").startswith("yt-") or _parse(d.get("at")) != at or \
                    d.get("status") not in ("queued", "notConnected"):
                continue
            db.collection("socialPosts").document(pid).delete()
            del existing[pid]
            used_jobs[place].discard(d.get("jobId"))
            used_ideas[place].discard(d.get("ideaId"))
            break


# ---------------------------------------------------------------- planning


def plan(client, db=None, now=None, writes=WRITES_PER_RUN, budget_s=PLAN_BUDGET_S):
    """Fill every empty slot in the next HORIZON_DAYS days. Returns
    {planned, wrote, waiting}. Claude is asked only for words not yet
    written (a job's, or the month's seasonal posts), at most `writes` times
    and not after `budget_s` seconds (it rides on the summary run); a slot
    whose words are not written yet waits for the next run."""
    import posts
    import spend
    t0 = time.monotonic()
    db = db or _db()
    now = now or _now()
    cfg = settings(db)
    if not cfg.get("on"):
        return {"off": True}
    paused = str(cfg.get("pausedUntil") or "")
    start = max(now, _parse(cfg.get("from")) or now)
    end = now + datetime.timedelta(days=HORIZON_DAYS)
    times = [(s, at) for s, at in occurrences(cfg, start, end) if not (paused and at.date().isoformat() <= paused)]
    if not times:
        return {"planned": 0, "wrote": 0}
    photos = after_photos(db)
    jobs = _jobs(db, photos)
    used_jobs, used_ideas, existing = _used(db, now)
    hooked = _hooked(db, cfg)
    talk = yard_talk(cfg, used_ideas, now)
    _make_room(db, talk, times, existing, used_jobs, used_ideas, now)
    words_cache = {}
    ideas_by_month = {}
    pick_cache = {}
    sig_cache = {}
    planned, wrote, waiting, looks = [], 0, 0, LOOKS_PER_RUN
    stamp = _stamp()

    def words_of(jid, j):
        """The job's words; LATER when they are not written yet and this run
        may not ask Claude (the slot waits for the next run rather than
        taking a job further down the list); None when it cannot have any."""
        nonlocal wrote
        if jid in words_cache:
            return words_cache[jid]
        snap = db.collection("socialWords").document(jid).get()
        got = (snap.to_dict() or {}) if snap.exists else {}
        if got.get("facebook"):
            words_cache[jid] = got
            return got
        if got.get("error") and not (got.get("noWork") and posts.has_work(j)):
            words_cache[jid] = None
            return None
        if not may_ask():
            return LATER
        wrote += 1
        try:
            res, usage = posts.words(client, db, jid, j)
        except Exception as e:          # noqa: BLE001 -- Claude down: no more asking this run
            print("social: words not written for", jid, e)
            wrote = writes
            return LATER
        if usage is not None:
            spend.record(db, spend.today(), "social", posts.MODEL, usage)
        words_cache[jid] = res if isinstance(res, dict) and res.get("facebook") else None
        return words_cache[jid]

    def may_ask():
        return wrote < writes and time.monotonic() - t0 < budget_s and not spend.over_cap(db)

    def out_of_time():
        return time.monotonic() - t0 >= budget_s

    def picks_of(jid):
        """The job's photos. Past this run's looks or budget the plain order
        stands, and the post is looked at on a later run (_mend_photos)."""
        nonlocal looks
        if jid not in pick_cache:
            ask = client if looks > 0 and not out_of_time() and not spend.over_cap(db) else None
            got = job_picks(db, jid, ask)
            looks = 0 if got["failed"] else looks - 1 if got["asked"] else looks
            if got["usage"] is not None:
                spend.record(db, spend.today(), "social", MODEL, got["usage"])
            pick_cache[jid] = got
        return pick_cache[jid]

    def ideas_of(month):
        """The month's seasonal posts; [] (not kept) when they are not
        written yet and may not be this run."""
        nonlocal wrote
        if month in ideas_by_month:
            return ideas_by_month[month]
        snap = db.collection("socialIdeas").document(month).get()
        got = ((snap.to_dict() or {}).get("ideas") or []) if snap.exists else []
        if not got:
            if not may_ask():
                return []
            wrote += 1
            try:
                got, usage = _write_ideas(client, db, month, jobs, photos)
            except Exception as e:      # noqa: BLE001
                print("social: the month's posts not written:", month, e)
                wrote = writes
                return []
            if usage is not None:
                spend.record(db, spend.today(), "social", MODEL, usage)
        ideas_by_month[month] = got
        return got

    auto = cfg.get("auto") is not False
    for slot, at in times:
        place = slot["place"]
        pid = post_id(place, at)
        if pid in existing:
            continue
        rec, later = None, False
        news = _talk_for(place, talk, used_ideas)
        if news:
            words = _clean(place, news[place])
            rec = {"kind": "idea", "ideaId": news["id"], "topic": news["topic"], "words": words,
                   "photos": [news["photo"]] if news.get("photo") else [], "why": problems(words)}
            used_ideas[place].add(news["id"])
        for jid, j, day in () if rec else _candidates(place, jobs, used_jobs, now.date()):
            w = words_of(jid, j)
            if w is LATER:
                later = True
                break
            words = _words_for(place, w)
            if not words:
                continue
            if jid not in pick_cache and out_of_time():
                later = True            # this run rides on the summaries: the slot waits for the next one
                break
            got = picks_of(jid)
            if not got["photos"] and not got["held"]:
                continue
            shots, left = _job_post_photos(db, sig_cache, got, place, jid, existing, at, now)
            if got["photos"] and not shots:
                continue                # every view of it shown here lately (by seasonal posts)
            rec = {"kind": "job", "jobId": jid, "jobName": str(j.get("customerName") or "")[:80],
                   "jobNum": str(j.get("estimateNumber") or "")[:20] or None, "town": _town(j),
                   "finished": day, "words": words, "photos": shots, "photosLooked": got["looked"],
                   "photosLeftOut": got["left"], **_view_fields(place, left),
                   "why": "; ".join(x for x in (problems(words, j), got["held"]) if x)}
            used_jobs[place].add(jid)
            break
        if rec is None and not later:
            for idea in ideas_of(at.strftime("%Y-%m")):
                words = _words_for(place, idea)
                if idea.get("id") in used_ideas[place] or not words:
                    continue
                shot, note = _idea_photo(db, sig_cache, place, idea.get("photo"), existing, at, now, photos)
                # Its spot is on a post here lately and its job has no other
                # view: the next seasonal post, rather than one without a
                # photo. Instagram is photos: a post with none can't go there.
                if (idea.get("photo") or place == "instagram") and not shot:
                    continue
                rec = {"kind": "idea", "ideaId": idea["id"], "topic": idea.get("topic") or "", "words": words,
                       "photos": [shot] if shot else [], "viewNote": note or None, "why": problems(words)}
                used_ideas[place].add(idea["id"])
                break
        if rec is None:
            waiting += 1
            continue
        words = rec.pop("words")
        why = rec.pop("why")
        text, sign = _with_sign_off(place, words, cfg)
        held = why or ("" if auto else HELD_NO_AUTO)
        # A place not hooked up yet: the post is kept for him to copy, and
        # goes back in line by itself once the place is hooked up.
        off = "" if held or hooked[place] else "%s isn't hooked up yet" % NAMES[place]
        doc = dict(rec, place=place, at=at.isoformat(), day=at.date().isoformat(), slotId=slot["id"],
                   words=words, signOff=sign if place != "google" else "", text=text,
                   status="held" if held else "notConnected" if off else "queued", heldWhy=held or None, tries=0,
                   error=off or None, createdAt=stamp, updatedAt=stamp, by="Job Hub")
        doc.setdefault("jobId", None)
        doc.setdefault("ideaId", None)
        try:
            db.collection("socialPosts").document(pid).create(doc)
        except AlreadyExists:
            continue
        existing[pid] = doc
        planned.append(pid)
    mended = _mend_photos(db, existing, planned, picks_of, out_of_time, now,
                          lambda got, place, jid, at, pid: _job_post_photos(db, sig_cache, got, place, jid, existing,
                                                                              at, now, pid))
    rechecked = _recheck_photos(db, existing, now, sig_cache, photos, out_of_time)
    _set(db, {"plannedAt": now.isoformat(), "planWaiting": waiting})
    print("social: planned", len(planned), "wrote", wrote, "waiting", waiting, "photos mended", mended,
          "same-spot rechecked", rechecked)
    return {"planned": len(planned), "wrote": wrote, "waiting": waiting, "ids": planned, "mended": mended,
            "rechecked": rechecked}


def _mend_photos(db, existing, planned, picks_of, out_of_time, now, check=None):
    """A job's post not up yet whose photos Claude hasn't looked at: planned
    before this way of picking (Jonah, 6 Nov 2026: four shots of one spot), or
    when Claude couldn't be asked. It takes the job's picks, unless he changed
    the post (`edited`) or gave it his OK (`okAt`): those stand. `check`
    (got, place, jobId, at, pid) -> (photos, note) holds the picks to the
    same-spot check (_job_post_photos): -> (photos, viewLeftOut records)."""
    mended = 0
    wanted = ("queued", "held", "notConnected", "ready")

    def mine(d):
        status = d.get("status")
        return d.get("kind") == "job" and d.get("jobId") and d.get("place") in PLACES and status in wanted and \
            not d.get("edited") and not d.get("okAt") and not d.get("photosLooked") and \
            (status == "ready" or (_parse(d.get("at")) or now) > now)

    for pid, d in list(existing.items()):
        if pid in planned or not mine(d):
            continue
        if out_of_time():
            break
        got = picks_of(d["jobId"])
        if not got["photos"] and not got["held"]:
            continue
        photos, left = _post_photos(got, d["place"]), []
        if check is not None:
            photos, left = check(got, d["place"], d["jobId"], _parse(d.get("at")) or now, pid)
            if got["photos"] and not photos:
                photos, left = _post_photos(got, d["place"]), []    # the post stands; nothing better to put on it
        # Picking can take a while, and this post may have gone up or been
        # changed meanwhile: only as it stands now does it take the picks.
        ref = db.collection("socialPosts").document(pid)
        snap = ref.get()
        now_d = (snap.to_dict() or {}) if snap.exists else {}
        if not mine(now_d):
            continue
        if "photosLooked" in now_d and bool(now_d["photosLooked"]) == got["looked"] and \
                [p.get("id") for p in now_d.get("photos") or []] == [p["id"] for p in photos]:
            continue
        patch = dict(_view_fields(d["place"], left), photos=photos, photosLooked=got["looked"],
                     photosLeftOut=got["left"], updatedAt=_stamp())
        if got["held"] and now_d.get("status") in ("queued", "notConnected"):
            patch.update(status="held", heldWhy=got["held"])
        ref.set(patch, merge=True)
        d.update(patch)
        mended += 1
    return mended


def _hands_off(d):
    """A post he changed (`edited`: words or photos; photosByHand), or gave
    his OK as it stood (`okAt`): it goes up as he saw it, as _mend_photos
    leaves it. Photos he picked before photosByHand existed only say edited."""
    return bool(d.get("photosByHand") or d.get("edited") or d.get("okAt"))


def _recheck_photos(db, existing, now, sig_cache, photos_by_job, out_of_time):
    """Every post not up yet, place by place in the order they go up, held
    to the same-spot check against what goes up before it: planned before
    the check, or since another post took a spot first. Not one he changed
    or OK'd (_hands_off). A job's post the check would leave with no photo
    stands as it is. A seasonal post whose photo goes takes another view of
    its job; with none, one in line is taken off (the next plan fills the
    slot with another post) and one held for his OK stays, saying why.
    Returns how many changed."""
    live = ("queued", "held", "notConnected")
    todo = sorted(((pid, d) for pid, d in existing.items()
                   if d.get("place") in PLACES and d.get("status") in live and d.get("photos") and
                   not _hands_off(d) and (_parse(d.get("at")) or now) > now),
                  key=lambda x: (_parse(x[1].get("at")) or now, x[0]))
    changed = 0
    for pid, d in todo:
        if out_of_time():
            break
        place, at = d["place"], _parse(d.get("at")) or now
        was = [p for p in d.get("photos") or [] if isinstance(p, dict)]
        photos, gone = _check_photos(db, sig_cache, pid, d, existing, now, before=at)
        if not gone:
            continue
        patch, drop = None, False
        if photos:
            left = _more_left(d.get("viewLeftOut"), _left(gone))
            patch = dict(_view_fields(place, left), photos=photos)
        elif d.get("kind") == "idea" and was:
            alt, note = _idea_photo(db, sig_cache, place, was[0], existing, at, now, photos_by_job, pid)
            if alt:
                patch = {"photos": [alt], "viewNote": note, "viewLeftOut": None}
            elif d.get("status") == "held":
                patch = {"viewNote": note} if note != d.get("viewNote") else None
            else:
                drop = True
        if patch is None and not drop:
            continue                    # a job's post without its photos says nothing: it stands
        # As the post stands now: it may have gone up, or he may have
        # changed it, while this ran.
        ref = db.collection("socialPosts").document(pid)
        snap = ref.get()
        now_d = (snap.to_dict() or {}) if snap.exists else {}
        if now_d.get("status") not in live or _hands_off(now_d) or \
                [p.get("id") for p in now_d.get("photos") or [] if isinstance(p, dict)] != [p.get("id") for p in was]:
            continue
        if drop:
            ref.delete()
            existing.pop(pid, None)
            print("social: seasonal post taken off, its photo's spot is on another post lately:", pid)
        else:
            patch["updatedAt"] = _stamp()
            ref.set(patch, merge=True)
            d.update(patch)
        changed += 1
    return changed


def same_spot_look(db=None, now=None):
    """What the same-spot check finds now, changing nothing but photoSigs
    (POST /social/same-spot, the owner's): for each post up or planned in
    the last FEED_DAYS or to come, the photos it would leave off and why;
    and the photos next week's Google post would add to the profile, with
    those it would pass over."""
    db = db or _db()
    now = now or _now()
    posts = {s.id: (s.to_dict() or {}) for s in db.collection("socialPosts").stream()}
    cache, out = {}, []
    since = now - datetime.timedelta(days=FEED_DAYS)
    for pid, d in sorted(posts.items(), key=lambda x: (_post_time(x[1]) or now, x[0])):
        t = _post_time(d)
        if d.get("status") not in SHOWN or not d.get("photos") or t is None or t < since:
            continue
        photos, gone = _check_photos(db, cache, pid, d, posts, now, before=t)
        out.append({"id": pid, "place": d.get("place"), "at": t.isoformat(), "status": d.get("status"),
                    "byHand": _hands_off(d), "keep": [p.get("id") for p in photos],
                    "gone": [[g[0]["id"], g[1]["id"], g[2]] for g in gone]})
    picks, same = _gallery_picks(db, settings(db).get("gPhotos") or {}, now)
    return {"posts": out, "gallery": {"picks": [p["id"] for p in picks], "same": [list(x) for x in same]}}


# The Google profile's photos from one spot put on before the check (Jonah,
# 4 Dec 2026, "Yes, list them"): listed for him to OK, never taken off here.
REPEATS_PAGES = 20      # pages of 100 of the profile's photos read at most


def _profile_media(where):
    """The profile's photos as Google lists them: [{name, sourceUrl,
    googleUrl, thumb, views, made}]. Raises NotConnected / Retry /
    RuntimeError, as posting does."""
    h = {"Authorization": "Bearer " + _gtoken()}
    out, token = [], None
    for _ in range(REPEATS_PAGES):
        params = {"pageSize": 100}
        if token:
            params["pageToken"] = token
        try:
            r = requests.get(GBP_V4 + where + "/media", headers=h, params=params, timeout=60)
        except requests.RequestException as e:
            raise Retry("Google could not be reached (%s)" % e)
        if r.status_code >= 300:
            raise _g_error(r)
        got = r.json() or {}
        for m in got.get("mediaItems") or []:
            if m.get("mediaFormat", "PHOTO") != "PHOTO":
                continue
            try:
                views = int((m.get("insights") or {}).get("viewCount") or 0)
            except (TypeError, ValueError):
                views = 0
            out.append({"name": str(m.get("name") or ""), "sourceUrl": str(m.get("sourceUrl") or ""),
                        "googleUrl": str(m.get("googleUrl") or ""),
                        "thumb": str(m.get("thumbnailUrl") or m.get("googleUrl") or ""),
                        "views": views, "made": str(m.get("createTime") or "")})
        token = got.get("nextPageToken")
        if not token:
            break
    return out


def _match_media(photos, media):
    """({photoId: Google's item}, {photoId: "address" | "look"}) for the
    photos Job Hub put on the profile: by the address Job Hub gave Google
    (sourceUrl), when Google gives it back; else, among the photos added
    that day, the one whose colours read nearest Google's own copy."""
    found, how = {}, {}
    by_url = {m["sourceUrl"]: m for m in media if m["sourceUrl"]}
    for p in photos:
        m = by_url.get(p.get("url") or "")
        if m:
            found[p["id"]], how[p["id"]] = m, "address"
    taken = {m["name"] for m in found.values()}
    days = {}
    for m in media:
        t = _parse(m["made"]) if m["name"] not in taken and m["thumb"].startswith("https://") else None
        if t:
            days.setdefault(t.date().isoformat(), []).append(m)
    want = [p for p in photos if p["id"] not in found and p.get("sig") and days.get(p.get("added"))]
    need = {m["name"]: m for p in want for m in days[p["added"]]}

    def read(m):
        raw = _fetch(m["thumb"])
        try:
            return m["name"], (photopick.signature(raw) if raw else None)
        except Exception:               # noqa: BLE001 -- unreadable: not matched by its look
            return m["name"], None
    sigs = dict(_side_by_side(read, list(need.values()))) if need else {}
    pairs = []
    for p in want:
        for m in days[p["added"]]:
            s = sigs.get(m["name"])
            d = photopick.apart({"sig": p["sig"]}, {"sig": s}) if s else 1.0
            if d < photopick.ALIKE:
                pairs.append((d, p["id"], m["name"]))
    used = set()
    for d, pid, name in sorted(pairs):
        if pid in found or name in used:
            continue
        found[pid], how[pid] = need[name], "look"
        used.add(name)
    return found, how


def profile_repeats(db=None, now=None):
    """The photos Job Hub put on the Google profile (gPhotos), grouped by
    spot (photopick.same_spot), each looked up among the profile's photos:
    still there, its views, Google's name for it. In a group the one Google
    has shown most stays (`keep`); the others (`extra`) are what would come
    off. Changes nothing but photoSigs (POST /social/profile-repeats, the
    owner's)."""
    db = db or _db()
    now = now or _now()
    cfg = settings(db)
    added = {pid: day for pid, day in (cfg.get("gPhotos") or {}).items() if _on_profile(day)}

    def read(pid):
        try:
            s = db.collection("jobPhotos").document(pid).get()
            return pid, ((s.to_dict() or {}) if s.exists else None)
        except Exception as e:          # noqa: BLE001 -- counted as unread, not lost
            print("social: profile photo not read:", pid, e)
            return pid, None
    docs = dict(_side_by_side(read, sorted(added))) if added else {}
    photos = [{"id": pid, "job": str(d.get("jobId") or ""), "stage": str(d.get("stage") or ""),
               "at": str(d.get("at") or ""), "url": str(d.get("url") or ""),
               "thumb": str(d.get("thumbUrl") or d.get("url") or ""), "added": added[pid]}
              for pid, d in sorted(docs.items()) if d]
    for row, p in zip(_sig_rows(db, photos, {}, now), photos):
        p["sig"] = row.get("sig")
    # One group per spot: a photo joins a group when it reads like any in it.
    top = {p["id"]: p["id"] for p in photos}

    def head(x):
        while top[x] != x:
            top[x] = top[top[x]]
            x = top[x]
        return x
    for i, a in enumerate(photos):
        for b in photos[i + 1:]:
            if photopick.same_spot(a, b):
                top[head(a["id"])] = head(b["id"])
    groups = {}
    for p in photos:
        groups.setdefault(head(p["id"]), []).append(p)
    g = cfg.get("google") or {}
    media, error = [], None
    if g.get("ok") and g.get("account") and g.get("location"):
        try:
            media = _profile_media(g["account"] + "/" + g["location"])
        except (NotConnected, Retry, RuntimeError) as e:
            error = str(e)[:300]
    else:
        error = "Google Business Profile isn't hooked up"
    found, how = _match_media(photos, media) if media else ({}, {})

    def member(p):
        m = found.get(p["id"])
        return {"id": p["id"], "job": p["job"], "stage": p["stage"], "at": p["at"], "added": p["added"],
                "thumb": p["thumb"], "onGoogle": None if error else bool(m), "how": how.get(p["id"]),
                "media": m["name"] if m else None, "views": m["views"] if m else None,
                "googleUrl": m["googleUrl"] if m else None, "made": m["made"] if m else None}
    out, extra = [], 0
    for lst in groups.values():
        if len(lst) < 2:
            continue
        rows = [member(p) for p in lst]
        there = [r for r in rows if r["onGoogle"] is not False]
        if len(there) < 2:
            continue                    # one or none left on the profile: nothing repeats
        # The one Google has shown most stays; then the first one put on.
        there.sort(key=lambda r: (-(r["views"] or 0), r["made"] or r["added"], r["id"]))
        out.append({"job": lst[0]["job"], "stage": lst[0]["stage"], "keep": there[0], "extra": there[1:],
                    "gone": [r for r in rows if r["onGoogle"] is False]})
        extra += len(there) - 1
    out.sort(key=lambda x: (x["job"], x["keep"]["added"]))
    return {"onProfile": len(added), "read": len(photos), "groups": out, "extra": extra,
            "google": {"listed": len(media), "matched": len(found),
                       "byAddress": sum(1 for v in how.values() if v == "address"),
                       "byLook": sum(1 for v in how.values() if v == "look"), "error": error}}


def take_off_repeat(db=None, pid="", now=None):
    """Takes one photo off the Google profile (POST /social/profile-repeat-off,
    the owner's, his OK given for that photo): only when, looked at again
    now, it is one of profile_repeats' `extra` -- never the one that stays,
    never one Google can't be read for. Marked "same <day>" in gPhotos so
    the weekly photos never put it back; gPhotosOff keeps what came off."""
    db = db or _db()
    now = now or _now()
    rep = profile_repeats(db, now)
    if rep["google"]["error"]:
        return {"error": "Google can't be read just now: " + rep["google"]["error"]}
    hit = next((x for g in rep["groups"] for x in g["extra"] if x["id"] == pid and x.get("media")), None)
    if not hit:
        return {"error": "That photo isn't one of the repeats on the profile now, so it was left alone"}
    g = settings(db).get("google") or {}
    if not hit["media"].startswith(g.get("account", "?") + "/" + g.get("location", "?") + "/media/"):
        return {"error": "That photo isn't on this profile"}
    try:
        r = requests.delete(GBP_V4 + hit["media"], headers={"Authorization": "Bearer " + _gtoken()}, timeout=60)
    except requests.RequestException as e:
        return {"error": "Google could not be reached (%s)" % e}
    except (NotConnected, Retry) as e:
        return {"error": str(e)}
    if r.status_code >= 300:
        return {"error": str(_g_error(r))}
    day = now.date().isoformat()
    _set(db, {"gPhotos": {pid: "same " + day},
              "gPhotosOff": {pid: {"media": hit["media"], "at": now.isoformat(), "views": hit.get("views")}}})
    return {"ok": True, "id": pid, "media": hit["media"]}


def _hooked(db, cfg):
    """Which places a post can go up in now. Nextdoor always: he posts it
    from Job Hub."""
    fb = _fb_doc(db)
    return {"facebook": bool(fb.get("pageToken")), "instagram": bool(fb.get("pageToken") and fb.get("igId")),
            "google": bool((cfg.get("google") or {}).get("ok")), "nextdoor": True}


def tell_tomorrow(db=None, people=None, now=None):
    """The evening heads-up: what goes up tomorrow, so he can change or stop
    one first. Once a day. Not a post in a place not hooked up yet: it can't
    go up anyway."""
    db = db or _db()
    now = now or _now()
    cfg = settings(db)
    if not cfg.get("on"):
        return []
    hooked = _hooked(db, cfg)
    tomorrow = (now + datetime.timedelta(days=1)).date().isoformat()
    rows = []
    for s in db.collection("socialPosts").where("day", "==", tomorrow).stream():
        d = s.to_dict() or {}
        if d.get("status") in ("queued", "held") and hooked.get(d.get("place")):
            rows.append(d)
    if not rows or not _claim(db, "social_tomorrow_" + tomorrow, now):
        return []
    rows.sort(key=lambda d: d.get("at") or "")
    held = [d for d in rows if d.get("status") == "held"]
    bits = []
    for d in rows:
        t = _parse(d.get("at"))
        when = (t.strftime("%I:%M %p").lstrip("0").lower() if t else "")
        what = ("%s in %s" % (_short_work(d), d["town"]) if d.get("town") else _short_work(d))
        bits.append("%s %s — %s" % (NAMES.get(d.get("place"), ""), when, what))
    title = "\U0001F4E3 Tomorrow's posts" + (" — %d waiting for your OK" % len(held) if held else "")
    return _push(db, people, title, "; ".join(bits) + ". Tap to check or change them.", "yd-social-tomorrow")


def _short_work(d):
    if d.get("kind") == "idea":
        return d.get("topic") or "a seasonal post"
    if d.get("kind") == "own":
        return "your post"
    return "a finished job"


# ---------------------------------------------------------------- posting


class NotConnected(Exception):
    pass


class Retry(Exception):
    pass


def publish_due(db=None, people=None, now=None):
    """Every post whose time has come goes up (the five-minute run)."""
    db = db or _db()
    now = now or _now()
    cfg = settings(db)
    if not cfg.get("on"):
        return []
    paused = str(cfg.get("pausedUntil") or "")
    auto = cfg.get("auto") is not False
    if auto:
        # Switched back on: the posts held only because it was off go back in
        # line (one he held himself, or one with words to check, stays held).
        for s in db.collection("socialPosts").where("status", "==", "held").stream():
            if (s.to_dict() or {}).get("heldWhy") == HELD_NO_AUTO:
                s.reference.set({"status": "queued", "heldWhy": None, "updatedAt": _stamp()}, merge=True)
    sent = []
    # A run that died part way through a post (Cloud Run stopped, a crash)
    # left it 'Going up…' for good. Taken again blind it could go up twice,
    # so it turns 'Didn't go up' with words to look first, and he is told.
    for s in db.collection("socialPosts").where("status", "==", "posting").stream():
        d = s.to_dict() or {}
        began = _parse(d.get("postingAt"))
        if began and now - began > STUCK:
            s.reference.set({"status": "failed", "error": MAYBE_UP % NAMES.get(d.get("place"), "It"),
                             "updatedAt": _stamp()}, merge=True)
            sent.extend(_failed(db, people, d, "Job Hub lost track while putting it up", False) or [])
    for s in db.collection("socialPosts").where("status", "==", "queued").stream():
        d = s.to_dict() or {}
        # "Each waits for my OK": a post already in line when he switched it
        # off waits for his OK too (plan() holds the ones it makes after).
        if not auto and not d.get("okAt"):
            s.reference.set({"status": "held", "heldWhy": HELD_NO_AUTO, "updatedAt": _stamp()}, merge=True)
            continue
        at = _parse(d.get("at"))
        if not at or at > now:
            continue
        if paused and at.date().isoformat() <= paused:
            continue
        if now - at > LATE:
            s.reference.set({"status": "missed", "updatedAt": _stamp()}, merge=True)
            continue
        sent.extend(publish(db, s.id, people=people, now=now) or [])
    return sent


def _take(db, pid, now, statuses=("queued",)):
    """Claim the post for this run (queued -> posting), in a transaction: two
    runs that overlap never put it up twice. A post left 'posting' for over
    15 minutes (a run that died) is taken again."""
    ref = db.collection("socialPosts").document(pid)

    @firestore.transactional
    def take(tx):
        snap = ref.get(transaction=tx)
        if not snap.exists:
            return None
        d = snap.to_dict() or {}
        stale = d.get("status") == "posting" and \
            (now - (_parse(d.get("postingAt")) or now)) > datetime.timedelta(minutes=15)
        if d.get("status") not in statuses and not stale:
            return None
        tx.update(ref, {"status": "posting", "postingAt": now.isoformat()})
        return d

    return take(db.transaction())


def publish(db, pid, people=None, now=None, by_hand=False):
    """Put one post up now. Returns what was told."""
    now = now or _now()
    d = _take(db, pid, now, ("queued", "held", "failed", "notConnected", "missed") if by_hand else ("queued",))
    if d is None:
        return []
    ref = db.collection("socialPosts").document(pid)
    place = d.get("place")
    _last_look(db, pid, d, ref, now)
    try:
        if place == "facebook":
            done = fb_post(db, d)
        elif place == "instagram":
            done = ig_post(db, d)
        elif place == "google":
            done = google_post(db, d, now)
        elif place == "nextdoor":
            # Nextdoor keeps its Publish API from a business promoting itself:
            # the post is ready for him at the top of the Media tab, one tap
            # from Nextdoor (Jonah, 9 Nov 2026: not on Home).
            ref.set({"status": "ready", "readyAt": now.isoformat(), "updatedAt": _stamp()}, merge=True)
            if by_hand:
                return []
            return _push(db, people, "\U0001F4E3 Nextdoor post ready",
                         "It's in Media: one tap opens Nextdoor with the words already in.",
                         "yd-social-nextdoor", opens="nextdoor")
        else:
            raise RuntimeError("no such place")
    except NotConnected as e:
        ref.set({"status": "notConnected", "error": str(e), "updatedAt": _stamp()}, merge=True)
        # A queued post is only for a place that was hooked up: refused now
        # (a token run out, a permission taken away), so he is told -- once a
        # day per place -- rather than its posts quietly stopping.
        # A place never hooked up ("... isn't hooked up yet": a held post he
        # OK'd goes in line whatever the place) is no news -- the post just
        # waits as Not hooked up, as planned ones do.
        if by_hand or str(e).endswith("hooked up yet") or \
                not _claim(db, "social_nc_%s_%s" % (place, now.astimezone(dg.TZ).date().isoformat()), now):
            return []
        return _push(db, people, "⚠️ %s needs hooking up again" % NAMES.get(place, "A place"),
                     str(e)[:140] + " — its posts wait until then. Tap to see.", "yd-social-failed")
    except Retry as e:
        tries = int(d.get("tries") or 0) + 1
        ref.set({"status": "queued" if tries < MAX_TRIES else "failed", "tries": tries, "error": str(e),
                 "updatedAt": _stamp()}, merge=True)
        if tries < MAX_TRIES:
            return []
        return _failed(db, people, d, str(e), by_hand)
    except Exception as e:              # noqa: BLE001 -- told, not lost
        print("social: post failed", pid, e)
        ref.set({"status": "failed", "tries": int(d.get("tries") or 0) + 1, "error": str(e)[:400],
                 "updatedAt": _stamp()}, merge=True)
        return _failed(db, people, d, str(e), by_hand)
    ref.set(dict(done, status="posted", postedAt=now.isoformat(), error=None, updatedAt=_stamp()), merge=True)
    print("social: posted", pid, done.get("link"))
    if place == "instagram" and done.get("postId"):
        # The business account likes it straight away (like_new never raises:
        # the post is up whatever the like does).
        like_new(db, now, just=done["postId"])
    return [{"posted": pid, "link": done.get("link")}]


def _last_look(db, pid, d, ref, now):
    """The same-spot check once more as a post goes up, on what is up by now:
    one photo from the same spot as another on it comes off, and so does one
    its place showed in the last FEED_DAYS while another photo is left. It
    never leaves a post without a photo, never changes a post he changed or
    OK'd (_hands_off), and never stops a post going up. Changes `d`."""
    if _hands_off(d) or not d.get("photos"):
        return
    try:
        posts = {s.id: (s.to_dict() or {}) for s in
                 db.collection("socialPosts").where("place", "==", d.get("place")).stream()}
        cache = {}
        photos, gone = _check_photos(db, cache, pid, d, posts, now, before=now, up_only=True)
        if not photos:
            # Everything on it went up here lately: the repeats of the post
            # itself still come off, the rest stays.
            photos, gone = _check_photos(db, cache, pid, d, {}, now, before=now, up_only=True)
        if not gone or not photos:
            return
        patch = dict(_view_fields(d.get("place"), _more_left(d.get("viewLeftOut"), _left(gone))), photos=photos)
        ref.set(dict(patch, updatedAt=_stamp()), merge=True)
        d.update(patch)
        print("social: same-spot check as it went up:", pid, patch["viewNote"])
    except Exception as e:              # noqa: BLE001 -- a check never stops a post
        print("social: same-spot check skipped for", pid, e)


def _failed(db, people, d, why, by_hand):
    if by_hand:
        return []
    return _push(db, people, "⚠️ %s post didn't go up" % NAMES.get(d.get("place"), "A"),
                 str(why)[:150] + " — tap to see it.", "yd-social-failed")


# ---------------------------------------------------------------- Facebook


def _fb_doc(db):
    snap = db.collection(FB_DOC[0]).document(FB_DOC[1]).get()
    return (snap.to_dict() or {}) if snap.exists else {}


def _fb_error(r, who="Facebook"):
    """Graph's answer -> NotConnected (token or permission), Retry (their
    trouble or a limit), else an error with its words."""
    try:
        err = (r.json() or {}).get("error") or {}
    except ValueError:
        err = {}
    code = err.get("code")
    msg = str(err.get("message") or r.text[:200])
    if code in (190, 102) or (code in (10, 200, 3) and "permission" in msg.lower()) or r.status_code == 401:
        return NotConnected("%s needs hooking up again (%s)" % (who, msg[:160]))
    if r.status_code >= 500 or code in (1, 2, 4, 17, 32, 341, 368, 613):
        return Retry("%s said: %s" % (who, msg[:200]))
    return RuntimeError("%s said: %s" % (who, msg[:300]))


def fb_post(db, d):
    fb = _fb_doc(db)
    page, token = fb.get("pageId"), fb.get("pageToken")
    if not (page and token):
        raise NotConnected("Facebook isn't hooked up yet")
    name = next((p.get("name") for p in (fb.get("pages") or []) if p.get("id") == page), "")
    if not _business_page(name):
        raise NotConnected("Facebook is hooked to %s, not the business Page — hook up again and tick %s"
                           % (name or "another Page", BUSINESS_PAGE_NAME))
    text = str(d.get("text") or "")[:LIMITS["facebook"]]
    photos = [p for p in (d.get("photos") or []) if str((p or {}).get("url") or "").startswith("https://")][:4]
    try:
        if not photos:
            r = requests.post("%s/%s/feed" % (GRAPH, page), data={"message": text, "access_token": token}, timeout=60)
        elif len(photos) == 1:
            r = requests.post("%s/%s/photos" % (GRAPH, page),
                              data={"url": photos[0]["url"], "message": text, "access_token": token}, timeout=120)
        else:
            ids = []
            for p in photos:
                u = requests.post("%s/%s/photos" % (GRAPH, page),
                                  data={"url": p["url"], "published": "false", "access_token": token}, timeout=120)
                if u.status_code >= 300 or not (u.json() or {}).get("id"):
                    raise _fb_error(u)
                ids.append(u.json()["id"])
            data = {"message": text, "access_token": token}
            for i, fid in enumerate(ids):
                data["attached_media[%d]" % i] = json.dumps({"media_fbid": fid})
            r = requests.post("%s/%s/feed" % (GRAPH, page), data=data, timeout=60)
    except requests.ReadTimeout:
        # Sent, but no answer came: Facebook may have put it up. Retried
        # blind it could go up twice, so the Page is looked at first.
        found = _fb_find(page, token, text)
        if found:
            return {"postId": found, "link": "https://www.facebook.com/" + found}
        raise RuntimeError(MAYBE_UP % "Facebook")
    except requests.RequestException as e:
        raise Retry("Facebook could not be reached (%s)" % e)
    if r.status_code >= 300:
        raise _fb_error(r)
    got = r.json() or {}
    post = got.get("post_id") or got.get("id") or ""
    return {"postId": post, "link": "https://www.facebook.com/" + post if post else None}


def _fb_find(page, token, text):
    """The id of a post on the Page in the last half hour with these very
    words, else None (also when the Page can't be read)."""
    try:
        r = requests.get("%s/%s/posts" % (GRAPH, page), timeout=30,
                         params={"fields": "id,message,created_time", "limit": 10, "access_token": token})
        if r.status_code >= 300:
            return None
        since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
        for p in (r.json() or {}).get("data") or []:
            made = _parse(str(p.get("created_time") or "").replace("+0000", "+00:00"))
            if (p.get("message") or "").strip() == text.strip() and made and made >= since:
                return p.get("id")
    except (requests.RequestException, ValueError):
        return None
    return None


# ---------------------------------------------------------------- Instagram


def _ig_image(p):
    """A public address Instagram will take for this photo. Instagram fetches
    it itself and refuses anything but a JPEG between 4:5 upright and 1.91:1
    wide, and a phone's upright photo (3:4) is a little too tall. Those are cut
    to fit, keeping the middle, and kept in Storage (socialCrops/) with a key
    in the address, as the job photos' own addresses have."""
    from PIL import Image, ImageOps
    url = p["url"]
    try:
        r = requests.get(url, timeout=60)
    except requests.RequestException as e:
        raise Retry("The photo could not be read (%s)" % e)
    if r.status_code >= 300:
        raise RuntimeError("The photo could not be read (it answered %s)" % r.status_code)
    im = Image.open(io.BytesIO(r.content))
    fmt = im.format
    im = ImageOps.exif_transpose(im)
    w, h = im.size
    shape = w / h
    if fmt == "JPEG" and IG_TALLEST <= shape <= IG_WIDEST:
        return url
    box = (0, 0, w, h)
    if shape < IG_TALLEST:
        keep = round(w / IG_TALLEST)
        box = (0, (h - keep) // 2, w, (h - keep) // 2 + keep)
    elif shape > IG_WIDEST:
        keep = round(h * IG_WIDEST)
        box = ((w - keep) // 2, 0, (w - keep) // 2 + keep, h)
    out = io.BytesIO()
    im.crop(box).convert("RGB").save(out, "JPEG", quality=90)
    return _keep_crop(p.get("id"), out.getvalue())


def _keep_crop(pid, raw):
    import receipts
    path = "socialCrops/%s.jpg" % re.sub(r"[^A-Za-z0-9_-]", "", str(pid or "photo"))
    key = str(uuid.uuid4())
    blob = receipts._bucket().blob(path)
    blob.metadata = {"firebaseStorageDownloadTokens": key}
    blob.upload_from_string(raw, content_type="image/jpeg")
    return "https://firebasestorage.googleapis.com/v0/b/%s/o/%s?alt=media&token=%s" % (
        receipts.STORAGE_BUCKET, urllib.parse.quote(path, safe=""), key)


def _ig_box(ig, token, params):
    """One Instagram 'container'. Nothing is up yet, so a failure here is safe
    to try again."""
    try:
        r = requests.post("%s/%s/media" % (GRAPH, ig), data=dict(params, access_token=token), timeout=120)
    except requests.RequestException as e:
        raise Retry("Instagram could not be reached (%s)" % e)
    if r.status_code >= 300 or not (r.json() or {}).get("id"):
        raise _fb_error(r, "Instagram")
    return r.json()["id"]


def _ig_wait(box, token):
    """Instagram fetches the photo in its own time: it must say FINISHED before
    the post can go up."""
    for _ in range(IG_WAIT_TRIES):
        try:
            r = requests.get("%s/%s" % (GRAPH, box), params={"fields": "status_code,status", "access_token": token},
                             timeout=30)
        except requests.RequestException as e:
            raise Retry("Instagram could not be reached (%s)" % e)
        if r.status_code >= 300:
            raise _fb_error(r, "Instagram")
        got = r.json() or {}
        if got.get("status_code") in ("FINISHED", "PUBLISHED"):
            return
        if got.get("status_code") in ("ERROR", "EXPIRED"):
            raise RuntimeError("Instagram wouldn't take the photo: %s" % str(got.get("status") or "")[:200])
        time.sleep(3)
    raise Retry("Instagram is still working on the photos")


def ig_post(db, d):
    fb = _fb_doc(db)
    ig, token = fb.get("igId"), fb.get("pageToken")
    if not (ig and token):
        raise NotConnected("Instagram isn't hooked up yet")
    photos = [p for p in (d.get("photos") or []) if str((p or {}).get("url") or "").startswith("https://")]
    if not photos:
        raise RuntimeError("Instagram needs a photo on the post")
    caption = str(d.get("text") or "")[:LIMITS["instagram"]]
    urls = [_ig_image(p) for p in photos[:PHOTOS["instagram"]]]
    if len(urls) == 1:
        box = _ig_box(ig, token, {"image_url": urls[0], "caption": caption})
    else:
        kids = [_ig_box(ig, token, {"image_url": u, "is_carousel_item": "true"}) for u in urls]
        for k in kids:
            _ig_wait(k, token)
        box = _ig_box(ig, token, {"media_type": "CAROUSEL", "children": ",".join(kids), "caption": caption})
    _ig_wait(box, token)
    try:
        r = requests.post("%s/%s/media_publish" % (GRAPH, ig), data={"creation_id": box, "access_token": token},
                          timeout=120)
    except requests.ReadTimeout:
        # As for Facebook: no answer is not "not up". Look before anything
        # could put it up a second time.
        found = _ig_look(ig, token, caption)
        if found:
            return {"postId": found.get("id"), "link": found.get("permalink")}
        raise RuntimeError(MAYBE_UP % "Instagram")
    except requests.RequestException as e:
        raise Retry("Instagram could not be reached (%s)" % e)
    if r.status_code >= 300:
        raise _fb_error(r, "Instagram")
    post = (r.json() or {}).get("id") or ""
    return {"postId": post, "link": _ig_link(post, token)}


def _ig_link(post, token):
    try:
        r = requests.get("%s/%s" % (GRAPH, post), params={"fields": "permalink", "access_token": token}, timeout=30)
        return (r.json() or {}).get("permalink") if r.status_code < 300 else None
    except (requests.RequestException, ValueError):
        return None                     # it is up; only the link is missing


def _ig_look(ig, token, caption):
    """The account's post from the last half hour with this very caption, else
    None (also when the account can't be read)."""
    try:
        r = requests.get("%s/%s/media" % (GRAPH, ig), timeout=30, params={
            "fields": "id,caption,timestamp,permalink", "limit": 10, "access_token": token})
        if r.status_code >= 300:
            return None
        since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
        for p in (r.json() or {}).get("data") or []:
            made = _parse(str(p.get("timestamp") or "").replace("+0000", "+00:00"))
            if (p.get("caption") or "").strip() == caption.strip() and made and made >= since:
                return p
    except (requests.RequestException, ValueError):
        return None
    return None


def ig_story(url):
    """One photo up as an Instagram Story, from Job Hub's own Storage. Highlights
    are made only out of Stories, and Instagram's website can't post one (Jonah,
    5 Nov 2026: highlights for each service). Asked for one at a time and never
    tried again by itself, so a dropped answer can't put a Story up twice."""
    import receipts
    url = str(url or "")
    if not url.startswith("https://firebasestorage.googleapis.com/v0/b/%s/o/" % receipts.STORAGE_BUCKET):
        return {"error": "That photo isn't in Job Hub's storage"}
    db = _db()
    fb = _fb_doc(db)
    ig, token = fb.get("igId"), fb.get("pageToken")
    if not (ig and token):
        return {"error": "Instagram isn't hooked up yet"}
    try:
        box = _ig_box(ig, token, {"image_url": url, "media_type": "STORIES"})
        _ig_wait(box, token)
        r = requests.post("%s/%s/media_publish" % (GRAPH, ig), data={"creation_id": box, "access_token": token},
                          timeout=120)
        if r.status_code >= 300:
            raise _fb_error(r, "Instagram")
    except requests.RequestException as e:
        return {"error": MAYBE_UP % "Instagram" + " (%s)" % e}
    except (Retry, NotConnected, RuntimeError) as e:
        return {"error": str(e)}
    return {"ok": True, "id": (r.json() or {}).get("id") or ""}


def ig_find(db=None):
    """Find the business Instagram account linked to the Page and keep it
    (integrations/facebook.igId; settings/social.instagram for the app).
    Returns what was found or why not."""
    db = db or _db()
    fb = _fb_doc(db)
    page, token = fb.get("pageId"), fb.get("pageToken")
    try:
        if not (page and token):
            raise NotConnected("Hook up Facebook first: Instagram comes through the Facebook Page")
        r = requests.get("%s/%s" % (GRAPH, page), timeout=30, params={
            "fields": "instagram_business_account{id,username}", "access_token": token})
        if r.status_code >= 300:
            raise _fb_error(r, "Instagram")
        got = (r.json() or {}).get("instagram_business_account") or {}
        if not got.get("id"):
            raise NotConnected(IG_NOT_LINKED)
        if not IG_ACCOUNT.search(str(got.get("username") or "")):
            raise NotConnected("The Page is linked to @%s, not the business's Instagram: posts only go out as the "
                               "business" % (got.get("username") or "another account"))
    except requests.RequestException as e:
        return {"error": "Facebook could not be reached (%s)" % e}
    except Retry as e:
        return {"error": str(e)}
    except (NotConnected, RuntimeError) as e:
        db.collection(FB_DOC[0]).document(FB_DOC[1]).set({"igId": firestore.DELETE_FIELD}, merge=True)
        _set(db, {"instagram": {"ok": False, "id": None, "username": None, "error": str(e)[:300],
                                "checkedAt": _now().isoformat()}})
        return {"error": str(e)}
    db.collection(FB_DOC[0]).document(FB_DOC[1]).set({"igId": got["id"]}, merge=True)
    _set(db, {"instagram": {"ok": True, "id": got["id"], "username": got.get("username") or "", "error": None,
                            "checkedAt": _now().isoformat()}})
    _refresh_not_connected(db, "instagram")
    # A new hookup may be the one that allows liking: the posts waiting for
    # their like get it now, not in 15 minutes.
    likes = like_new(db, force=True)
    return {"ok": True, "username": got.get("username") or "", "likes": likes}


# ---------------------------------------------------------------- Instagram likes


def _like_tokens(fb):
    """The keys that may like as the business: the Page's (what posts go up
    with), then his own long-lived one (Meta's reference names a user token
    for liking). The first that works is used first next time."""
    return [(name, fb.get(f)) for name, f in (("page", "pageToken"), ("user", "userToken")) if fb.get(f)]


def _like_key(tokens):
    """Which hookup an answer came from: a new hookup asks again at once."""
    import hashlib
    return hashlib.sha1("|".join(t for _, t in tokens).encode()).hexdigest()[:12]


def _like_one(ig, token, media_id):
    """Like one post (a post already liked is fine: Meta says it does
    nothing). Raises what _fb_error reads in Facebook's answer."""
    try:
        r = requests.post("%s/%s/likes" % (GRAPH, ig), data={"media_id": media_id, "access_token": token},
                          timeout=LIKE_WAIT_S)
    except requests.RequestException as e:
        raise Retry("Instagram could not be reached (%s)" % e)
    if r.status_code >= 300:
        raise _fb_error(r, "Instagram")
    try:
        said = (r.json() or {}).get("success")
    except ValueError:
        said = None
    if said is False:
        raise RuntimeError("Instagram said the like didn't go through")


def _like_day(v):
    """The day kept beside a post's id ('2026-11-30', or 'gave up 2026-11-30')."""
    m = re.search(r"(\d{4}-\d{2}-\d{2})$", str(v or ""))
    return m.group(1) if m else ""


def like_new(db=None, now=None, just=None, force=False):
    """The business account likes each new Instagram post, once: the one Job
    Hub just put up (`just`, its id) straight away, and every LIKE_EVERY_MIN
    minutes the account's newest posts, so one he put up himself in the
    Instagram app is liked too. Only posts made since this began
    (igLikes.from: older ones were never asked for) and in the last
    LIKE_LOOK_DAYS. settings/social.igLike false = off (Posts -> Hook up).
    Kept in settings/social.igLikes {from, liked {mediaId: day}, failed
    {mediaId: tries}, lookedAt, lastAt, error, errorKind permission|other,
    errorAt, errorKey, via page|user}. Never raises: nothing else (a post
    going up, the five-minute run) ever fails over a like."""
    try:
        return _like_new(db or _db(), now or _now(), just, force)
    except Exception as e:              # noqa: BLE001 -- a like never stops anything else
        print("social: instagram like failed:", e)
        return {"error": str(e)[:300]}


class ListFailed(Exception):
    """The account's posts couldn't be read for want of a working hookup."""


def _like_allowed(fb):
    """Has Facebook given Job Hub the permission to like (asked of his own
    key, which lists what he allowed)? True, False, or None (can't tell)."""
    user = fb.get("userToken")
    if not user:
        return None
    try:
        r = requests.get("%s/me/permissions" % GRAPH, params={"access_token": user}, timeout=LIKE_WAIT_S)
        if r.status_code >= 300:
            return None
        return any(p.get("permission") == LIKE_PERMISSION and p.get("status") == "granted"
                   for p in (r.json() or {}).get("data") or [])
    except (requests.RequestException, ValueError):
        return None


def _like_new(db, now, just, force):
    cfg = settings(db)
    if cfg.get("igLike") is False:
        return {}
    fb = _fb_doc(db)
    ig, tokens = fb.get("igId"), _like_tokens(fb)
    if not (ig and tokens):
        return {}
    state = cfg.get("igLikes") if isinstance(cfg.get("igLikes"), dict) else {}
    key = _like_key(tokens)
    ref = db.collection(SETTINGS[0]).document(SETTINGS[1])
    if not state.get("from"):
        state = dict(state, **{"from": now.isoformat()})
        ref.set({"igLikes": {"from": state["from"]}}, merge=True)
    patch = {}
    if force:
        # Hooked up (or checked) just now: what Facebook allowed is known for
        # sure, so the Hook up tab says the truth even with nothing to like yet.
        allowed = _like_allowed(fb)
        if allowed is False:
            ref.update({"igLikes.error": NO_LIKE_PERMISSION, "igLikes.errorKind": "permission",
                        "igLikes.errorAt": now.isoformat(), "igLikes.errorKey": key})
            return {"error": NO_LIKE_PERMISSION}
        if state.get("errorKind") == "permission" and (allowed or state.get("errorKey") != key):
            # Allowed now -- or a new hookup Facebook couldn't be asked about:
            # the old hookup's no is not this one's (the next like tells).
            patch.update({"igLikes.error": None, "igLikes.errorKind": None, "igLikes.errorAt": None})
    # Refused for want of permission: the same no every 15 minutes is no use,
    # so it is asked again after a while -- or at once when he hooks up again.
    err_at = _parse(state.get("errorAt"))
    if state.get("errorKind") == "permission" and state.get("errorKey") == key and err_at and \
            not force and now - err_at < datetime.timedelta(hours=LIKE_AGAIN_H):
        return {}
    # Facebook's trouble, or posts it won't take: looked at again in an hour,
    # not every 15 minutes -- but a post that just went up is still tried.
    if state.get("errorKind") in ("other", "hookup") and state.get("errorKey") == key and err_at and \
            not force and not just and now - err_at < datetime.timedelta(hours=LIKE_AGAIN_OTHER_H):
        return {}
    listing = not just
    looked = _parse(state.get("lookedAt"))
    if listing and not force and looked and now - looked < datetime.timedelta(minutes=LIKE_EVERY_MIN):
        return {}
    liked = dict(state.get("liked") or {})
    failed = dict(state.get("failed") or {})
    day = now.astimezone(dg.TZ).date().isoformat()
    want, n, problem, kind = [], 0, None, None
    try:
        if just:
            want = [str(just)]
        else:
            patch["igLikes.lookedAt"] = now.isoformat()
            start = max(_parse(state["from"]) or now, now - datetime.timedelta(days=LIKE_LOOK_DAYS))
            # The account's newest posts (feed and Reels: Stories aren't on this
            # list, and can't be liked anyway).
            r = requests.get("%s/%s/media" % (GRAPH, ig), timeout=LIKE_WAIT_S, params={
                "fields": "id,timestamp", "limit": LIKE_LIST, "access_token": tokens[0][1]})
            if r.status_code >= 300:
                listed = _fb_error(r, "Instagram")
                raise ListFailed(listed) if isinstance(listed, NotConnected) else listed
            for p in (r.json() or {}).get("data") or []:
                made = _parse(str(p.get("timestamp") or "").replace("+0000", "+00:00"))
                if p.get("id") and made and made >= start:
                    want.append(str(p["id"]))
            # A post that has left the window is forgotten (its failures too).
            failed = {k: v for k, v in failed.items() if k in want}
        want = [m for m in dict.fromkeys(want) if m not in liked]
        if state.get("via") == "user":
            tokens.sort(key=lambda t: t[0] != "user")
        refused = []                        # (post, error) when no key would like it
        for mid in want:
            errors, used = [], None
            for name, token in tokens:
                try:
                    _like_one(ig, token, mid)
                    used = name
                    break
                except (NotConnected, RuntimeError) as e:
                    errors.append(e)        # this key may not be allowed; the other may be
            if used:
                liked[mid] = day
                failed.pop(mid, None)
                n += 1
                patch["igLikes.via"] = used
                tokens.sort(key=lambda t: t[0] != used)
                continue
            no = next((e for e in errors if isinstance(e, NotConnected)), None)
            if no is not None:
                # Not allowed with a key: every post would get the same no.
                problem, kind = no, "permission"
                break
            refused.append((mid, errors[-1]))
        if refused and kind != "permission":
            problem, kind = refused[-1][1], "other"
            # Only when the like works for other posts is it about these posts:
            # tried three times, then left (a post Instagram won't let be
            # liked). Every like refused alike is Facebook's trouble, and no
            # post is ever given up over that.
            if n:
                for mid, _ in refused:
                    failed[mid] = int(failed.get(mid) or 0) + 1
                    if failed[mid] >= 3:
                        liked[mid] = "gave up " + day
                        failed.pop(mid, None)
    except Retry as e:
        # Their trouble or a limit: nothing to note against a post; the next
        # look tries again.
        problem, kind = e, "other"
    except ListFailed as e:
        problem, kind = e.args[0], "hookup"
    except NotConnected as e:
        problem, kind = e, "permission"
    except requests.RequestException as e:
        problem, kind = e, "other"
    cut = (now.astimezone(dg.TZ).date() - datetime.timedelta(days=LIKE_KEEP_DAYS)).isoformat()
    patch["igLikes.liked"] = {k: v for k, v in liked.items() if _like_day(v) >= cut}
    patch["igLikes.failed"] = {k: v for k, v in failed.items() if k not in liked}
    if n:
        patch["igLikes.lastAt"] = now.isoformat()
    if problem is not None:
        patch.update({"igLikes.error": str(problem)[:300], "igLikes.errorKind": kind,
                      "igLikes.errorAt": now.isoformat(), "igLikes.errorKey": key})
    elif n or (listing and state.get("errorKind") in ("other", "hookup")):
        # A like went through, or a clean look after Facebook's trouble:
        # nothing is wrong now. (A permission no is cleared only by a like, or
        # by Facebook saying it's allowed, above: a quiet look proves nothing.)
        patch.update({"igLikes.error": None, "igLikes.errorKind": None, "igLikes.errorAt": None})
    ref.update(patch)
    if n:
        print("social: liked %d Instagram post(s)" % n)
    return {"liked": n, "error": str(problem)[:300]} if problem is not None else {"liked": n}


BUSINESS_PAGE_NAME = "YD Exterior Visions"


def _business_page(name):
    """A Page Job Hub may post to: the business's own, by its name."""
    return bool(re.search(r"\b(yd|yard dudes|exterior visions)\b", str(name or ""), re.I))


def _redirect():
    base = os.environ.get("QB_REDIRECT_URI", "").split("/qb/")[0]
    return base + "/social/fb/callback" if base else ""


def fb_set_app(app_id, app_secret, uid):
    """His Meta app's id and secret, checked with Facebook before they are
    kept (integrations/facebook: no app or person can read it)."""
    app_id, app_secret = str(app_id or "").strip(), str(app_secret or "").strip()
    if not re.match(r"^\d{6,25}$", app_id):
        return {"error": "The App ID is the long number at the top of your app's page"}
    if not re.match(r"^[0-9a-f]{20,64}$", app_secret, re.I):
        return {"error": "The App secret is 32 letters and numbers (App settings › Basic › Show)"}
    r = requests.get("%s/oauth/access_token" % GRAPH, params={"client_id": app_id, "client_secret": app_secret,
                                                             "grant_type": "client_credentials"}, timeout=30)
    if r.status_code >= 300 or not (r.json() or {}).get("access_token"):
        return {"error": "Facebook didn't accept that App ID and secret together — check both and try again"}
    db = _db()
    db.collection(FB_DOC[0]).document(FB_DOC[1]).set({"appId": app_id, "appSecret": app_secret,
                                                       "appSetAt": _now().isoformat(), "appSetBy": uid}, merge=True)
    _set(db, {"facebook": {"appId": app_id, "appSet": True, "error": None}})
    return {"ok": True, "redirect": _redirect()}


def fb_connect_url(uid):
    fb = _fb_doc(_db())
    if not (fb.get("appId") and fb.get("appSecret")):
        return {"error": "Put in your Facebook app's ID and secret first"}
    if not _redirect():
        return {"error": "This server doesn't know its own address (QB_REDIRECT_URI)"}
    state = secrets.token_urlsafe(24)
    _db().collection(STATE_COLLECTION).document(state).set({"uid": uid, "kind": "facebook",
                                                             "createdAt": datetime.datetime.now(
                                                                 datetime.timezone.utc).isoformat()})
    q = urllib.parse.urlencode({"client_id": fb["appId"], "redirect_uri": _redirect(), "state": state,
                                "scope": FB_SCOPES, "response_type": "code"})
    return {"url": FB_DIALOG + "?" + q}


def fb_callback(request):
    """Facebook sends him back here. Returns (html, status)."""
    args = request.args
    if args.get("error"):
        return _page("Facebook was not hooked up: %s" % (args.get("error_description") or args.get("error")), False)
    code, state = args.get("code"), args.get("state")
    if not (code and state):
        return _page("That link was incomplete. Start again from Job Hub.", False)
    db = _db()
    ref = db.collection(STATE_COLLECTION).document(state)
    snap = ref.get()
    started = (snap.to_dict() or {}) if snap.exists else {}
    if not snap.exists or started.get("kind") != "facebook":
        fb = _fb_doc(db)
        if fb.get("pageToken") and (_now() - (_parse(fb.get("connectedAt")) or _now() - datetime.timedelta(days=1))) \
                < datetime.timedelta(minutes=STATE_MINUTES):
            return _page("Facebook is hooked up.", True)      # the same return loaded twice
        return _page("That attempt was not recognised. Start again from Job Hub.", False)
    ref.delete()
    began = _parse(started.get("createdAt"))
    if not began or datetime.datetime.now(datetime.timezone.utc) - began > datetime.timedelta(minutes=STATE_MINUTES):
        return _page("That took too long. Start again from Job Hub.", False)
    fb = _fb_doc(db)
    try:
        r = requests.get("%s/oauth/access_token" % GRAPH, timeout=30, params={
            "client_id": fb["appId"], "client_secret": fb["appSecret"], "redirect_uri": _redirect(), "code": code})
        short = (r.json() or {}).get("access_token")
        if not short:
            raise RuntimeError(str(((r.json() or {}).get("error") or {}).get("message") or "no token"))
        r = requests.get("%s/oauth/access_token" % GRAPH, timeout=30, params={
            "grant_type": "fb_exchange_token", "client_id": fb["appId"], "client_secret": fb["appSecret"],
            "fb_exchange_token": short})
        long_user = (r.json() or {}).get("access_token")
        if not long_user:
            raise RuntimeError("the long-lived token was refused")
        pages, seen = _granted_pages(fb, long_user)
        if not pages:
            raise RuntimeError("no Facebook Page came through to Job Hub (%s)" % seen)
        # Posts go out as the business, never as anyone's own Page (Jonah, 2 Nov:
        # his first hookup shared only a personal Page and that Page was taken).
        shared = [p.get("name") or "" for p in pages]
        pages = [p for p in pages if _business_page(p.get("name"))]
        if not pages:
            raise RuntimeError("Facebook shared only %s, not the business Page. Hook up again and tick %s"
                               % (", ".join(shared), BUSINESS_PAGE_NAME))
        able = [p for p in pages if "CREATE_CONTENT" in (p.get("tasks") or [])] or pages
        page = able[0]
        db.collection(FB_DOC[0]).document(FB_DOC[1]).set({
            "userToken": long_user, "connectedAt": _now().isoformat(), "connectedBy": started.get("uid", ""),
            "pages": [{"id": p["id"], "name": p.get("name") or "", "token": p["access_token"],
                       "link": p.get("link") or ""} for p in pages],
            "pageId": page["id"], "pageToken": page["access_token"]}, merge=True)
        _set(db, {"facebook": {"pageId": page["id"], "pageName": page.get("name") or "",
                               "pageLink": page.get("link") or "", "connectedAt": _now().isoformat(),
                               "pages": [{"id": p["id"], "name": p.get("name") or ""} for p in pages],
                               "error": None}})
        _refresh_not_connected(db, "facebook")
        ig = ig_find(db)                # Instagram comes with the same hookup
    except Exception as e:              # noqa: BLE001 -- shown, not swallowed
        print("social: facebook callback failed:", e)
        _set(db, {"facebook": {"error": "Facebook could not be hooked up: %s" % e}})
        return _page("Facebook could not be hooked up: %s" % e, False)
    return _page("Facebook is hooked up — posts go to %s. %s" % (
        page.get("name") or "your Page",
        "Instagram too: @%s." % ig.get("username") if ig.get("ok") else "Instagram isn't yet: %s" % ig.get("error")), True)


PAGE_FIELDS = "id,name,access_token,tasks,link"


def _granted_pages(fb, user):
    """The Pages he shared, each with its own key. /me/accounts first; a Page
    picked in Facebook's chooser that it leaves out (business-owned Pages can
    be) is asked for by its id, from the token's granted targets. Also says
    what Facebook gave, so a failed hookup can tell why."""
    pages, listed, url = {}, [], "%s/me/accounts" % GRAPH
    params = {"fields": PAGE_FIELDS, "access_token": user, "limit": 100}
    while url and len(listed) < 200:
        got = requests.get(url, params=params, timeout=30).json() or {}
        listed.extend(got.get("data") or [])
        url, params = (got.get("paging") or {}).get("next"), None
    for p in listed:
        if p.get("id") and p.get("access_token"):
            pages[p["id"]] = p
    scopes, targets = [], []
    try:
        got = requests.get("%s/debug_token" % GRAPH, timeout=30, params={
            "input_token": user, "access_token": "%s|%s" % (fb["appId"], fb["appSecret"])}).json() or {}
        data = got.get("data") or {}
        scopes = data.get("scopes") or []
        for g in data.get("granular_scopes") or []:
            if str(g.get("scope") or "").startswith("pages_"):
                targets.extend(t for t in (g.get("target_ids") or []) if t not in targets)
    except (requests.RequestException, ValueError) as e:
        print("social: facebook debug_token failed:", e)
    refused = []
    for pid in targets:
        if pid in pages:
            continue
        got = requests.get("%s/%s" % (GRAPH, pid), params={"fields": PAGE_FIELDS, "access_token": user},
                           timeout=30).json() or {}
        if got.get("id") and got.get("access_token"):
            pages[got["id"]] = got
        else:
            why = str((got.get("error") or {}).get("message") or "no key") if isinstance(got.get("error"), dict) \
                else "no key"
            refused.append("%s: %s" % (got.get("name") or pid, why[:160]))
            print("social: facebook page %s gave no key: %s" % (pid, str(got)[:300]))
    seen = "listed: %s; picked: %s; allowed: %s%s" % (
        ", ".join("%s%s" % (p.get("name") or p.get("id"), "" if p.get("access_token") else " (no key)")
                  for p in listed) or "none",
        ", ".join(targets) or "none", ", ".join(scopes) or "none",
        "; Facebook said " + " / ".join(refused) if refused else "")
    return list(pages.values()), seen


def fb_pick_page(page_id):
    db = _db()
    fb = _fb_doc(db)
    page = next((p for p in (fb.get("pages") or []) if p.get("id") == page_id), None)
    if not page:
        return {"error": "That Page wasn't shared with Job Hub"}
    if not _business_page(page.get("name")):
        return {"error": "Posts go out as the business — pick %s" % BUSINESS_PAGE_NAME}
    db.collection(FB_DOC[0]).document(FB_DOC[1]).set({"pageId": page["id"], "pageToken": page["token"]}, merge=True)
    _set(db, {"facebook": {"pageId": page["id"], "pageName": page.get("name") or "",
                           "pageLink": page.get("link") or ""}})
    ig_find(db)
    return {"ok": True}


def fb_disconnect():
    """Unhook: the tokens go, the app id and secret stay (hooking up again
    is then one tap). The permissions are given back to Facebook too, so the
    next hookup asks afresh which Pages to share."""
    db = _db()
    user = _fb_doc(db).get("userToken")
    if user:
        try:
            requests.delete("%s/me/permissions" % GRAPH, params={"access_token": user}, timeout=30)
        except requests.RequestException as e:
            print("social: facebook permissions not given back:", e)
    db.collection(FB_DOC[0]).document(FB_DOC[1]).set({"userToken": firestore.DELETE_FIELD,
                                                       "pageToken": firestore.DELETE_FIELD,
                                                       "pages": firestore.DELETE_FIELD,
                                                       "pageId": firestore.DELETE_FIELD,
                                                       "igId": firestore.DELETE_FIELD}, merge=True)
    _set(db, {"facebook": {"pageId": None, "pageName": None, "pageLink": None, "pages": [], "connectedAt": None},
              "instagram": {"ok": False, "id": None, "username": None, "error": None}})
    return {"ok": True}


def _refresh_not_connected(db, place):
    """Hooked up now: the posts still to come that were marked not hooked up
    go back in line."""
    now = _now()
    auto = settings(db).get("auto") is not False
    for s in db.collection("socialPosts").where("status", "==", "notConnected").stream():
        d = s.to_dict() or {}
        at = _parse(d.get("at"))
        if d.get("place") == place and at and at > now:
            # Back in line -- or waiting for his OK while posts going up by
            # themselves is switched off.
            line = "queued" if auto or d.get("okAt") else "held"
            s.reference.set({"status": line, "heldWhy": None if line == "queued" else HELD_NO_AUTO,
                             "error": None, "updatedAt": _stamp()}, merge=True)


def _page(message, ok):
    """The page he lands on after Facebook (as quickbooks._closing_page)."""
    import quickbooks as qb
    html, status = qb._closing_page(message, ok)
    return html.replace("<title>QuickBooks</title>", "<title>Facebook</title>"), status


# ---------------------------------------------------------------- Google


def _gtoken():
    try:
        return dg._gmail_access_token(GBP_SCOPE)
    except Exception as e:              # noqa: BLE001 -- told in words he can act on
        if "unauthorized_client" in str(e) or "access_denied" in str(e):
            raise NotConnected("Google: Job Hub isn't allowed into the Business Profile yet "
                               "(the Admin console step)")
        raise Retry("Google sign-in failed (%s)" % str(e)[:150])


def _g_error(r):
    try:
        err = (r.json() or {}).get("error") or {}
    except ValueError:
        err = {}
    msg = str(err.get("message") or r.text[:200])
    status = str(err.get("status") or "")
    if r.status_code == 429 or ("quota" in msg.lower() and "0" in msg):
        return NotConnected("Google hasn't switched on Job Hub's Business Profile access yet (%s)" % msg[:140])
    if r.status_code == 403 and ("SERVICE_DISABLED" in r.text or "has not been used" in msg or "disabled" in msg):
        return NotConnected("The Business Profile APIs aren't switched on in Google Cloud yet")
    if r.status_code in (401, 403) or status in ("PERMISSION_DENIED", "UNAUTHENTICATED"):
        return NotConnected("Google said no: %s" % msg[:200])
    if r.status_code >= 500:
        return Retry("Google said: %s" % msg[:200])
    return RuntimeError("Google said: %s" % msg[:300])


def google_find():
    """Find the Business Profile the owner's account manages, and keep it
    (settings/social.google). Returns what was found or why not."""
    db = _db()
    try:
        tok = _gtoken()
        h = {"Authorization": "Bearer " + tok}
        r = requests.get(GBP_ACCOUNTS, headers=h, timeout=30)
        if r.status_code >= 300:
            raise _g_error(r)
        found = []
        for a in (r.json() or {}).get("accounts") or []:
            r2 = requests.get(GBP_INFO + a["name"] + "/locations", headers=h, timeout=30,
                              params={"readMask": "name,title,websiteUri", "pageSize": 100})
            if r2.status_code >= 300:
                raise _g_error(r2)
            for loc in (r2.json() or {}).get("locations") or []:
                found.append({"account": a["name"], "location": loc["name"], "title": loc.get("title") or ""})
        if not found:
            raise NotConnected("The Google account %s doesn't manage a Business Profile — add it as an owner or "
                               "manager of the profile" % dg.OWNER_EMAIL)
        pick = next((f for f in found if re.search(r"\b(yd|exterior)\b", f["title"], re.I)), found[0])
        _set(db, {"google": dict(pick, all=found, checkedAt=_now().isoformat(), error=None, ok=True)})
        _refresh_not_connected(db, "google")
        return dict(pick, ok=True)
    except (NotConnected, Retry, RuntimeError) as e:
        _set(db, {"google": {"ok": False, "error": str(e)[:300], "checkedAt": _now().isoformat()}})
        return {"error": str(e)}


def google_post(db, d, now):
    g = settings(db).get("google") or {}
    if not (g.get("ok") and g.get("account") and g.get("location")):
        raise NotConnected("Google Business Profile isn't hooked up yet")
    where = g["account"] + "/" + g["location"]          # accounts/1/locations/2 -- what v4 wants
    h = {"Authorization": "Bearer " + _gtoken()}
    body = {"languageCode": "en-US", "summary": str(d.get("text") or "")[:LIMITS["google"]],
            "topicType": "STANDARD", "callToAction": {"actionType": "CALL"}}
    photo = next((p for p in (d.get("photos") or []) if str((p or {}).get("url") or "").startswith("https://")), None)
    if photo:
        body["media"] = [{"mediaFormat": "PHOTO", "sourceUrl": photo["url"]}]
    try:
        r = requests.post(GBP_V4 + where + "/localPosts", headers=h, json=body, timeout=60)
    except requests.ReadTimeout:
        # As for Facebook: no answer is not "not up" -- the profile is looked
        # at before anything could put it up a second time.
        found = _g_find(h, where, body["summary"])
        if found:
            return {"postId": found.get("name"), "link": found.get("searchUrl"),
                    "galleryAdded": _gallery(db, h, where, now, d)}
        raise RuntimeError(MAYBE_UP % "Google")
    except requests.RequestException as e:
        raise Retry("Google could not be reached (%s)" % e)
    if r.status_code >= 300:
        raise _g_error(r)
    got = r.json() or {}
    added = _gallery(db, h, where, now, d)
    return {"postId": got.get("name"), "link": got.get("searchUrl"), "galleryAdded": added}


def _g_find(h, where, summary):
    """The profile's post from the last half hour with these very words,
    else None (also when the profile can't be read)."""
    try:
        r = requests.get(GBP_V4 + where + "/localPosts", headers=h, params={"pageSize": 10}, timeout=30)
        if r.status_code >= 300:
            return None
        since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
        for p in (r.json() or {}).get("localPosts") or []:
            made = _parse(str(p.get("createTime") or "").replace("Z", "+00:00"))
            if (p.get("summary") or "").strip() == summary.strip() and made and made >= since:
                return p
    except (requests.RequestException, ValueError):
        return None
    return None


def _gallery(db, h, where, now, post=None):
    """The week's new After photos into the profile's photos (Jonah, 27 Oct:
    "Add after photos weekly"), up to GALLERY_A_WEEK, each once. A week with
    fewer new ones fills the spare spots from finished jobs' older After
    photos (Jonah, 2 Nov: the past jobs' photos, dated by the camera, were
    never "new"), so the whole back catalogue reaches the profile in time.
    Never two from one spot (Jonah, 2 Dec 2026): one from the same spot as a
    photo among the profile's photos is marked "same" in gPhotos and never
    tried again; one like a Google post's photo is only passed over while
    that post is up. Never raises: the post is up by now, whatever this does."""
    added, refused = [], []
    try:
        done = settings(db).get("gPhotos") or {}
        picks, same = _gallery_picks(db, done, now, post)
    except Exception as e:              # noqa: BLE001
        print("social: gallery photos not picked:", e)
        return added
    for p in picks:
        try:
            r = requests.post(GBP_V4 + where + "/media", headers=h, timeout=60, json={
                "mediaFormat": "PHOTO", "locationAssociation": {"category": "AT_WORK"}, "sourceUrl": p["url"]})
        except requests.RequestException as e:
            print("social: gallery photo not added:", p["id"], e)
            continue
        if r.status_code == 400:
            # Google won't take this photo (too small, can't fetch it): it is
            # never tried again, or it would take a spot every week.
            print("social: gallery photo refused:", p["id"], r.text[:200])
            refused.append(p["id"])
            continue
        if r.status_code >= 300:
            # Google itself said no (key, limits, down): the rest wait a week.
            print("social: gallery photos stopped:", p["id"], r.status_code, r.text[:200])
            break
        added.append(p["id"])
    # A photo is marked "same" only beside one really among the profile's
    # photos: when it repeats one of this week's picks that Google didn't
    # take, or a Google post's photo (a post can be taken down), it is
    # looked at again next week.
    same = [pid for pid, like, kind in same if kind == "profile" or (kind == "pick" and like in added)]
    if added or refused or same:
        day = now.date().isoformat()
        marks = {pid: day for pid in added}
        marks.update({pid: "refused " + day for pid in refused})
        marks.update({pid: "same " + day for pid in same})
        try:
            _set(db, {"gPhotos": marks})
        except Exception as e:          # noqa: BLE001
            print("social: gallery photos not marked:", e)
    return added


def _on_profile(v):
    """A gPhotos value that means the photo went onto the profile (a day),
    not "refused <day>" or "same <day>"."""
    return bool(re.match(r"^\d{4}-\d{2}-\d{2}$", str(v or "")))


def _gallery_picks(db, done, now, post=None):
    """(picks, same): the photos this week's post puts on the profile, and
    [(photo id, the photo it repeats, where that is: "profile" among the
    profile's photos, "post" on a Google post, "pick" this week's)] for
    those passed over. After photos
    from the last 8 days first (newest first), then older ones from finished
    jobs. The older ones go a job at a time -- the job with the fewest on
    the profile so far, newest finished first -- so each week shows
    different jobs instead of one job's whole set. A photo from the same
    spot as one on the profile (photos added, Google posts up, `post`) or
    one picked before it is passed over (photopick.same_spot). At most
    GALLERY_LOOKS are compared a week, read GALLERY_READ at a time."""
    since = now - datetime.timedelta(days=8)
    new_ones, older = [], []
    there = {}                          # jobId -> its photos on the profile
    for jid, lst in after_photos(db).items():
        for p in lst:
            if _on_profile(done.get(p["id"])):
                there.setdefault(jid, []).append(dict(p, job=jid, stage="after", _where="profile"))
        left = [p for p in lst if p["id"] not in done]
        if not left:
            continue
        snap = db.collection("jobs").document(jid).get()
        if not snap.exists:
            continue
        j = snap.to_dict() or {}
        if j.get("noPost") or j.get("removeWhy") or j.get("deletedAt"):
            continue
        new = [p for p in left if (_parse(p["at"]) or since) > since]
        new_ones.extend(dict(p, job=jid, stage="after") for p in new)
        day = _finished(j)
        if day:
            shown = len(lst) - len(left)
            older.extend(((shown + n, day, jid), dict(p, job=jid, stage="after"))
                         for n, p in enumerate(q for q in left if q not in new))
    cache = {}
    # The Google posts' photos are on the profile too, and so is this week's.
    up = [post] if post else []
    try:
        up += [s.to_dict() or {} for s in db.collection("socialPosts").where("place", "==", "google").stream()]
    except Exception as e:              # noqa: BLE001 -- the photos still go up, checked against the rest
        print("social: google posts not read for the gallery:", e)
    for d in up:
        if d is not post and (d.get("status") != "posted" or d.get("takenDownAt")):
            continue
        job = d.get("jobId") if d.get("kind") == "job" else None
        shots = [dict(p, job=job) if job else p for p in d.get("photos") or [] if isinstance(p, dict) and p.get("id")]
        for row in _sig_rows(db, [p for p in shots if not str(p["id"]).startswith("yt-")], cache, now):
            if row.get("job"):
                there.setdefault(row["job"], []).append(dict(row, _where="post"))
    # Turn (fewest shown first), then the newest finished job, then its newest photo.
    older.sort(key=lambda x: (x[0][0], _neg_day(x[0][1]), x[0][2]))
    line = sorted(new_ones, key=lambda x: x["at"], reverse=True) + [p for _, p in older]
    picks, same = [], []
    looked = 0
    for n, p in enumerate(line):
        if len(picks) >= GALLERY_A_WEEK:
            break
        others = there.get(p["job"], []) + [dict(q, _where="pick") for q in picks if q["job"] == p["job"]]
        if others:
            if looked >= GALLERY_LOOKS:
                continue                # compared enough this week: a job not on the profile yet still goes
            if p["id"] not in cache:
                # The next few read together, not one thumbnail at a time.
                _sig_rows(db, [q for q in line[n:n + GALLERY_READ] if q["id"] not in cache], cache, now)
            looked += 1
            rows = _sig_rows(db, [p] + others, cache, now)
            for row, q in zip(rows[1:], others):
                row["_where"] = q["_where"]
            kept, gone = photopick.fresh(rows[:1], rows[1:])
            if not kept:
                # The photo it repeats, and where that is.
                same.append((p["id"], gone[0][1]["id"], gone[0][1]["_where"]))
                continue
        picks.append(p)
    return [{k: p[k] for k in ("id", "url", "thumb", "at")} for p in picks], same


def _neg_day(day):
    """'2026-10-21' -> a key that sorts the newest day first."""
    return -int(day.replace("-", ""))


# ---------------------------------------------------------------- the app


def rewrite(client, pid, note=None):
    """"Write it again" on a job's post: Claude writes the job's words anew
    (socialWords), and every post of that job not up yet and not changed by
    hand takes them -- checked again, as when planned. `note`: his note for
    Claude on this job's posts (None = keep the one he left before)."""
    import posts
    import spend
    db = _db()
    snap = db.collection("socialPosts").document(pid).get()
    d = (snap.to_dict() or {}) if snap.exists else {}
    jid = d.get("jobId")
    if d.get("kind") != "job" or not jid:
        return {"error": "Only a job's post can be written again — change the words by hand"}
    js = db.collection("jobs").document(jid).get()
    if not js.exists:
        return {"error": "That job is gone"}
    if spend.over_cap(db):
        return {"error": "Over today's Claude limit — try tomorrow, or change the words by hand"}
    j = js.to_dict() or {}
    res, usage = posts.words(client, db, jid, j, note)
    if usage is not None:
        spend.record(db, spend.today(), "social", posts.MODEL, usage)
    if not (isinstance(res, dict) and res.get("facebook")):
        return {"error": (res or {}).get("error") or "Claude's words didn't come back"}
    cfg = settings(db)
    auto = cfg.get("auto") is not False
    changed = 0
    for s in db.collection("socialPosts").where("jobId", "==", jid).stream():
        p = s.to_dict() or {}
        place = p.get("place")
        if note is not None and (p.get("jobNote") or "") != note.strip()[:posts.NOTE_MAX]:
            # Shown in each of the job's posts' note box (socialposts.js).
            s.reference.set({"jobNote": note.strip()[:posts.NOTE_MAX] or None}, merge=True)
        if place not in PLACES or p.get("edited") or p.get("status") not in ("queued", "held", "notConnected", "failed",
                                                                                 "missed"):
            continue
        words = _words_for(place, res)
        if not words:
            continue
        text, sign = _with_sign_off(place, words, cfg)
        why = problems(words, j)
        patch = {"words": words, "text": text, "signOff": sign if place != "google" else "", "updatedAt": _stamp()}
        if why:
            patch.update(status="held", heldWhy=why)
        elif p.get("status") == "held" and p.get("heldWhy") != "You held it":
            patch.update(status="queued" if auto else "held", heldWhy=None if auto else p.get("heldWhy"))
        s.reference.set(patch, merge=True)
        changed += 1
    return {"ok": True, "posts": changed}


def status():
    """What the app shows about the hookups."""
    db = _db()
    cfg = settings(db)
    fb = _fb_doc(db)
    return {"facebook": {"appSet": bool(fb.get("appId") and fb.get("appSecret")), "appId": fb.get("appId"),
                         "connected": bool(fb.get("pageToken")), "pageId": fb.get("pageId"),
                         "redirect": _redirect()},
            "instagram": cfg.get("instagram") or {}, "google": cfg.get("google") or {}, "on": bool(cfg.get("on"))}

"""Google Ads: reading Jonah's ad account (read only) for Job Hub.

His words (30 Nov 2026): "i also want you viewing my google ads insights
reports and all other pertinent information so we can consistently be
improving my ads." His Google ad is the old Local Services ad, which Google
turned into one pay-per-lead Performance Max campaign in his Google Ads
account on 8 Sep 2026 (keywordless: Google shows cost, leads and cost per
lead, no search terms).

This module only ever READS the account: the server's own account was added
to it as a read-only user, and every call is a search. Once an hour (the
five-minute reminders run, 6 am to 10 pm) sync():
  - reads what the ad cost day by day, every lead (call, message, booking)
    and each lead's conversations (call lengths, message words);
  - matches each lead to Job Hub: a job, a snow account, a bid, someone
    already there, or nobody -- by the caller's number (a message lead's
    number is Google's relay, so those go by the name they gave);
  - works out what the ad has brought in, the leads worth "Rate this lead"
    (Google's only way to get money back for a bad lead now), and a few tips
    from plain numbers;
  - and makes each NEW call (from leadsFrom on) a Job Hub lead, with a
    "call back" to-do when the call was missed. Calls from before are listed
    with an Add to Leads button instead (never loaded by themselves).
All of it goes in settings/googleAdsReport (owner only, like every settings
doc); Media -> Website -> Google Ads (adsreport.js) and the Monday website
email show it.

Access (30 Nov 2026): since 9 Sep 2026 Google Ads API access belongs to the
Google Cloud project, not a developer token, and no manager account is
needed. yd-job-hub has Explorer access (2,880 reads a day on real accounts;
one sync is three). settings/googleAds.customer holds the account number
(kept out of this public code), .ocid the number the Ads website uses in its
own links.
"""

import datetime
import hashlib
import re
import time

import requests

import digest as dg
import stages

STATE = ("settings", "googleAds")          # customer, ocid, leadsFrom, syncedAt, error
REPORT = ("settings", "googleAdsReport")
VERSION = "v26"
SCOPE = "https://www.googleapis.com/auth/adwords"
URL = "https://googleads.googleapis.com/%s/customers/%s/googleAds:search"
TIMEOUT = 40
PAGES_MAX = 20                       # 20 x 10,000 rows: far past anything this account has
DAYS_BACK = 200                      # what one read covers (the campaign began 3 Sep 2026)
SYNC_EVERY_MIN = 60
FROM_HOUR = 6
UNTIL_HOUR = 22
LEADS_SHOWN = 150
QUOTE_SLACK_DAYS = 7                 # a job quoted more than this before the lead came was already theirs
SHORT_CALL_S = 20                    # Google itself charges a missed call only past 20 s
RATE_DAYS = 60                       # Google keeps a lead 60 days: past that it can't be rated
SERVICE_NO_WORK_MIN = 6              # leads for one service with no work before it's mentioned
SERVICE_SETTLE_DAYS = 21             # a lead this new may still become work
BUDGET_LOW = .6                      # spent under this share of the budget: the budget isn't the limit
BUDGET_HIGH = .9
CPL_JUMP = 1.3                       # cost per lead up 30% four weeks on four weeks
CPL_MIN_LEADS = 5

CATEGORIES = {
    "xcat:service_area_business_snow_removal": "Snow removal",
    "xcat:service_area_business_landscaper": "Landscaping",
}
SERVICE_WORDS = {
    "residential_shoveling_blowing": "Residential shoveling / blowing",
    "residential_plowing": "Residential plowing",
    "commercial_snow_removal": "Commercial snow removal",
    "salt_sand_and_de_icing": "Salt, sand & de-icing",
    "grading_resloping": "Grading & resloping",
}
# Which of his own services (settings/serviceList) a call's Google service
# reads as, for the new lead's tag: the first of his names matching.
TAG_WORDS = [
    (re.compile(r"snow|plow|shovel|salt|de_?icing"), re.compile(r"snow", re.I)),
    (re.compile(r"retaining|wall"), re.compile(r"wall", re.I)),
    (re.compile(r"turf"), re.compile(r"turf", re.I)),
    (re.compile(r"grading|drain"), re.compile(r"drain|grad", re.I)),
    (re.compile(r"hardscape|walkway|masonry|steps|paving"), re.compile(r"patio|hardscap|walkway|paver", re.I)),
    (re.compile(r"design|installation|landscap"), re.compile(r"landscap", re.I)),
]
# A message that isn't someone asking for work: asking for a job, or selling.
JOB_SEEKER = re.compile(r"\b(hiring|hire me|job (opening|opportunit)|looking for (a )?(job|work|employment)|"
                        r"employment|resume|position|opportunities available|work for you|join your (team|crew))\b", re.I)
SELLING = re.compile(r"\b(seo|google (ranking|maps|listing)|rank (higher|your)|marketing|website (design|redesign)|"
                     r"leads for your|more customers|financing for your|merchant|partnership opportunit)\b", re.I)

_tokens = {}


class NoAccess(Exception):
    """Google refused the read: not set up yet, or the access was taken away."""


# ---------------------------------------------------------------- reading Google

def _token():
    """An access token for the server's own account (no Workspace user: the
    service account itself is the Ads user). Signed by Google's IAM service,
    as digest._gmail_access_token does, so no private key exists to leak."""
    held = _tokens.get("t")
    if held and held["exp"] > time.time() + 60:
        return held["token"]
    import google.auth
    from google.auth import iam
    from google.auth.transport.requests import Request
    from google.oauth2 import service_account
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    sa = dg._service_account_email()
    signer = iam.Signer(Request(), creds, sa)
    me = service_account.Credentials(signer, sa, "https://oauth2.googleapis.com/token", scopes=[SCOPE])
    me.refresh(Request())
    _tokens["t"] = {"token": me.token, "exp": me.expiry.timestamp() if me.expiry else time.time() + 3000}
    return me.token


def _why(r):
    """Google's own words for a refusal, shortest useful form."""
    try:
        err = (r.json() or {}).get("error") or {}
    except ValueError:
        return r.text[:300]
    codes = []
    for d in err.get("details") or []:
        for e in d.get("errors") or []:
            for v in (e.get("errorCode") or {}).values():
                codes.append(str(v))
            if e.get("message"):
                codes.append(e["message"])
    return ("; ".join(codes) or err.get("message") or r.text)[:400]


def customer(db):
    """His Ads account number from settings/googleAds.customer."""
    c = "".join(ch for ch in str((db.collection(STATE[0]).document(STATE[1]).get().to_dict() or {})
                                 .get("customer") or "") if ch.isdigit())
    if len(c) != 10:
        raise NoAccess("settings/googleAds.customer isn't set to the 10-digit Ads account number")
    return c


def search(db, gaql, token=None, cust=None):
    """Every row a GAQL query gives, all pages. Raises NoAccess on a refusal."""
    cust = cust or customer(db)
    token = token or _token()
    rows, page = [], None
    for _ in range(PAGES_MAX):
        body = {"query": gaql}
        if page:
            body["pageToken"] = page
        r = requests.post(URL % (VERSION, cust), json=body, timeout=TIMEOUT,
                          headers={"Authorization": "Bearer " + token})
        if r.status_code in (401, 403):
            raise NoAccess("Google Ads said %d: %s" % (r.status_code, _why(r)))
        if r.status_code >= 300:
            raise RuntimeError("Google Ads said %d: %s" % (r.status_code, _why(r)))
        j = r.json() or {}
        rows += j.get("results") or []
        page = j.get("nextPageToken")
        if not page:
            break
    return rows


def q_days(start, end):
    return ("SELECT campaign.id, campaign.name, campaign.status, campaign_budget.amount_micros, segments.date, "
            "metrics.cost_micros, metrics.conversions, metrics.impressions, metrics.clicks FROM campaign "
            "WHERE segments.date BETWEEN '%s' AND '%s'" % (start, end))


def q_leads(start):
    return ("SELECT local_services_lead.id, local_services_lead.lead_type, local_services_lead.category_id, "
            "local_services_lead.service_id, local_services_lead.creation_date_time, local_services_lead.lead_status, "
            "local_services_lead.lead_charged, local_services_lead.credit_details.credit_state, "
            "local_services_lead.lead_feedback_submitted, local_services_lead.contact_details "
            "FROM local_services_lead WHERE local_services_lead.creation_date_time >= '%s 00:00:00'" % start)


def q_talk(start):
    return ("SELECT local_services_lead_conversation.id, local_services_lead_conversation.conversation_channel, "
            "local_services_lead_conversation.participant_type, local_services_lead_conversation.lead, "
            "local_services_lead_conversation.event_date_time, "
            "local_services_lead_conversation.phone_call_details.call_duration_millis, "
            "local_services_lead_conversation.message_details.text FROM local_services_lead_conversation "
            "WHERE local_services_lead_conversation.event_date_time >= '%s 00:00:00'" % start)


# ---------------------------------------------------------------- small words

def _digits(s):
    d = re.sub(r"\D", "", str(s or ""))
    if len(d) == 11 and d.startswith("1"):
        d = d[1:]
    return d if len(d) == 10 else ""


def phone_words(d):
    return "(%s) %s-%s" % (d[:3], d[3:6], d[6:]) if len(d) == 10 else d


def _words(s):
    return [w for w in re.split(r"[^a-z0-9']+", str(s or "").lower()) if w]


def category_words(c):
    c = str(c or "")
    if c in CATEGORIES:
        return CATEGORIES[c]
    tail = c.split("service_area_business_")[-1].split(":")[-1]
    return tail.replace("_", " ").strip().capitalize() or "Other"


def service_words(s):
    s = str(s or "")
    return SERVICE_WORDS.get(s) or s.replace("_", " ").strip().capitalize()


def _local(dt):
    """Google's "2026-11-23 14:43:12.123456" (the account's own time, Central)
    as "2026-11-23T14:43"."""
    s = str(dt or "").strip().replace(" ", "T")
    return s[:16] if re.match(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}", s) else s[:10]


def _cents(micros):
    try:
        return int(round(int(micros or 0) / 10000))
    except (TypeError, ValueError):
        return 0


def _price_cents(v):
    try:
        return int(round(float(str(v).replace(",", "").replace("$", "")) * 100))
    except (TypeError, ValueError):
        return 0


def _week_start(day):
    """The Sunday a day's week starts on (the website report's weeks are Sunday to Saturday)."""
    d = datetime.date.fromisoformat(day)
    return (d - datetime.timedelta(days=(d.weekday() + 1) % 7)).isoformat()


def _day_ok(s):
    return bool(re.match(r"\d{4}-\d{2}-\d{2}$", str(s or "")))


# ---------------------------------------------------------------- Job Hub's side

def _name_key(s):
    """A person's name as a set of its words, for "the same name" (any order)."""
    return frozenset(_words(s))


def past_snow(db):
    """Who was a snow client in a past winter (snowPast, his old snow sheet):
    {names, phones}. A snow account matching one was not brought by the ad."""
    names, phones = set(), set()
    try:
        seasons = (db.collection("snowPast").document("index").get().to_dict() or {}).get("seasons") or []
        for season in seasons:
            doc = db.collection("snowPast").document(str(season)).get().to_dict() or {}
            for c in doc.get("clients") or []:
                for n in [c.get("name")] + list(c.get("as") or []):
                    k = _name_key(n)
                    if len(k) >= 2:
                        names.add(k)
                d = _digits(c.get("phone"))
                if d:
                    phones.add(d)
    except Exception as err:    # noqa: BLE001 -- then every snow account counts as new
        print("googleads: past snow seasons not read --", err)
    return {"names": names, "phones": phones}


def _job_day(j):
    """The day a job was quoted (or, without one, when it first moved)."""
    for k in ("quoteDate", "acceptedSeenAt", "bidStageAt", "workStageAt"):
        d = str(j.get(k) or "")[:10]
        if _day_ok(d):
            return d
    return ""


def job_hub(db):
    """Who Job Hub knows, indexed to match leads against: customers and leads,
    jobs and snow accounts, by phone number and by name."""
    people, jobs, snow = {}, {}, {}
    for s in db.collection("customers").select(("name", "firstName", "lastName", "business", "phone", "mobile",
                                                 "mergedInto", "qbCustomerId")).stream():
        c = s.to_dict() or {}
        if c.get("mergedInto"):
            continue
        people[s.id] = c
    for s in db.collection("jobs").select(("customerName", "firstName", "lastName", "business", "phone", "customerId",
                                            "jobStatus", "bidStage", "workStage", "qbInvoiceRef", "qbEstimate",
                                            "qbInvoiced", "jobPrice", "quoteDate", "acceptedSeenAt", "bidStageAt",
                                            "workStageAt", "removeWhy", "deletedAt")).stream():
        j = s.to_dict() or {}
        if j.get("deletedAt") or (j.get("removeWhy") and j.get("removeWhy") != "snow"):
            continue
        jobs[s.id] = j
    for s in db.collection("snowAccounts").stream():
        a = s.to_dict() or {}
        if a.get("active") is False:
            continue
        try:
            rates = s.reference.collection("private").document("rates").get().to_dict() or {}
        except Exception:       # noqa: BLE001 -- a name still matches
            rates = {}
        snow[s.id] = {"name": a.get("name") or "", "phone": rates.get("phone"), "phone2": rates.get("phone2")}
    by_phone = {}

    def add(d, kind, id_):
        if d:
            by_phone.setdefault(d, []).append((kind, id_))
    for i, c in people.items():
        add(_digits(c.get("phone")), "person", i)
        add(_digits(c.get("mobile")), "person", i)
    for i, j in jobs.items():
        add(_digits(j.get("phone")), "job", i)
    for i, a in snow.items():
        add(_digits(a.get("phone")), "snow", i)
        add(_digits(a.get("phone2")), "snow", i)
    return {"people": people, "jobs": jobs, "snow": snow, "byPhone": by_phone, "pastSnow": past_snow(db)}


def _person_name(c):
    return (c.get("name") or " ".join(x for x in (c.get("firstName"), c.get("lastName")) if x) or c.get("business") or "")


def _job_name(j):
    return (j.get("customerName") or " ".join(x for x in (j.get("firstName"), j.get("lastName")) if x)
            or j.get("business") or "")


def _named(lead_name, other):
    """The same person's name: the same words, in any order, two or more of
    them. One word ("Iza", "Heather") is too loose to go by, and a name
    inside a longer one ("Pat Quoted" in "Pat Quoted Landscaping") is
    another record."""
    want = _name_key(lead_name)
    return len(want) >= 2 and want == _name_key(other)


ORDER = {"job": 0, "snow": 1, "bid": 2, "lost": 3, "returning": 4, "known": 5}


def _found(lead, hub):
    """The Job Hub records this lead is: by the caller's number when Job Hub
    knows it (a number is one person); only with no number known, by the
    full name they gave (a message lead's number is Google's relay)."""
    phone = lead.get("phone") or ""
    if phone and hub["byPhone"].get(phone):
        return list(hub["byPhone"][phone])
    found = []
    if lead.get("name"):
        for i, c in hub["people"].items():
            if _named(lead["name"], _person_name(c)):
                found.append(("person", i))
        for i, j in hub["jobs"].items():
            if _named(lead["name"], _job_name(j)):
                found.append(("job", i))
        for i, a in hub["snow"].items():
            if _named(lead["name"], a.get("name")):
                found.append(("snow", i))
    return found


def match(lead, hub):
    """How this lead went in Job Hub: {kind, id, name, stage, cents, quote}.
    kind: job (work won from it), snow (a new snow account), bid (waiting),
    lost, returning (their work came before this lead: a job quoted more than
    a week before it, a job with no date at all, or a snow client from a past
    winter), known (in Job Hub, nothing more), none. Only job and snow count
    as brought in by the ad."""
    found = _found(lead, hub)
    people = {i for k, i in found if k == "person"}
    job_ids = {i for k, i in found if k == "job"}
    qb_ids = {str(hub["people"][i].get("qbCustomerId") or "") for i in people if i in hub["people"]} - {""}
    for i, j in hub["jobs"].items():
        cid = str(j.get("customerId") or "")
        if cid and (cid in people or cid in qb_ids):
            job_ids.add(i)
    lead_day = str(lead.get("at") or "")[:10]
    earliest = (datetime.date.fromisoformat(lead_day) - datetime.timedelta(days=QUOTE_SLACK_DAYS)).isoformat() \
        if _day_ok(lead_day) else ""
    best, rank = None, 99
    for i in sorted(job_ids):
        j = hub["jobs"].get(i)
        if not j or j.get("removeWhy") == "snow":
            continue                # a snow bid turned account: the account says it
        st = stages.stage_of(j)
        day = _job_day(j)
        old = not day or not earliest or day < earliest
        if st in ("booked", "inprogress", "finished", "invoiced", "paid"):
            kind = "returning" if old else "job"
        elif st == "lost":
            kind = "lost"
        else:
            kind = "returning" if old else "bid"
        m = {"kind": kind, "id": i, "name": _job_name(j), "stage": stages.STAGE_NAMES.get(st, st),
             "cents": _price_cents(j.get("jobPrice")), "quote": day}
        if ORDER[kind] < rank or (ORDER[kind] == rank and day > (best or {}).get("quote", "")):
            best, rank = m, ORDER[kind]
    past = hub.get("pastSnow") or {"names": set(), "phones": set()}
    for k, i in found:
        a = hub["snow"].get(i) if k == "snow" else None
        if not a:
            continue
        before = _name_key(a.get("name")) in past["names"] or bool(
            {_digits(a.get("phone")), _digits(a.get("phone2"))} & past["phones"] - {""})
        kind = "returning" if before else "snow"
        if ORDER[kind] < rank:
            best, rank = {"kind": kind, "id": i, "name": a.get("name") or "",
                          "stage": "Snow client before" if before else "Snow account", "cents": 0}, ORDER[kind]
    if best:
        return best
    if people:
        i = sorted(people)[0]
        return {"kind": "known", "id": i, "name": _person_name(hub["people"][i]), "stage": "", "cents": 0}
    return {"kind": "none", "id": "", "name": "", "stage": "", "cents": 0}


# ---------------------------------------------------------------- one lead

def leads_of(lead_rows, talk_rows):
    """Google's rows as Job Hub's leads, newest first."""
    talk = {}
    for r in talk_rows:
        c = r.get("localServicesLeadConversation") or {}
        lid = str(c.get("lead") or "").rsplit("/", 1)[-1]
        if lid:
            talk.setdefault(lid, []).append(c)
    out = []
    for r in lead_rows:
        x = r.get("localServicesLead") or {}
        lid = str(x.get("id") or "")
        if not lid:
            continue
        cd = x.get("contactDetails") or {}
        relay = bool(cd.get("phoneNumberExtension"))
        t = talk.get(lid, [])
        # Every call on the lead counts toward how long they talked: theirs,
        # and his calling them back (a call he returned was not missed).
        phone_calls = [c for c in t if c.get("conversationChannel") == "PHONE_CALL"]
        secs = [int(int((c.get("phoneCallDetails") or {}).get("callDurationMillis") or 0) / 1000) for c in phone_calls]
        texts = [str((c.get("messageDetails") or {}).get("text") or "").strip()
                 for c in sorted(t, key=lambda c: str(c.get("eventDateTime") or ""))
                 if c.get("participantType") == "CONSUMER" and (c.get("messageDetails") or {}).get("text")]
        typ = {"PHONE_CALL": "call", "MESSAGE": "message", "BOOKING": "booking"}.get(x.get("leadType"), "other")
        credit = str((x.get("creditDetails") or {}).get("creditState") or "")
        out.append({
            "id": lid, "type": typ, "cat": category_words(x.get("categoryId")),
            "service": service_words(x.get("serviceId")) if x.get("serviceId") else "",
            "serviceId": str(x.get("serviceId") or ""), "at": _local(x.get("creationDateTime")),
            "status": str(x.get("leadStatus") or ""), "charged": bool(x.get("leadCharged")),
            "credit": credit, "rated": bool(x.get("leadFeedbackSubmitted")) or bool(credit),
            "phone": "" if relay else _digits(cd.get("phoneNumber")), "relay": relay,
            "name": re.sub(r"\s+", " ", str(cd.get("consumerName") or "")).strip()[:80],
            "calls": len(secs), "talkSecs": sum(secs), "longest": max(secs) if secs else 0,
            "text": (texts[0] if texts else "")[:400],
        })
    out.sort(key=lambda l: l["at"], reverse=True)
    return out


def rate_reason(lead, today):
    """Why this charged lead is worth "Rate this lead", or ''."""
    if not lead.get("charged") or lead.get("rated"):
        return ""
    day = str(lead.get("at") or "")[:10]
    if not _day_ok(day) or datetime.date.fromisoformat(day) < today - datetime.timedelta(days=RATE_DAYS):
        return ""
    text = lead.get("text") or ""
    if JOB_SEEKER.search(text):
        return "Asking for a job, not for work"
    if SELLING.search(text):
        return "Selling something to you"
    if lead.get("type") == "call" and lead.get("calls") and lead.get("talkSecs", 0) < SHORT_CALL_S:
        return "A call under %d seconds, and Google charged for it" % SHORT_CALL_S
    return ""


# ---------------------------------------------------------------- the numbers

def money_parts(day_rows):
    """Cost by day and the campaign's daily budget, from the campaign rows."""
    days, budget, names = {}, 0, {}
    for r in day_rows:
        m, s, c = r.get("metrics") or {}, r.get("segments") or {}, r.get("campaign") or {}
        d = s.get("date")
        if not d:
            continue
        cur = days.setdefault(d, [0, 0.0, 0, 0])
        cur[0] += _cents(m.get("costMicros"))
        cur[1] += float(m.get("conversions") or 0)
        cur[2] += int(m.get("impressions") or 0)
        cur[3] += int(m.get("clicks") or 0)
        if c.get("id"):
            names[str(c["id"])] = {"name": c.get("name") or "", "status": c.get("status") or ""}
            if str(c.get("status") or "") == "ENABLED":
                budget = max(budget, _cents((r.get("campaignBudget") or {}).get("amountMicros")))
    for d in days:
        days[d][1] = round(days[d][1], 2)
    return days, budget, names


def _sum(days, start, end):
    t = [0, 0.0, 0, 0]
    for d, v in days.items():
        if start <= d <= end:
            for i in range(4):
                t[i] += v[i]
    return {"cost": t[0], "leads": round(t[1], 2), "impressions": t[2], "clicks": t[3]}


def weeks_of(days, today, leads=()):
    """Sunday-to-Saturday weeks, newest first, with what each cost and
    brought, and how many of every lead (all of them, not only the ones
    kept to show) came by call and by message."""
    out, kinds = {}, {}
    for d, v in days.items():
        cur = out.setdefault(_week_start(d), [0, 0.0, 0, 0])
        for i in range(4):
            cur[i] += v[i]
    for l in leads:
        day = str(l.get("at") or "")[:10]
        if _day_ok(day):
            k = kinds.setdefault(_week_start(day), {"calls": 0, "messages": 0})
            if l.get("type") == "call":
                k["calls"] += 1
            elif l.get("type") == "message":
                k["messages"] += 1
    res = []
    for w in sorted(out, reverse=True):
        end = (datetime.date.fromisoformat(w) + datetime.timedelta(days=6)).isoformat()
        v = out[w]
        res.append(dict({"start": w, "end": end, "cost": v[0], "leads": round(v[1], 2), "impressions": v[2],
                         "clicks": v[3], "partial": end >= today.isoformat()},
                        **kinds.get(w, {"calls": 0, "messages": 0})))
    return res


def months_of(days):
    out = {}
    for d, v in days.items():
        cur = out.setdefault(d[:7], [0, 0.0, 0, 0])
        for i in range(4):
            cur[i] += v[i]
    return [{"month": m, "cost": v[0], "leads": round(v[1], 2), "impressions": v[2]}
            for m, v in sorted(out.items(), reverse=True)]


def brought(leads):
    """What the ad brought in, counting each job or snow account once."""
    jobs, snow, bids = {}, set(), {}
    for l in leads:
        m = l.get("match") or {}
        if m.get("kind") == "job":
            jobs[m["id"]] = m.get("cents") or 0
        elif m.get("kind") == "snow":
            snow.add(m["id"])
        elif m.get("kind") == "bid":
            bids[m["id"]] = m.get("cents") or 0
    return {"jobs": len(jobs), "wonCents": sum(jobs.values()), "snowAccounts": len(snow),
            "bids": len(bids), "bidCents": sum(bids.values())}


def _dollars(cents):
    return "$" + format(int(round(cents / 100.0)), ",")


def tips(days, budget, leads, today):
    """Plain-number advice: only what the numbers clearly say."""
    out = []
    end = (today - datetime.timedelta(days=1)).isoformat()
    s28 = (today - datetime.timedelta(days=28)).isoformat()
    s56 = (today - datetime.timedelta(days=56)).isoformat()
    s29 = (today - datetime.timedelta(days=29)).isoformat()
    last, prev = _sum(days, s28, end), _sum(days, s56, s29)
    ran = len([d for d in days if s28 <= d <= end])       # days Google says it ran
    if budget and ran >= 21:
        allowed = budget * ran
        share = last["cost"] / float(allowed)
        if share < BUDGET_LOW:
            out.append({"id": "budgetlow", "title": "Your budget isn’t what’s holding the ad back",
                        "why": "In the last 4 weeks it spent %s of the %s its budget allows. Raising the budget won’t "
                               "bring more leads; Google simply isn’t finding more people to show it to." %
                               (_dollars(last["cost"]), _dollars(allowed))})
        elif share > BUDGET_HIGH and last["leads"]:
            out.append({"id": "budgethigh", "title": "The ad is using nearly all its budget",
                        "why": "%s of %s in 4 weeks. More budget would likely mean more leads, at about %s each." %
                               (_dollars(last["cost"]), _dollars(allowed), _dollars(last["cost"] / last["leads"]))})
    if last["leads"] >= CPL_MIN_LEADS and prev["leads"] >= CPL_MIN_LEADS:
        a, b = prev["cost"] / prev["leads"], last["cost"] / last["leads"]
        if b > a * CPL_JUMP:
            out.append({"id": "cplup", "title": "Each lead cost more these 4 weeks",
                        "why": "About %s a lead, up from %s the 4 weeks before (%g leads, then %g)." %
                               (_dollars(b), _dollars(a), last["leads"], prev["leads"])})
    settle = (today - datetime.timedelta(days=SERVICE_SETTLE_DAYS)).isoformat()
    since = (today - datetime.timedelta(days=120)).isoformat()
    by = {}
    for l in leads:
        day = str(l.get("at") or "")[:10]
        if not l.get("charged") or not l.get("service") or not (since <= day <= settle):
            continue
        k = l["cat"] + " · " + l["service"]
        cur = by.setdefault(k, {"n": 0, "known": 0, "work": 0, "bids": 0, "service": l["service"]})
        cur["n"] += 1
        kind = (l.get("match") or {}).get("kind")
        cur["known"] += kind not in ("none", None)
        cur["work"] += kind in ("job", "snow")
        cur["bids"] += kind == "bid"
    # Only when Job Hub knows how most of them went: a caller never put in
    # Job Hub may well have become work, and turning a service off on that
    # guess would cost real jobs.
    for k, v in sorted(by.items(), key=lambda x: -x[1]["n"]):
        if v["known"] >= SERVICE_NO_WORK_MIN and v["known"] * 2 >= v["n"] and not v["work"]:
            out.append({"id": "svc" + hashlib.sha1(k.encode()).hexdigest()[:8],
                        "title": "%s: %d leads, none became work yet" % (k, v["n"]),
                        "why": "In the last 4 months %d paid leads came for %s; %d of them are in Job Hub and none is a job "
                               "or a new snow account yet%s. If you don’t want that work, switching that service off in the "
                               "campaign’s settings stops paying for it." % (
                                   v["n"], v["service"].lower(), v["known"],
                                   " (%d still a bid)" % v["bids"] if v["bids"] else "")})
    missed = [l for l in leads if l.get("type") == "call" and l.get("charged") and l.get("calls")
              and l.get("talkSecs", 0) < SHORT_CALL_S and str(l.get("at") or "")[:10] >= s28]
    if len(missed) >= 2:
        out.append({"id": "missed", "title": "%d short or missed ad calls in 4 weeks were charged" % len(missed),
                    "why": "Google charges a call inside your ad hours once the caller waits 20 seconds, even when "
                           "nobody picks up. If nobody can answer at some of those hours, shorten the ad schedule; "
                           "and rate these calls (they’re in the money-back list) in case Google gives it back."})
    return out


# ---------------------------------------------------------------- callers become leads

def lead_id_for(google_id):
    return "ld" + hashlib.sha1(("gads" + str(google_id)).encode()).hexdigest()[:14]


def _tag(lead, services):
    key = (lead.get("serviceId") or "") + " " + (lead.get("cat") or "").lower()
    for google, mine in TAG_WORDS:
        if google.search(key):
            for s in services:
                if mine.search(s):
                    return [s]
            return []
    return []


def lead_record(lead, services, stamp):
    """A Job Hub lead (customers/ld...) for one ad caller."""
    try:
        when = datetime.datetime.fromisoformat(lead["at"]) if len(lead.get("at") or "") >= 16 else None
    except ValueError:
        when = None
    what = lead["cat"].lower() + (" (" + lead["service"].lower() + ")" if lead.get("service") else "")
    talk = ("Talked %d min." % max(1, round(lead["talkSecs"] / 60.0)) if lead.get("talkSecs", 0) >= 60 else
            "The call lasted %d seconds." % lead["talkSecs"] if lead.get("calls") else "")
    first, _, last = (lead.get("name") or "").partition(" ")
    phone = phone_words(lead.get("phone") or "")
    how = {"call": "Called", "message": "Messaged", "booking": "Booked"}.get(lead.get("type"), "Came")
    return {
        "id": lead_id_for(lead["id"]), "firstName": first[:60], "lastName": last[:60], "business": "",
        "email": "", "phone": phone, "mobile": "", "street": "", "city": "", "state": "",
        "zip": "", "tags": _tag(lead, services), "address": "",
        "name": lead.get("name") or ("Google ad caller · " + phone if phone else "Google ad lead"),
        "note": ("%s through the Google ad%s about %s. %s" % (
            how, " on %s %d at %s" % (when.strftime("%b"), when.day, when.strftime("%I:%M %p").lstrip("0")) if when else "",
            what, talk)).strip(),
        "source": "google", "addedAt": stamp,
        "fromGoogleAds": {"leadId": lead["id"], "type": lead.get("type"), "at": lead.get("at"),
                          "category": lead.get("cat"), "service": lead.get("service") or "",
                          "talkSecs": lead.get("talkSecs") or 0, "calls": lead.get("calls") or 0},
    }


def _call_back_card(db, rec, lead):
    """A My to-dos card when the call was missed or cut short: call them back."""
    from google.api_core.exceptions import AlreadyExists
    try:
        board = db.collection("boards").document("todo").get()
        cols = [c for c in ((board.to_dict() or {}).get("columns") or []) if c.get("id")] if board.exists else []
        if not cols:
            return
        col = next((c["id"] for c in cols if str(c.get("name") or "").strip().lower() == "today"), cols[0]["id"])
        now = dg._now()
        db.collection("boards").document("todo").collection("cards").document("lc" + rec["id"][2:]).create({
            "title": ("📞 Call back " + rec["name"] + " — missed Google ad call")[:200],
            "notes": "\n".join([rec["note"], "Their number: " + rec["phone"],
                                "On Customers → Leads as " + rec["name"] + ". If they waited 20 seconds or more inside "
                                "your ad hours, Google charged for this call: if they don’t want work done, rate it in "
                                "Google Ads (Media → Website → 📣 Google ad has the link)."])[:5000],
            "checklist": [], "column": col, "order": int(now.timestamp() * 1000), "due": now.date().isoformat(),
            "dueTime": None, "remindMins": None, "hasReminder": False, "remindUids": [], "noReminder": False,
            "type": "phone", "urgency": "high", "labels": [], "color": None, "assignees": [], "jobId": None,
            "jobName": rec["name"], "jobNum": None, "noClaude": True, "leadId": rec["id"], "doneAt": None,
            "createdAt": now.isoformat(), "createdBy": "Job Hub (Google Ads)", "updatedAt": now.isoformat(),
            "updatedBy": "Job Hub (Google Ads)"})
    except AlreadyExists:
        return
    except Exception as err:    # noqa: BLE001 -- the lead is made either way
        print("googleads: call-back card not made for", rec["id"], "--", err)


def add_lead(db, lead, services, card=True):
    """One caller made a Job Hub lead (once: the id comes from Google's lead).
    Returns the record made, or None when it was there already."""
    from google.api_core.exceptions import AlreadyExists
    rec = lead_record(lead, services, dg._now().isoformat())
    try:
        db.collection("customers").document(rec["id"]).create(rec)
    except AlreadyExists:
        return None
    if card and lead.get("calls") and lead.get("talkSecs", 0) < SHORT_CALL_S:
        _call_back_card(db, rec, lead)
    return rec


# ---------------------------------------------------------------- the hourly read

def sync(db, now=None):
    """Read the account, match every lead, save the report, make new callers
    leads. Returns {leads, added} or {error}."""
    now = now or dg._now()
    today = now.date()
    ref = db.collection(STATE[0]).document(STATE[1])
    conf = ref.get().to_dict() or {}
    start = (today - datetime.timedelta(days=DAYS_BACK)).isoformat()
    try:
        cust = customer(db)
        token = _token()
        day_rows = search(db, q_days(start, today.isoformat()), token, cust)
        lead_rows = search(db, q_leads(start), token, cust)
        talk_rows = search(db, q_talk(start), token, cust)
    except Exception as e:      # noqa: BLE001 -- said on the screen; tried again next hour
        ref.set({"error": str(e)[:400], "errorAt": now.isoformat(), "noAccess": isinstance(e, NoAccess)}, merge=True)
        return {"error": str(e)[:400]}
    days, budget, campaigns = money_parts(day_rows)
    leads = leads_of(lead_rows, talk_rows)
    hub = job_hub(db)
    for l in leads:
        l["match"] = match(l, hub)
        l["rate"] = rate_reason(l, today)
    # From the first read on, each new caller nobody in Job Hub knows becomes
    # a lead. Callers from before are only listed (Add to Leads by hand).
    leads_from = str(conf.get("leadsFrom") or "")
    if not leads_from:
        leads_from = now.strftime("%Y-%m-%dT%H:%M")
        ref.set({"leadsFrom": leads_from}, merge=True)
    made = dict(conf.get("made") or {})       # Google lead id -> the Job Hub lead made for it, ever
    fresh = {}
    import leads as leadmail
    services = leadmail._services(db)
    added = []
    for l in reversed(leads):                 # oldest first: a number that calls twice is made a lead once
        # Only once its call shows (calls): Google's lead can come before its
        # call's row, and a call it doesn't know the length of isn't judged
        # missed or not. Once made, never again, even after he deletes it.
        if l["type"] != "call" or not l["phone"] or not l["calls"] or l["at"] < leads_from or l["id"] in made:
            continue
        if l["match"]["kind"] != "none":
            continue
        l["match"] = match(l, hub)            # an earlier call this run may have made them a lead already
        if l["match"]["kind"] != "none":
            continue
        rec = add_lead(db, l, services)
        lid = lead_id_for(l["id"])
        fresh[l["id"]] = lid
        hub["people"][lid] = {"name": (rec or {}).get("name") or "", "phone": l["phone"]}
        hub["byPhone"].setdefault(l["phone"], []).append(("person", lid))
        l["match"] = {"kind": "known", "id": lid, "name": (rec or {}).get("name") or "", "stage": "", "cents": 0}
        if rec:
            added.append(rec["id"])
    if fresh:
        ref.set({"made": fresh}, merge=True)
    since = min(days) if days else start
    yesterday = (today - datetime.timedelta(days=1)).isoformat()
    rep = {
        "at": now.isoformat(), "from": since, "budgetCents": budget, "campaigns": campaigns,
        "ocid": str(conf.get("ocid") or ""), "leadsFrom": leads_from,
        "days": days, "weeks": weeks_of(days, today, leads)[:26], "months": months_of(days),
        "total": dict(_sum(days, since, today.isoformat()), **brought(leads)),
        "last28": _sum(days, (today - datetime.timedelta(days=28)).isoformat(), yesterday),
        "leads": leads[:LEADS_SHOWN], "leadCount": len(leads),
        "toRate": sum(1 for l in leads if l.get("rate")),
        "tips": tips(days, budget, leads, today), "added": {},
    }
    db.collection(REPORT[0]).document(REPORT[1]).set(rep)
    ref.set({"syncedAt": now.isoformat(), "error": None, "noAccess": None}, merge=True)
    return {"leads": len(leads), "added": added}


def run(db, now=None):
    """The five-minute reminders run: at most once an hour, 6 am to 10 pm."""
    now = now or dg._now()
    if not FROM_HOUR <= now.hour < UNTIL_HOUR:
        return []
    from google.cloud import firestore as fs
    claim = db.collection("reminderLog").document("googleads_sync")

    @fs.transactional
    def take(tx):
        snap = claim.get(transaction=tx)
        last = ((snap.to_dict() or {}) if snap.exists else {}).get("at")
        if last:
            try:
                if now - datetime.datetime.fromisoformat(last) < datetime.timedelta(minutes=SYNC_EVERY_MIN):
                    return False
            except ValueError:
                pass
        tx.set(claim, {"at": now.isoformat()})
        return True
    if not take(db.transaction()):
        return []
    r = sync(db, now)
    if r.get("error"):
        print("googleads: sync failed:", r["error"])
    return []


def add_by_hand(db, google_id):
    """His Add to Leads on a caller in the report: {lead, already} or {error}.
    Checked against Job Hub as it is now (the report may be an hour old), and
    noted in the report's own `added` map, never by rewriting its list (the
    hourly read may be writing it at the same moment)."""
    google_id = str(google_id or "")
    ref = db.collection(REPORT[0]).document(REPORT[1])
    rep = ref.get().to_dict() or {}
    lead = next((l for l in rep.get("leads") or [] if str(l.get("id")) == google_id), None)
    if not lead:
        return {"error": "That lead isn’t in the Google Ads report."}
    if not (lead.get("phone") or lead.get("name")):
        return {"error": "Google gave no number or name for that lead."}
    conf_ref = db.collection(STATE[0]).document(STATE[1])
    made = (conf_ref.get().to_dict() or {}).get("made") or {}
    if google_id in made:
        return {"lead": made[google_id], "already": True}
    now_match = match(lead, job_hub(db))
    if now_match["kind"] != "none":
        return {"lead": now_match.get("id") or "", "already": True, "kind": now_match["kind"]}
    import leads as leadmail
    rec = add_lead(db, lead, leadmail._services(db), card=False)
    lid = lead_id_for(google_id)
    conf_ref.set({"made": {google_id: lid}}, merge=True)
    ref.update({"added." + google_id: lid})
    return {"lead": lid, "already": rec is None}


# ---------------------------------------------------------------- the weekly email's part

def week_part(db, start, end):
    """The website report's Google Ads lines for one Sunday-to-Saturday week,
    from the hourly report (read again first when it's over two hours old)."""
    snap = db.collection(REPORT[0]).document(REPORT[1]).get().to_dict() or {}
    try:
        if not snap.get("at") or dg._now() - datetime.datetime.fromisoformat(snap["at"]) > datetime.timedelta(hours=2):
            if not sync(db).get("error"):
                snap = db.collection(REPORT[0]).document(REPORT[1]).get().to_dict() or snap
    except Exception as e:      # noqa: BLE001 -- the older numbers still say something
        print("googleads: read again failed:", e)
    if not snap.get("at"):
        return {"off": True}
    w = _sum(snap.get("days") or {}, start, end)
    wk = next((x for x in snap.get("weeks") or [] if x.get("start") == start), {})
    return {"week": w, "calls": wk.get("calls", 0), "messages": wk.get("messages", 0),
            "total": snap.get("total") or {}, "from": snap.get("from"),
            "tips": (snap.get("tips") or [])[:3], "toRate": snap.get("toRate", 0)}


# ---------------------------------------------------------------- setting it up

def _keys(row, pre=""):
    """The field names in a row, flattened (what Google actually filled in)."""
    out = []
    for k, v in (row or {}).items():
        if isinstance(v, dict):
            out += _keys(v, pre + k + ".")
        else:
            out.append(pre + k)
    return out


ROWS_SHOWN = 200


def check(db, query=None):
    """One look at what Google gives back, for setting this up. With `query`
    (a GAQL search, read only by its nature) the owner gets its first
    ROWS_SHOWN rows as Google gave them, to see a field's real shape."""
    if query:
        try:
            rows = search(db, str(query)[:4000])
        except Exception as e:  # noqa: BLE001
            return {"error": str(e)[:600]}
        return {"rows": len(rows), "first": rows[:ROWS_SHOWN]}
    today = dg._now().date()
    start = (today - datetime.timedelta(days=30)).isoformat()
    out = {"version": VERSION}
    for name, gaql in (("days", q_days(start, today.isoformat())), ("leads", q_leads(start)), ("talk", q_talk(start))):
        try:
            rows = search(db, gaql)
            out[name] = {"rows": len(rows), "fields": sorted({k for r in rows[:50] for k in _keys(r)})}
        except Exception as e:  # noqa: BLE001
            out[name] = {"error": str(e)[:400], "noAccess": isinstance(e, NoAccess)}
    return out

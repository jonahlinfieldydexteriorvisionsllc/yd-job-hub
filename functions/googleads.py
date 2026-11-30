"""Google Ads: reading Jonah's ad account (read only) for Job Hub.

His Google ad is the old Local Services ad, which Google turned into one
pay-per-lead Performance Max campaign in his Google Ads account on 8 Sep 2026.
This module only ever READS it: what the ad cost, the leads it brought (calls
and messages, with the caller's number), and how those leads went. Nothing
here can change the ad or spend money: the server's own account was added to
the Ads account as a read-only user, and every call is a search.

Access (30 Nov 2026): since 9 Sep 2026 Google Ads API access belongs to the
Google Cloud project, not a developer token, and no manager account is needed.
The API is enabled in yd-job-hub; production reads need the project's Explorer
access (Google Ads API overview page, "Apply for access"). Until then Google
answers CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION, which is reported as such.
"""

import time

import requests

import digest as dg

STATE = ("settings", "googleAds")   # .customer = his Ads account number, digits only (kept out of this public code)
VERSION = "v26"
SCOPE = "https://www.googleapis.com/auth/adwords"
URL = "https://googleads.googleapis.com/%s/customers/%s/googleAds:search"
TIMEOUT = 40
PAGES_MAX = 20                       # 20 x 10,000 rows: far past anything this account has

_tokens = {}


class NoAccess(Exception):
    """Google refused the read: not set up yet, or the access was taken away."""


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


def _keys(row, pre=""):
    """The field names in a row, flattened (what Google actually filled in)."""
    out = []
    for k, v in (row or {}).items():
        if isinstance(v, dict):
            out += _keys(v, pre + k + ".")
        else:
            out.append(pre + k)
    return out


PROBES = {
    "campaignDays": "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, "
                    "campaign_budget.amount_micros, segments.date, metrics.cost_micros, metrics.conversions, "
                    "metrics.impressions, metrics.clicks FROM campaign WHERE segments.date DURING LAST_30_DAYS",
    "campaignWeeks": "SELECT campaign.id, segments.week, metrics.cost_micros, metrics.conversions, metrics.impressions "
                     "FROM campaign WHERE segments.date DURING LAST_30_DAYS",
    "leads": "SELECT local_services_lead.id, local_services_lead.lead_type, local_services_lead.category_id, "
             "local_services_lead.service_id, local_services_lead.creation_date_time, local_services_lead.lead_status, "
             "local_services_lead.lead_charged, local_services_lead.credit_details.credit_state, "
             "local_services_lead.lead_feedback_submitted, local_services_lead.contact_details, "
             "local_services_lead.locale, local_services_lead.note FROM local_services_lead",
    "conversations": "SELECT local_services_lead_conversation.id, local_services_lead_conversation.conversation_channel, "
                     "local_services_lead_conversation.participant_type, local_services_lead_conversation.lead, "
                     "local_services_lead_conversation.event_date_time, "
                     "local_services_lead_conversation.phone_call_details.call_duration_millis, "
                     "local_services_lead_conversation.phone_call_details.call_recording_url, "
                     "local_services_lead_conversation.message_details.text, "
                     "local_services_lead_conversation.message_details.attachment_urls "
                     "FROM local_services_lead_conversation",
}


ROWS_SHOWN = 200


def check(db, query=None):
    """One look at what Google gives back, for setting this up: for each probe
    whether it worked, how many rows, which fields came, and a few counts.
    No phone numbers or names leave here: only whether they are filled in.
    With `query` (a GAQL search, read only by its nature) the owner gets its
    first ROWS_SHOWN rows as Google gave them, to see a field's real shape."""
    if query:
        try:
            rows = search(db, str(query)[:4000])
        except Exception as e:  # noqa: BLE001
            return {"error": str(e)[:600]}
        return {"rows": len(rows), "first": rows[:ROWS_SHOWN]}
    out = {"version": VERSION}
    try:
        cust = customer(db)
        token = _token()
    except Exception as e:      # noqa: BLE001
        return dict(out, error="no token: %s" % str(e)[:300])
    for name, gaql in PROBES.items():
        try:
            rows = search(db, gaql, token, cust)
        except Exception as e:  # noqa: BLE001 -- each probe says its own answer
            out[name] = {"error": str(e)[:400], "noAccess": isinstance(e, NoAccess)}
            continue
        fields = sorted({k for r in rows[:50] for k in _keys(r)})
        res = {"rows": len(rows), "fields": fields}
        if name.startswith("campaign"):
            m = [r.get("metrics") or {} for r in rows]
            res["cost"] = round(sum(int(x.get("costMicros") or 0) for x in m) / 1e6, 2)
            res["conversions"] = round(sum(float(x.get("conversions") or 0) for x in m), 2)
            res["impressions"] = sum(int(x.get("impressions") or 0) for x in m)
        if name == "leads":
            lead = [r.get("localServicesLead") or {} for r in rows]
            res["types"] = {}
            for x in lead:
                res["types"][x.get("leadType") or "?"] = res["types"].get(x.get("leadType") or "?", 0) + 1
            res["withPhone"] = sum(1 for x in lead if (x.get("contactDetails") or {}).get("phoneNumber"))
            res["withName"] = sum(1 for x in lead if (x.get("contactDetails") or {}).get("consumerName"))
            res["oldest"] = min((x.get("creationDateTime") or "" for x in lead), default="")
            res["newest"] = max((x.get("creationDateTime") or "" for x in lead), default="")
        out[name] = res
    return out

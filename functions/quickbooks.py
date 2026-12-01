"""YD Job Hub -- the QuickBooks piece.

Why this is on a server rather than in the app: connecting to QuickBooks needs
a client secret, and anything in the app is readable by anyone who opens it --
the code is in a public repository. So the secret lives here, the tokens live
here, and the app asks this service. No QuickBooks credential ever reaches a
phone or a browser.

THE POINT OF ALL THIS. The owner was copying invoices out of Job Hub and into
QuickBooks by hand after every storm, then keeping the invoice numbers in step
between the two. Connecting them properly removes both jobs at once:

  * invoices are created in QuickBooks directly, so there is no file to export
    and no import to run;

  * the invoice number is never guessed. QuickBooks assigns it from its own
    sequence and hands it back, and that number is written onto the storm. The
    two can no longer drift, because only one of them is counting.

Three things shape the implementation.

TOKENS ARE THE WHOLE GAME. An access token lasts an hour; the refresh token
lasts a hundred days AND ROTATES every time it is used, so the new one must be
stored or the connection is dead. They live in a Firestore collection no client
can read -- not covered by any rule, so the default deny applies, while this
service reaches it through the Admin SDK which bypasses rules entirely.

THE HUNDRED DAYS ARE A TRAP FOR THIS BUSINESS IN PARTICULAR. Snow runs November
to April. Left alone from April to November the refresh token expires over the
summer and the connection is quietly dead by the first storm -- discovered at
4am in a plough truck. So there is a keepalive endpoint for a scheduled job to
call weekly, which refreshes the token for no reason other than keeping it warm.

NOTHING HERE TRUSTS THE CALLER. Every endpoint the app uses demands a Firebase
sign-in token belonging to an active owner, exactly as the Claude endpoint does.
The OAuth callback, which cannot carry a header, is tied back to the person who
started it through a one-use state value stored before they were sent to Intuit.
"""

import contextlib
import datetime
import hashlib
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
import uuid
from html import escape as html_escape

import requests
from firebase_admin import firestore
from google.api_core.exceptions import AlreadyExists

import stages

# ---------------------------------------------------------------- config

# Intuit publishes its OAuth endpoints in a discovery document and asks apps
# to read them from there, so that a moved endpoint does not silently break the
# connection. The addresses below are only the fallback for when the document
# itself cannot be fetched -- a connection should not fail because of that.
DISCOVERY_URL = {
    "sandbox": "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration",
    "production": "https://developer.api.intuit.com/.well-known/openid_configuration",
}
FALLBACK_ENDPOINTS = {
    "authorization_endpoint": "https://appcenter.intuit.com/connect/oauth2",
    "token_endpoint": "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    "revocation_endpoint": "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
}
DISCOVERY_HOURS = 24        # re-read once a day; endpoints rarely move
SCOPE = "com.intuit.quickbooks.accounting"

# The accounting API's shape changes between minor versions; pinning one means
# a change at Intuit's end cannot silently alter what an invoice looks like.
MINOR_VERSION = "75"

# Sandbox until the production keys exist. Everything is identical apart from
# this host, so the same code proves itself against a practice company first.
API_BASE = {
    "sandbox": "https://sandbox-quickbooks.api.intuit.com",
    "production": "https://quickbooks.api.intuit.com",
}

STATE_MINUTES = 15          # how long a half-finished connection stays valid
TOKEN_DOC = ("integrations", "quickbooks")
STATE_COLLECTION = "integrationState"

# Failures that are Intuit's and usually pass: throttling and their own server
# trouble. These are tried again after a growing pause; anything else is a real
# answer and goes straight back to the owner.
RETRY_STATUSES = (429, 500, 502, 503, 504)
RETRY_WAITS = (1, 3, 8)     # seconds before each further try; three, then give up
MAX_RETRY_AFTER = 30        # never sit longer than this on Intuit's say-so


class ReconnectNeeded(PermissionError):
    """QuickBooks will not accept this connection any more; it must be remade.

    A PermissionError so the web layer turns it into {"reconnect": true}, which
    is what makes the app show the Connect button instead of a vague failure.
    """


def _env(name, default=""):
    return os.environ.get(name, default)


def _api_base():
    return API_BASE.get(_env("QB_ENV", "sandbox"), API_BASE["sandbox"])


_discovered = {"at": None, "env": None, "endpoints": None}


def _endpoint(name):
    """One OAuth endpoint, from Intuit's discovery document, cached for a day."""
    env = _env("QB_ENV", "sandbox")
    now = _now()
    fresh = (
        _discovered["endpoints"]
        and _discovered["env"] == env
        and now - _discovered["at"] < datetime.timedelta(hours=DISCOVERY_HOURS)
    )
    if not fresh:
        try:
            resp = requests.get(DISCOVERY_URL.get(env, DISCOVERY_URL["sandbox"]), timeout=10)
            doc = resp.json() if resp.status_code == 200 else {}
            found = {k: doc[k] for k in FALLBACK_ENDPOINTS if doc.get(k)}
            if len(found) == len(FALLBACK_ENDPOINTS):
                _discovered.update(at=now, env=env, endpoints=found)
            else:
                print("quickbooks discovery document incomplete (%d), using fallback" % resp.status_code)
        except Exception as e:              # noqa: BLE001 -- fallback below
            print("quickbooks discovery document unavailable, using fallback:", e)
    if _discovered["endpoints"] and _discovered["env"] == env:
        return _discovered["endpoints"][name]
    return FALLBACK_ENDPOINTS[name]


def _redirect_uri():
    return _env("QB_REDIRECT_URI")


def _app_url():
    return _env("QB_APP_URL", "https://jonahlinfieldydexteriorvisionsllc.github.io/yd-job-hub/")


def _client():
    """Client id and secret, or a clear complaint about which is missing."""
    cid = _env("QB_CLIENT_ID")
    secret = _env("QB_CLIENT_SECRET")
    missing = [n for n, v in (("QB_CLIENT_ID", cid), ("QB_CLIENT_SECRET", secret)) if not v]
    if missing:
        raise RuntimeError("QuickBooks is not configured yet (missing %s)" % ", ".join(missing))
    return cid, secret


# ---------------------------------------------------------------- storage


def _db():
    return firestore.client()


def _tokens_ref():
    return _db().collection(TOKEN_DOC[0]).document(TOKEN_DOC[1])


# The tokens, held for one run that asks QuickBooks several things in a row
# (the hourly sweep) instead of read from Firestore before every question.
# Per thread: another request on the same instance reads its own.
_held = threading.local()


@contextlib.contextmanager
def _holding_tokens():
    _held.on, _held.tokens = True, None
    try:
        yield
    finally:
        _held.on, _held.tokens = False, None


def _load_tokens(fresh=False):
    holding = getattr(_held, "on", False)
    if holding and not fresh and _held.tokens is not None:
        return dict(_held.tokens) if _held.tokens else None
    snap = _tokens_ref().get()
    data = snap.to_dict() if snap.exists else None
    if holding:
        _held.tokens = dict(data) if data else {}
    return data


def _save_tokens(data):
    _tokens_ref().set(data, merge=True)
    # A refresh in the middle of a run: what is held is the new pair.
    if getattr(_held, "on", False) and _held.tokens is not None:
        _held.tokens.update(data)


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


# ---------------------------------------------------------------- the dance


def _tid(resp):
    """Intuit's own id for a request -- the first thing their support asks for."""
    return resp.headers.get("intuit_tid", "") or "none"


def _retry_wait(resp, default):
    """Intuit's Retry-After when it gives one, within reason; ours otherwise."""
    try:
        return min(int(resp.headers.get("Retry-After", "")), MAX_RETRY_AFTER)
    except ValueError:
        return default


def _send(method, url, retry=True, **kwargs):
    """One request to Intuit, tried again when the failure is theirs and passing.

    Only throttling, Intuit server errors and a dropped connection are retried.
    A request that changes something (an invoice) must carry a requestid, which
    makes Intuit answer a repeat with the original result rather than doing the
    work twice -- otherwise a retry after a timeout could raise a second invoice.
    An email QuickBooks sends (invoice/{id}/send) takes no requestid, so it is
    never tried again (retry=False): one that went out but answered late
    would reach the customer twice.
    """
    for wait in (RETRY_WAITS if retry else ()) + (None,):
        try:
            resp = requests.request(method, url, **kwargs)
        except (requests.ConnectionError, requests.Timeout) as e:
            if wait is None:
                raise RuntimeError("Could not reach QuickBooks: %s" % e)
            print("quickbooks %s unreachable (%s), retrying in %ds" % (method, e.__class__.__name__, wait))
            time.sleep(wait)
            continue
        if resp.status_code in RETRY_STATUSES and wait is not None:
            pause = _retry_wait(resp, wait)
            print("quickbooks %s -> %d intuit_tid=%s, retrying in %ds"
                  % (method, resp.status_code, _tid(resp), pause))
            time.sleep(pause)
            continue
        return resp


def _token_error(resp):
    """The OAuth error code, e.g. invalid_grant, or the raw text if there is none."""
    try:
        return resp.json().get("error", "") or resp.text[:300]
    except ValueError:
        return resp.text[:300]


def _fault_message(resp):
    """The human sentence out of an accounting API fault, not the whole envelope."""
    try:
        err = resp.json()["Fault"]["Error"][0]
        return err.get("Detail") or err.get("Message") or resp.text[:400]
    except (ValueError, KeyError, IndexError, TypeError):
        return resp.text[:400]


def _exchange(grant_type, **extra):
    """Swap a code or a refresh token for a fresh pair. Never logs either."""
    cid, secret = _client()
    body = {"grant_type": grant_type}
    body.update(extra)
    resp = _send(
        "POST",
        _endpoint("token_endpoint"),
        auth=(cid, secret),
        data=body,
        headers={"Accept": "application/json"},
        timeout=30,
    )
    if resp.status_code != 200:
        # Intuit puts the reason in the body; the body cannot contain our secret
        # because we sent that as a header, so it is safe to surface.
        reason = _token_error(resp)
        print("quickbooks token %s failed (%d) intuit_tid=%s: %s"
              % (grant_type, resp.status_code, _tid(resp), reason))
        if reason == "invalid_grant":
            # The refresh token has expired or the owner revoked access in
            # QuickBooks. Nothing on this side can mend that; only connecting
            # again can, so say exactly that.
            raise ReconnectNeeded(
                "QuickBooks needs connecting again -- its permission has expired "
                "or been withdrawn (Intuit ref %s)" % _tid(resp)
            )
        raise RuntimeError("QuickBooks refused the token request: %s (Intuit ref %s)"
                           % (reason, _tid(resp)))
    return resp.json()


def _store_from_response(payload, realm_id=None):
    now = _now()
    data = {
        "accessToken": payload["access_token"],
        "refreshToken": payload["refresh_token"],
        # Recorded as absolute times so a cold container knows where it stands
        # without having to guess how long it was asleep.
        "accessExpiresAt": (now + datetime.timedelta(seconds=int(payload.get("expires_in", 3600)))).isoformat(),
        "refreshExpiresAt": (now + datetime.timedelta(seconds=int(payload.get("x_refresh_token_expires_in", 8726400)))).isoformat(),
        "refreshedAt": now.isoformat(),
        "env": _env("QB_ENV", "sandbox"),
    }
    if realm_id:
        data["realmId"] = realm_id
    _save_tokens(data)
    return data


def _access_token(force_refresh=False):
    """A usable access token, refreshed if it is stale or about to be.

    The refresh token that comes back is a NEW one -- Intuit rotates it on every
    use -- so it has to be stored or the next refresh fails and the connection
    is dead with no obvious cause.
    """
    tokens = _load_tokens()
    if not tokens or not tokens.get("refreshToken"):
        raise RuntimeError("QuickBooks is not connected")
    # Tokens from the other Intuit environment (the test company, kept after the
    # switch to the real one) can never work with this environment's keys: say
    # "connect again" plainly rather than send them and get a puzzling refusal.
    if tokens.get("env") and tokens["env"] != _env("QB_ENV", "sandbox"):
        raise ReconnectNeeded(
            "QuickBooks is still connected to Intuit's %s company -- connect your %s company"
            % (("test", "real") if tokens["env"] == "sandbox" else ("real", "test"))
        )

    # The hundred-day clock, kept away from the edge.
    #
    # Refreshing rotates the refresh token and starts its hundred days again,
    # so any refresh keeps the connection alive. The app asks for status every
    # time the owner signs in, which means ordinary use maintains it by itself
    # -- but only while the access token has actually expired, and two visits
    # in one hour would not trigger one. So when the refresh token is within a
    # month of running out, refresh regardless. Job Hub is used all year for
    # landscaping, so this alone keeps a winter-only QuickBooks connection from
    # quietly dying over the summer.
    if not force_refresh:
        try:
            refresh_expires = datetime.datetime.fromisoformat(tokens["refreshExpiresAt"])
            if refresh_expires - datetime.timedelta(days=30) < _now():
                force_refresh = True
        except (KeyError, ValueError):
            pass

    if not force_refresh:
        try:
            expires = datetime.datetime.fromisoformat(tokens["accessExpiresAt"])
            # Two minutes of headroom: a token that expires mid-request is an
            # error that looks like a bug rather than an expiry.
            if expires - datetime.timedelta(minutes=2) > _now():
                return tokens["accessToken"], tokens
        except (KeyError, ValueError):
            pass

    try:
        payload = _exchange("refresh_token", refresh_token=tokens["refreshToken"])
    except ReconnectNeeded:
        # Two requests can arrive together and both decide to refresh. The first
        # rotates the refresh token, so the second is holding a used one and is
        # refused. If the stored token has moved on since we read it, that is
        # what happened -- use the new pair rather than declaring the connection
        # dead.
        latest = _load_tokens(fresh=True) or {}
        if latest.get("refreshToken") and latest["refreshToken"] != tokens["refreshToken"]:
            return latest["accessToken"], latest
        raise
    fresh = _store_from_response(payload, tokens.get("realmId"))
    return fresh["accessToken"], fresh


def _call(method, path, params=None, body=None, request_id=None, empty_body=False, retry=True):
    """One accounting API call against the connected company.

    It fetches its own token rather than being handed one, so that a 401 can be
    answered properly: an access token can be revoked or invalidated before its
    hour is up, and the right response is to refresh once and try again. Only a
    second refusal means the connection itself needs remaking.

    empty_body is for the "send" calls (email an estimate), which Intuit wants
    as an empty octet-stream POST rather than JSON.
    """
    for second_try in (False, True):
        token, tokens = _access_token(force_refresh=second_try)
        realm = tokens.get("realmId")
        if not realm:
            raise RuntimeError("QuickBooks is connected but no company was recorded")
        url = "%s/v3/company/%s/%s" % (_api_base(), realm, path.lstrip("/"))
        query = dict(params or {})
        query["minorversion"] = MINOR_VERSION
        if request_id:
            query["requestid"] = request_id
        payload = {"data": b""} if empty_body else {"json": body}
        resp = _send(
            method,
            url,
            retry=retry,
            params=query,
            headers={
                "Authorization": "Bearer %s" % token,
                "Accept": "application/json",
                "Content-Type": "application/octet-stream" if empty_body else "application/json",
            },
            timeout=40,
            **payload,
        )
        if resp.status_code == 401 and not second_try:
            print("quickbooks %s %s -> 401 intuit_tid=%s, refreshing and trying once more"
                  % (method, path, _tid(resp)))
            continue
        if resp.status_code in (401, 403):
            print("quickbooks %s %s -> %d intuit_tid=%s" % (method, path, resp.status_code, _tid(resp)))
            raise ReconnectNeeded("QuickBooks rejected the connection (Intuit ref %s)" % _tid(resp))
        if resp.status_code >= 400:
            reason = _fault_message(resp)
            print("quickbooks %s %s -> %d intuit_tid=%s: %s"
                  % (method, path, resp.status_code, _tid(resp), reason))
            err = RuntimeError("QuickBooks said no: %s (Intuit ref %s)" % (reason, _tid(resp)))
            err.status = resp.status_code       # 400: what was sent was refused
            raise err
        return resp.json() if resp.content else {}


# A record QuickBooks hands back as just made, though it was made longer ago
# than this, is its answer to an earlier request with the same request id.
REPLAY_AFTER = datetime.timedelta(seconds=30)


def _make(entity, body, request_id):
    """A new estimate or invoice, made under a request id -- and really there.

    QuickBooks answers a request id it has seen before with what it made
    then, so a retry or a second press never makes two. It does that even
    when the record has since been DELETED there: 22 Oct 2026, Jonah deleted
    estimate #1688 and put the bid in again; QuickBooks answered with the
    deleted #1688, made nothing, and Job Hub said it was saved. An answer made
    more than a moment ago is such a replay -- if QuickBooks no longer has
    it, it is made again under a new request id."""
    path = entity.lower()
    made = _call("POST", path, body=body, request_id=request_id).get(entity) or {}
    created = _parse_time((made.get("MetaData") or {}).get("CreateTime"))
    if made.get("Id") and created and _now() - created > REPLAY_AFTER \
            and not _query_one(entity, "Id = '%s'" % _quote(made["Id"])):
        print("quickbooks: %s %s was made earlier and deleted since; making it again" % (path, made["Id"]))
        again = hashlib.sha1((request_id + "|" + _now().isoformat()).encode()).hexdigest()
        made = _call("POST", path, body=body, request_id=again).get(entity) or {}
    return made


# ---------------------------------------------------------------- endpoints


def connect_url(uid):
    """Where to send the owner to authorise, with a one-use state tying it back."""
    cid, _ = _client()
    if not _redirect_uri():
        raise RuntimeError("QuickBooks is not configured yet (missing QB_REDIRECT_URI)")

    state = secrets.token_urlsafe(24)
    _db().collection(STATE_COLLECTION).document(state).set(
        {"uid": uid, "createdAt": _now().isoformat()}
    )
    query = urllib.parse.urlencode(
        {
            "client_id": cid,
            "response_type": "code",
            "scope": SCOPE,
            "redirect_uri": _redirect_uri(),
            "state": state,
        }
    )
    return {"url": "%s?%s" % (_endpoint("authorization_endpoint"), query)}


def callback(request):
    """Intuit sends the owner back here. Returns (html, status)."""
    args = request.args
    error = args.get("error")
    if error:
        return _closing_page("QuickBooks was not connected: %s" % error, ok=False)

    code = args.get("code")
    state = args.get("state")
    realm_id = args.get("realmId")
    if not (code and state and realm_id):
        return _closing_page("That link was incomplete. Start again from Job Hub.", ok=False)

    ref = _db().collection(STATE_COLLECTION).document(state)
    snap = ref.get()
    if not snap.exists:
        # The same return loaded a second time -- a reload, the back button, or
        # a browser that fetched the page twice. The first load used the state
        # up and connected; this one used to say "not recognised", and on
        # 6 Oct that read as a failed connection when QuickBooks was connected.
        held = _load_tokens() or {}
        try:
            just = _now() - datetime.datetime.fromisoformat(held.get("connectedAt") or "") \
                < datetime.timedelta(minutes=STATE_MINUTES)
        except (TypeError, ValueError):
            just = False
        if just and held.get("realmId") == realm_id and held.get("refreshToken"):
            return _closing_page("QuickBooks is connected.", ok=True)
        return _closing_page("That connection attempt was not recognised.", ok=False)
    started = snap.to_dict()
    ref.delete()                            # one use only

    try:
        began = datetime.datetime.fromisoformat(started["createdAt"])
        if _now() - began > datetime.timedelta(minutes=STATE_MINUTES):
            return _closing_page("That took too long. Start again from Job Hub.", ok=False)
    except (KeyError, ValueError):
        return _closing_page("That connection attempt was not recognised.", ok=False)

    try:
        payload = _exchange(
            "authorization_code", code=code, redirect_uri=_redirect_uri()
        )
        _store_from_response(payload, realm_id)
        _save_tokens({"connectedBy": started.get("uid", ""), "connectedAt": _now().isoformat()})
    except Exception as e:                  # noqa: BLE001 -- shown, not swallowed
        print("quickbooks callback failed:", e)
        return _closing_page("QuickBooks could not be connected. %s" % e, ok=False)

    return _closing_page("QuickBooks is connected.", ok=True)


def _closing_page(message, ok):
    """A plain page that sends them back to the app.

    The message is escaped because part of it can come from the address bar:
    the `error` Intuit sends back is just a query parameter, so a link to
    /qb/callback?error=<script>... ran that script on this service's page.
    """
    colour = "#2f8f5b" if ok else "#c8492b"
    html = (
        "<!doctype html><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        "<title>QuickBooks</title>"
        "<style>body{font-family:system-ui,sans-serif;background:#f1edf6;color:#2b2433;"
        "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"
        "padding:24px}div{background:#fff;border-radius:14px;padding:32px 28px;max-width:400px;"
        "text-align:center;box-shadow:0 14px 44px rgba(43,36,51,.14)}"
        "h1{font-size:20px;margin:0 0 10px;color:%s}p{font-size:14px;color:#7b7188;margin:0 0 20px}"
        "a{display:inline-block;background:#66418f;color:#fff;text-decoration:none;padding:13px 20px;"
        "border-radius:8px;font-size:13px;font-weight:700;letter-spacing:.6px}</style>"
        "<div><h1>%s</h1><p>You can close this and go back to Job Hub.</p>"
        "<a href='%s'>Back to Job Hub</a></div>"
    ) % (colour, html_escape(str(message)), html_escape(_app_url(), quote=True))
    return html, (200 if ok else 400)


def status():
    """What the app shows on its QuickBooks screen."""
    tokens = _load_tokens()
    if not tokens or not tokens.get("refreshToken"):
        return {"connected": False, "env": _env("QB_ENV", "sandbox")}

    out = {
        "connected": True,
        "env": tokens.get("env", _env("QB_ENV", "sandbox")),
        "realmId": tokens.get("realmId", ""),
        "connectedAt": tokens.get("connectedAt", ""),
        "refreshedAt": tokens.get("refreshedAt", ""),
        "refreshExpiresAt": tokens.get("refreshExpiresAt", ""),
    }
    try:
        info = _call("GET", "companyinfo/%s" % tokens.get("realmId", ""))
        out["company"] = (info.get("CompanyInfo") or {}).get("CompanyName", "")
    except ReconnectNeeded as e:
        # Tokens on file but QuickBooks will not honour them: show it as not
        # connected, with the reason, so the Connect button is right there.
        # The env is where a new connection would go (the server's), not the
        # one the dead tokens came from.
        return {"connected": False, "reconnect": True, "env": _env("QB_ENV", "sandbox"), "error": str(e)}
    except Exception as e:                  # noqa: BLE001
        # Connected on paper but not actually working is worth saying plainly.
        out["warning"] = str(e)
    return out


def disconnect():
    tokens = _load_tokens()
    if tokens and tokens.get("refreshToken"):
        try:
            cid, secret = _client()
            requests.post(
                _endpoint("revocation_endpoint"),
                auth=(cid, secret),
                json={"token": tokens["refreshToken"]},
                headers={"Accept": "application/json"},
                timeout=30,
            )
        except Exception as e:              # noqa: BLE001
            print("revoke failed (clearing locally anyway):", e)
    _tokens_ref().delete()
    return {"connected": False}


def customers():
    """Every active customer, so snow accounts can be matched to them."""
    out, start = [], 1
    while True:
        query = (
            "select Id, DisplayName, PrimaryEmailAddr from Customer "
            "where Active = true startposition %d maxresults 100" % start
        )
        data = _call("GET", "query", params={"query": query})
        rows = (data.get("QueryResponse") or {}).get("Customer") or []
        for c in rows:
            out.append(
                {
                    "id": c.get("Id"),
                    "name": c.get("DisplayName", ""),
                    "email": (c.get("PrimaryEmailAddr") or {}).get("Address", ""),
                }
            )
        if len(rows) < 100:
            break
        start += 100
    return {"customers": out}


def items():
    """Products and services, so invoice lines can point at the right one --
    and, with their prices, so the estimate price book can be started from
    them."""
    out, start = [], 1
    while True:
        query = ("select Id, Name, Type, UnitPrice, Description from Item "
                 "where Active = true startposition %d maxresults 200" % start)
        data = _call("GET", "query", params={"query": query})
        rows = (data.get("QueryResponse") or {}).get("Item") or []
        out += [{"id": i.get("Id"), "name": i.get("Name", ""), "type": i.get("Type", ""),
                 "price": i.get("UnitPrice"), "description": i.get("Description", "")}
                for i in rows]
        if len(rows) < 200:
            break
        start += 200
    return {"items": out}


# ---------------------------------------------------------------- estimates
#
# An estimate is built in Job Hub (estimate.js, priced by pricing.js) and
# QuickBooks is what the customer gets: it numbers the estimate, emails it, and
# records whether they accepted. Invoicing and payment then happen in
# QuickBooks from that estimate.
#
# What the customer reads (Jonah, 6 Oct 2026): one line per piece of labour --
# the heading, the job's address, the scope of work -- and ONE line of
# materials listing everything with its quantity and one price for all of it.
# No unit prices and no tax line: tax is recovered inside the materials, so
# every line is marked non-taxable.
#
# The app sends the estimate as it is on screen -- the form may not have
# reached the database yet -- and this side finds or makes the customer and
# the products, so nothing has to be set up in QuickBooks first. What comes
# back (estimate id, number, customer) is written onto the job here AND by the
# app, so a dropped connection on the way back cannot lose it and send a
# second estimate next time.
#
# Ids are only good in the company they came from. While Job Hub is on the
# test (sandbox) company every id it keeps is a test-company id, and the same
# number in the real company is somebody else's customer or estimate. So an id
# is used only when the record says it came from the company connected now,
# and an estimate is changed only if it says it was made for this very job.

QB_APP = {"sandbox": "https://app.sandbox.qbo.intuit.com", "production": "https://qbo.intuit.com"}
LABOR_ITEM = "Labor"            # a labour line with no product chosen
MATERIALS_ITEM = "Material Fee"  # the materials line
TAXED_MATERIALS_ITEM = "Planting & Lawn Materials"   # materials Wisconsin taxes (made taxable)
MEMO_MAX = 1000                 # Intuit's limit on the message to the customer
LINE_MAX = 4000                 # and on one line's description


def _quote(s):
    """A value inside a QuickBooks query: backslash and apostrophe escaped."""
    return str(s).replace("\\", "\\\\").replace("'", "\\'")


def _query(entity, where):
    data = _call("GET", "query", params={"query": "select * from %s where %s" % (entity, where)})
    return (data.get("QueryResponse") or {}).get(entity) or []


def _query_one(entity, where):
    rows = _query(entity, where)
    return rows[0] if rows else None


# ---------------------------------------------------------------- numbers
#
# The number on an estimate or invoice. QuickBooks hands out the next one
# itself -- unless "Custom transaction numbers" is switched on in its
# settings, when anything made through the connection comes out with NO
# number at all (Intuit: "If no value is supplied, the resulting DocNumber
# is null"). Jonah (7 Oct 2026): "its important that the estimate number is
# saved as the proper number. i am past 1600 in quickbooks." So the setting
# is read, and when it is on, the form gets the number after the highest
# already used for that kind -- what QuickBooks itself offers next.

_CUSTOM_NUMBERS = {}      # realm -> (when read, on?)


def _custom_numbers():
    realm = (_load_tokens() or {}).get("realmId") or ""
    hit = _CUSTOM_NUMBERS.get(realm)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    try:
        prefs = _call("GET", "preferences").get("Preferences") or {}
        on = bool((prefs.get("SalesFormsPrefs") or {}).get("CustomTxnNumbers"))
    except ReconnectNeeded:
        raise
    except Exception as err:          # noqa: BLE001
        # Not known: numbered here, which is right either way (a number
        # given is kept), and asked again next time.
        print("quickbooks: settings not read (%s); numbering it here" % err)
        return True
    _CUSTOM_NUMBERS[realm] = (time.time(), on)
    return on


def _next_number(entity):
    """One past the highest plain number among that kind's recent forms, or
    None when there is none to go on (QuickBooks then decides)."""
    data = _call("GET", "query", params={
        "query": "select DocNumber from %s orderby MetaData.CreateTime desc maxresults 200" % entity})
    rows = (data.get("QueryResponse") or {}).get(entity) or []
    nums = [int(r["DocNumber"]) for r in rows if str(r.get("DocNumber") or "").isdigit()]
    return str(max(nums) + 1) if nums else None


def _reserve_number(entity, seen):
    """The number to give, taken in one Firestore step: one past the higher of
    what QuickBooks shows (`seen`, or None when it could not be asked) and the
    last number handed out here. Two saves at the same moment (two devices,
    or a retry overlapping the first) never get the same number. Kept per
    QuickBooks company in integrations/quickbooksNumbers (server only)."""
    realm = (_load_tokens() or {}).get("realmId") or "none"
    ref = _db().collection("integrations").document("quickbooksNumbers")
    field = "%s_%s" % (realm, entity)

    @firestore.transactional
    def take(tx):
        snap = ref.get(transaction=tx)
        last = ((snap.to_dict() or {}) if snap.exists else {}).get(field)
        last = int(last) if isinstance(last, int) or str(last or "").isdigit() else None
        candidates = [n for n in (int(seen) - 1 if seen else None, last) if n is not None]
        if not candidates:
            return None
        n = max(candidates) + 1
        tx.set(ref, {field: n}, merge=True)
        return str(n)

    return take(_db().transaction())


def _numbered(entity, form):
    """The form, with its number when QuickBooks would leave it without one."""
    if not form.get("DocNumber") and _custom_numbers():
        failed = False
        try:
            seen = _next_number(entity)
        except ReconnectNeeded:
            raise
        except Exception as err:          # noqa: BLE001
            # QuickBooks would not say its latest number: carry on from the
            # last one handed out here, if there is one.
            print("quickbooks: latest %s number not read (%s)" % (entity, err))
            seen, failed = None, True
        n = _reserve_number(entity, seen)
        if n:
            form["DocNumber"] = n
        elif failed:
            # Nothing to go on: better no form than one with no number.
            raise RuntimeError("QuickBooks didn't say what %s number comes next — try again" % entity.lower())
        # else: no numbered forms yet anywhere -- QuickBooks decides, as before.
    return form


def _qb_name(s, limit=100):
    # QuickBooks names may not contain a colon (it means "sub-item of") or tab.
    return " ".join(str(s or "").replace(":", "-").replace("\t", " ").split())[:limit]


def _same_company(body):
    """True when the ids in the request came from the company connected now."""
    return (str(body.get("env") or "") or _env("QB_ENV", "sandbox")) == _env("QB_ENV", "sandbox")


def _job_note(job_id):
    return "Job Hub job %s" % job_id


def _customer_for(c, known_id=""):
    """The QuickBooks customer for this job: the one used last time, one with
    exactly this name, or a new one made from the job's details."""
    if known_id:
        found = _query_one("Customer", "Id = '%s'" % _quote(known_id))
        if found and found.get("Active", True):
            return found["Id"]
    name = _qb_name(c.get("name"), 500)
    if not name:
        raise RuntimeError("The job has no customer name")
    found = _query_one("Customer", "DisplayName = '%s'" % _quote(name))
    if found:
        return found["Id"]
    parts = name.split()
    new = {"DisplayName": name}
    if len(parts) >= 2:
        new["GivenName"], new["FamilyName"] = _qb_name(parts[0], 25), _qb_name(" ".join(parts[1:]), 25)
    if c.get("email"):
        new["PrimaryEmailAddr"] = {"Address": str(c["email"]).strip()[:100]}
    if c.get("phone"):
        new["PrimaryPhone"] = {"FreeFormNumber": str(c["phone"]).strip()[:30]}
    addr = _address(c)
    if addr:
        new["BillAddr"] = addr
    made = _call("POST", "customer", body=new, request_id=hashlib.sha1(("cust|" + name).encode()).hexdigest())
    return (made.get("Customer") or {})["Id"]


def _address(c):
    addr = {k: str(c.get(f) or "").strip()[:500] for k, f in
            (("Line1", "address"), ("City", "city"), ("CountrySubDivisionCode", "state"), ("PostalCode", "zip"))}
    return {k: v for k, v in addr.items() if v} or None


_income = {"id": None}


def _income_account():
    """Where new service products book their income: the account called
    Sales (where Jonah's own products book theirs), else one named for
    services, else the first income account -- which in his company is
    "Billable Expense Income" (13 Oct 2026: the first product made here
    landed there)."""
    if _income["id"]:
        return _income["id"]
    data = _call("GET", "query", params={"query":
                 "select Id, Name from Account where AccountType = 'Income' and Active = true"})
    rows = (data.get("QueryResponse") or {}).get("Account") or []
    if not rows:
        raise RuntimeError("QuickBooks has no income account to put new products in")
    name = lambda a: a.get("Name", "").strip().lower()
    pick = next((a for a in rows if name(a) == "sales"), None) or \
        next((a for a in rows if "service" in name(a)), None) or \
        next((a for a in rows if "billable" not in name(a)), rows[0])
    _income["id"] = pick["Id"]
    return pick["Id"]


_items = {}


def _item_named(name, taxable=False):
    """The QuickBooks product called this, made as a service if it is missing
    (marked taxable when it is for taxed lines). A category of the same name
    is not a product (Jonah's company has a "Labor" category with a "Labor"
    service inside it), so it is passed over."""
    name = _qb_name(name)
    if name in _items:
        return _items[name]
    hit = next((i for i in _query("Item", "Name = '%s'" % _quote(name))
                if i.get("Type") != "Category" and i.get("Active", True)), None)
    if not hit:
        new = {"Name": name, "Type": "Service", "IncomeAccountRef": {"value": _income_account()}, "Taxable": bool(taxable)}
        hit = _call("POST", "item", body=new, request_id=hashlib.sha1(("item|" + name).encode()).hexdigest()).get("Item") or {}
    _items[name] = hit["Id"]
    return hit["Id"]


def _line(item_id, cents, description, taxable=False):
    """One line. Taxable lines (landscaping and lawn care, which Wisconsin
    taxes) carry TAX: QuickBooks' automated sales tax works out the rate from
    the estimate's ship-to address."""
    amount = round(int(cents) / 100, 2)
    text = description if len(description) <= LINE_MAX else description[:LINE_MAX - 1] + "…"
    return {"DetailType": "SalesItemLineDetail", "Amount": amount, "Description": text,
            "SalesItemLineDetail": {"ItemRef": {"value": item_id}, "Qty": 1, "UnitPrice": amount,
                                    "TaxCodeRef": {"value": "TAX" if taxable else "NON"}}}


def _estimate_lines(body):
    """Labour lines -- heading, the address on the first, the scope -- then
    the materials: one line, or two when some are taxed and some not
    (materialParts; a client from before sends only `materials`)."""
    out, site = [], str(body.get("site") or "").strip()
    # A discount line (below zero) is in Job Hub's total: it goes too
    # (estimate.js customerLines; only a $0 line with no words is left out).
    work = [w for w in body.get("work") or [] if int(w.get("cents") or 0) != 0 or str(w.get("scope") or "").strip()]
    for i, w in enumerate(work):
        head = [str(w.get("title") or "").strip().upper()]
        if i == 0 and site:
            head.append(site)
        text = "\n".join(h for h in head if h)
        scope = str(w.get("scope") or "").strip()
        if scope:
            text += ("\n\n" if text else "") + scope
        out.append(_line(_item_named(str(w.get("qbItem") or "").strip() or LABOR_ITEM), int(w.get("cents") or 0), text,
                         taxable=w.get("taxable") is True))
    parts = body.get("materialParts")
    if not isinstance(parts, list):
        m = body.get("materials") or {}
        one = "Materials: " + str(work[0].get("title") or "").strip() if len(work) == 1 and work[0].get("title") else "Materials"
        parts = [{"head": one, "list": m.get("list"), "cents": m.get("cents"), "taxable": False}]
    for m in parts:
        if int((m or {}).get("cents") or 0) <= 0:
            continue
        listed = [str(x).strip() for x in m.get("list") or [] if str(x).strip()]
        head = str(m.get("head") or "Materials").strip()
        # Taxed materials go on a product of their own, made taxable: the
        # usual materials product is set up in QuickBooks as tax-exempt, and
        # its automated sales tax could leave a taxed line at $0 tax.
        taxed = m.get("taxable") is True
        item = _item_named(TAXED_MATERIALS_ITEM, taxable=True) if taxed else _item_named(MATERIALS_ITEM)
        out.append(_line(item, int(m["cents"]), head + ("\n\n" + "\n".join(listed) if listed else ""), taxable=taxed))
    if not out:
        raise RuntimeError("The estimate has nothing on it yet")
    return out


END_LINES_MAX = 10               # products on the end of one estimate


def _product(name):
    """A product's id and its description in QuickBooks, read now, so a change
    made there is on the next estimate. Customers e-sign the estimate itself,
    so a product that is missing or has no text stops the estimate rather than
    go out without it."""
    hit = next((i for i in _query("Item", "Name = '%s'" % _quote(name))
                if i.get("Type") != "Category" and i.get("Active", True)), None)
    if not hit:
        raise RuntimeError('QuickBooks has no product called "%s". Add it there with its text, '
                           "or take it off the list in Pricing rules." % name)
    text = str(hit.get("Description") or "").strip()
    if not text:
        raise RuntimeError('The QuickBooks product "%s" has no description -- its text is what goes '
                           "on the estimate." % name)
    return hit["Id"], text


def _end_lines(body):
    """The $0 lines every estimate ends with, in order: the warranty, then the
    terms and conditions -- one QuickBooks product each, written in
    QuickBooks (a product's description holds 4000 characters, as a line
    does)."""
    out = []
    names = [n for n in (_qb_name(x) for x in body.get("endItems") or []) if n]
    for name in names[:END_LINES_MAX]:
        item, text = _product(name)
        out.append(_line(item, 0, text))
    return out


def _card_fee_line(body):
    """What paying by card would add (pricing.js cardFee): a $0 line, so it is
    not in the estimate's total or the job's price, with the job's figure in
    its words. His product already says the percent. It goes onto the invoice
    with every other line, where he types the amount in if they pay by card."""
    note = str(body.get("cardFeeNote") or "").strip()
    if not note:
        return []
    item, text = _product(CARD_FEE_ITEM)
    return [_line(item, 0, text + "\n\n" + note)]


# A snow bid (estimate.js, Jonah 16 Oct 2026: "i bid snow at the moment per
# push") goes to QuickBooks the way he writes one himself: the visit -- what
# is cleared, where, and the price per push by depth -- on his snow removal
# product, salt per application on his salt product, each extra per visit,
# and the hourly rate for long storms on Labor. The app writes the words
# (the same text its "What the customer sees" shows); this side only finds
# the products. They are his, under Seasonal Services : Snow Removal, so they
# are looked up by their full names and never made here -- a missing one
# stops the bid before a customer is made for nothing. No warranty or terms
# lines, no lien-waiver notice and no payments message: snow is not
# construction, and it is billed storm by storm.
SNOW_LINE_KINDS = ("plow", "salt", "extra", "labor")
SNOW_LINES_MAX = 20
_snow_items = {}


def _snow_item(full):
    """The QuickBooks product with this full name ("Seasonal Services:Snow
    Removal:Salt Application"), or with this name when that is all that is
    given and only one product has it."""
    full = ":".join(" ".join(p.split()) for p in str(full or "").split(":")).strip(":")
    if not full:
        raise RuntimeError("A snow bid line has no QuickBooks product — set them in Pricing rules → Snow bids.")
    if full in _snow_items:
        return _snow_items[full]
    leaf = full.split(":")[-1]
    rows = [i for i in _query("Item", "Name = '%s'" % _quote(leaf))
            if i.get("Type") != "Category" and i.get("Active", True)]
    low = lambda s: " ".join(str(s or "").lower().split())
    hit = next((i for i in rows if low(i.get("FullyQualifiedName")) == low(full)), None)
    if not hit and len(rows) == 1:
        # Moved to another category since, or named without its category.
        hit = rows[0]
        if ":" in full:
            print("quickbooks snow bid: %r found as %r" % (full, hit.get("FullyQualifiedName")))
    if not hit:
        raise RuntimeError('QuickBooks has no product called "%s". Add it there (under Seasonal Services → Snow '
                           'Removal), or change the name in Pricing rules → Snow bids.' % full)
    _snow_items[full] = hit["Id"]
    return hit["Id"]


def _snow_bid_lines(snow):
    """A snow bid's lines, as the app worded them: [{kind, qbItem, text,
    cents}]. The visit's line first; none of them taxed."""
    out, plow = [], False
    for ln in (snow.get("lines") or [])[:SNOW_LINES_MAX]:
        kind = ln.get("kind") if isinstance(ln, dict) else None
        text = str((ln or {}).get("text") or "").strip()
        cents = max(0, int(_amount((ln or {}).get("cents"))))
        if kind not in SNOW_LINE_KINDS or not text or cents <= 0:
            continue
        name = str(ln.get("qbItem") or "").strip()
        # The hourly rate goes on Labor, as on the estimates he made by
        # hand (made if missing, as for any labour line); every other
        # product is his own, found by name.
        item = _item_named(name or LABOR_ITEM) if kind == "labor" and ":" not in name else _snow_item(name)
        out.append(_line(item, cents, text))
        plow = plow or kind == "plow"
    if not plow:
        raise RuntimeError("The snow bid has no price per push yet")
    return out


LIEN_NOTICE_PDF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "lien_waiver_notice.pdf")
LIEN_NOTICE_NAME = "Notice of Right to Receive Lien Waivers.pdf"


def _upload(entity, entity_id, filename, data, include_on_send=True):
    """A file attached to a transaction (an Attachable), sent along when
    QuickBooks emails it. Multipart, so not through _call; a 401 is answered
    the same way (refresh once, then ask for a reconnect)."""
    meta = {"AttachableRef": [{"EntityRef": {"type": entity, "value": str(entity_id)}, "IncludeOnSend": bool(include_on_send)}],
            "FileName": filename, "ContentType": "application/pdf"}
    for second_try in (False, True):
        token, tokens = _access_token(force_refresh=second_try)
        url = "%s/v3/company/%s/upload" % (_api_base(), tokens.get("realmId"))
        files = {
            "file_metadata_01": (None, json.dumps(meta), "application/json"),
            "file_content_01": (filename, data, "application/pdf"),
        }
        resp = _send("POST", url, params={"minorversion": MINOR_VERSION}, files=files,
                     headers={"Authorization": "Bearer %s" % token, "Accept": "application/json"}, timeout=60)
        if resp.status_code == 401 and not second_try:
            continue
        if resp.status_code in (401, 403):
            raise ReconnectNeeded("QuickBooks rejected the connection (Intuit ref %s)" % _tid(resp))
        if resp.status_code >= 400:
            raise RuntimeError("QuickBooks would not take the attachment: %s (Intuit ref %s)" % (_fault_message(resp), _tid(resp)))
        got = (resp.json().get("AttachableResponse") or [{}])[0]
        if got.get("Fault"):
            raise RuntimeError("QuickBooks would not take the attachment: %s" % json.dumps(got["Fault"])[:300])
        return (got.get("Attachable") or {}).get("Id")


def _attach_lien_notice(job_id, est_id):
    """Wisconsin's "Notice of Consumer's Right to Receive Lien Waivers" (ATCP
    110.025) must reach a home customer as a separate page before they sign:
    attached to the estimate once, and emailed with it. The job notes which
    estimate has it, so an update doesn't attach it again."""
    snap = _db().collection("jobs").document(job_id).get()
    q = ((snap.to_dict() or {}) if snap.exists else {}).get("qbEstimate") or {}
    if str(q.get("lienNoticeFor") or "") == str(est_id) and q.get("env") == _env("QB_ENV", "sandbox"):
        return q.get("lienNoticeId")
    with open(LIEN_NOTICE_PDF, "rb") as f:
        return _upload("Estimate", est_id, LIEN_NOTICE_NAME, f.read())


def _attach_plan(job_id, est_id, path):
    """The bid's site plan as a PDF on the estimate, emailed with it. The app
    puts the file in Storage (estimate.js planForQb). Attached once per version
    of the plan, by its file; the next version takes the last one's place, so
    a customer never gets two. {planFor, planPath, planId}, or None with no plan."""
    path = str(path or "")
    if not path:
        return None
    if not re.fullmatch(r"jobDocs/%s/[^/]+/sp[a-z0-9]+\.pdf" % re.escape(str(job_id)), path):
        raise RuntimeError("That site plan isn't this job's")
    snap = _db().collection("jobs").document(job_id).get()
    q = ((snap.to_dict() or {}) if snap.exists else {}).get("qbEstimate") or {}
    if str(q.get("planFor") or "") == str(est_id) and q.get("planPath") == path:
        return {"planFor": q.get("planFor"), "planPath": path, "planId": q.get("planId")}
    from firebase_admin import storage
    data = storage.bucket("yd-job-hub.firebasestorage.app").blob(path).download_as_bytes()
    made = _upload("Estimate", est_id, "Site plan.pdf", data)
    was = q.get("planId") if str(q.get("planFor") or "") == str(est_id) else None
    if was:
        try:
            old = _call("GET", "attachable/%s" % was).get("Attachable") or {}
            _call("POST", "attachable", params={"operation": "delete"}, body={"Id": str(was), "SyncToken": old.get("SyncToken", "0")})
        except Exception as err:            # noqa: BLE001 -- the new one is on; an old one left is only a second page
            print("quickbooks: old site plan not taken off estimate %s: %s" % (est_id, err))
    return {"planFor": str(est_id), "planPath": path, "planId": made}


def _ours(e, job_id):
    """Whether a QuickBooks estimate is the one made for this job."""
    return str((e or {}).get("PrivateNote") or "").strip() == _job_note(job_id)


def _accepted(e):
    """The customer said yes: Accepted -- or made into an invoice after that,
    when QuickBooks says Closed (Converted in some companies) and keeps the
    AcceptedDate. An estimate accepted and invoiced between two hourly looks
    is never seen as Accepted at all. digest.qb_accepted and the app's
    sync.js read a job's record the same way."""
    status = (e or {}).get("TxnStatus") or ""
    return status == "Accepted" or (status in ("Closed", "Converted") and bool((e or {}).get("AcceptedDate")))


def _belongs(e, job_id, job=None):
    """This job's estimate: made for it here (_ours), or made in QuickBooks
    itself and brought in as this job (import_accepted marks the job's record
    `linked`). The estimate is never written to for that -- the job names it."""
    if not e:
        return False
    if _ours(e, job_id):
        return True
    if job is None:
        snap = _db().collection("jobs").document(job_id).get()
        job = (snap.to_dict() or {}) if snap.exists else {}
    q = (job or {}).get("qbEstimate") or {}
    return bool(q.get("linked") and str(q.get("id")) == str(e.get("Id")) and q.get("env") == _env("QB_ENV", "sandbox"))


def save_estimate(body):
    """Create or update the job's estimate in QuickBooks; email it when asked.

    body: jobId, customer {name, email, phone, address, city, state, zip},
    site (the address line), work [{title, scope, cents, qbItem}],
    materials {list, cents}, memo, endItems (QuickBooks product names: the
    warranty and the terms, last), estimateId / customerId / env (from last
    time), email (true to send).
    """
    job_id = str(body.get("jobId") or "").strip()
    if not job_id or "/" in job_id:
        raise RuntimeError("Save the job first")
    c = body.get("customer") or {}
    same = _same_company(body)

    # The estimate already made for this job, looked for before anything is
    # made in QuickBooks (a customer, a product) for a save that is refused.
    existing = None
    est_id = str(body.get("estimateId") or "") if same else ""
    if not est_id:
        # The device that sent this may not have heard the last answer (an
        # email that failed after the estimate was made, another device's
        # copy): the job's own record says -- or a second estimate is made.
        snap = _db().collection("jobs").document(job_id).get()
        q = ((snap.to_dict() or {}) if snap.exists else {}).get("qbEstimate") or {}
        if q.get("id") and q.get("env") == _env("QB_ENV", "sandbox"):
            est_id = str(q["id"])
    if est_id:
        existing = _query_one("Estimate", "Id = '%s'" % _quote(est_id))
        if existing and not _ours(existing, job_id):
            if _belongs(existing, job_id):
                # Made in QuickBooks itself and brought in as this job
                # (import_accepted). What the customer agreed to is there;
                # Job Hub rewriting its lines -- or emailing it again --
                # would change an accepted estimate behind his back.
                raise RuntimeError("This estimate was made in QuickBooks — change it there.")
            print("quickbooks: estimate %s is not job %s's; making a new one" % (est_id, job_id))
            existing = None
    if existing and existing.get("TxnStatus") in ("Closed", "Converted"):
        raise RuntimeError("That estimate is already %s in QuickBooks; it can't be changed"
                           % existing["TxnStatus"].lower())
    # What the customer said yes to stands (QuickBooks wins once it is
    # theirs): a full update would rewrite its lines and clear its
    # acceptance.
    if existing and existing.get("TxnStatus") == "Accepted":
        raise RuntimeError("The customer has accepted this estimate in QuickBooks — what they agreed to stays as it is. "
                           "Change it there, or add the extra work as a change order.")

    # A snow bid (estimate.js): his snow products, his words, nothing else
    # on it (_snow_bid_lines).
    snow = body.get("snowBid") if isinstance(body.get("snowBid"), dict) else None

    # A missing warranty or terms product -- or snow product -- is found
    # before a customer is made for nothing.
    ends = [] if snow else _card_fee_line(body) + _end_lines(body)
    snow_lines = _snow_bid_lines(snow) if snow else None
    customer_id = _customer_for(c, str(body.get("customerId") or "") if same else "")
    lines = snow_lines if snow else _estimate_lines(body)

    memo = "" if snow else str(body.get("memo") or "").strip()
    if len(memo) > MEMO_MAX:
        # Too long for the message box: it goes in as a line instead, where
        # the full text fits -- before the warranty and terms, which end it.
        lines.append({"DetailType": "DescriptionOnly", "Description": memo[:LINE_MAX], "DescriptionLineDetail": {}})
        memo = ""
    lines += ends
    est = {"CustomerRef": {"value": customer_id}, "Line": lines, "PrivateNote": _job_note(job_id)}
    if memo:
        est["CustomerMemo"] = {"value": memo}
    email = str(c.get("email") or "").strip()
    if email:
        est["BillEmail"] = {"Address": email[:100]}
    site = _address(c)
    if site:
        est["ShipAddr"] = site

    if existing:
        # A full update replaces the whole estimate: its number goes back in
        # with it, or it could come back without one.
        est.update({"Id": existing["Id"], "SyncToken": existing["SyncToken"], "sparse": False,
                    "TxnDate": existing.get("TxnDate")})
        if existing.get("DocNumber"):
            est["DocNumber"] = existing["DocNumber"]
        e = _call("POST", "estimate", body=est).get("Estimate") or {}
    else:
        # The request id is worked out before the number is given, so a
        # retry is still recognised if another estimate was made meanwhile.
        key = hashlib.sha1(("est|" + job_id + json.dumps(est, sort_keys=True)).encode()).hexdigest()
        e = _make("Estimate", _numbered("Estimate", est), key)
    # On the job at once, before the notice and the email: either failing
    # left an estimate in QuickBooks the job did not know of -- the next try
    # made a second one (and attached the notice twice).
    _keep_record(job_id, e, customer_id)

    # A home's estimate carries the lien-waiver notice, attached before it
    # can be emailed; if QuickBooks won't take it, the estimate is saved but
    # not sent.
    notice = None
    if body.get("lienNotice") and not snow:
        try:
            notice = _attach_lien_notice(job_id, e["Id"])
            if notice:
                # The whole record with it, so the notice is known to be on
                # this estimate (in this company) whatever fails next.
                _db().collection("jobs").document(job_id).set(
                    {"qbEstimate": dict(_estimate_record(e, customer_id), lienNoticeFor=e["Id"], lienNoticeId=notice),
                     "lastModified": _stamp()}, merge=True)
        except ReconnectNeeded:
            raise
        except Exception as err:            # noqa: BLE001 -- said plainly below
            print("quickbooks: lien notice not attached to estimate %s: %s" % (e.get("Id"), err))
            if body.get("email"):
                raise RuntimeError("Saved in QuickBooks, but not emailed: the lien-waiver notice couldn't be "
                                   "attached (%s). Try again." % err)

    # The site plan goes on before it can be emailed too.
    plan, plan_failed = None, False
    if body.get("planPdf") and not snow:
        try:
            plan = _attach_plan(job_id, e["Id"], body.get("planPdf"))
            if plan:
                # On the job now, as the notice is: an email failing next
                # must not leave it to be attached a second time.
                _db().collection("jobs").document(job_id).set({"qbEstimate": dict(_estimate_record(e, customer_id), **plan),
                                                               "lastModified": _stamp()}, merge=True)
        except ReconnectNeeded:
            raise
        except Exception as err:            # noqa: BLE001 -- said plainly
            print("quickbooks: site plan not attached to estimate %s: %s" % (e.get("Id"), err))
            plan_failed = True
            if body.get("email"):
                raise RuntimeError("Saved in QuickBooks, but not emailed: the site plan couldn't be attached (%s). "
                                   "Try again." % err)

    sent_to = ""
    if body.get("email"):
        if not email:
            raise RuntimeError("Saved in QuickBooks, but the job has no email to send it to")
        sent = _call("POST", "estimate/%s/send" % e["Id"], params={"sendTo": email}, empty_body=True,
                     retry=False)       # an email: never sent twice (_send)
        e = sent.get("Estimate") or e
        sent_to = email

    # The job tied to that customer, and a lead it was tied to made the
    # customer (customers.py) -- never in the way of the estimate itself.
    try:
        import customers
        customers.estimate_made(job_id, customer_id)
    except ReconnectNeeded:
        raise
    except Exception as err:                # noqa: BLE001
        print("quickbooks: job %s not tied to customer %s: %s" % (job_id, customer_id, err))

    out = _estimate_record(e, customer_id)
    if plan:
        out.update(plan)
    if plan_failed:
        out["planError"] = True
    # Said either way, every time: a bid sent as a snow bid and later as an
    # ordinary one (or back) must not keep the old answer -- it decides
    # whether a yes books a job or goes on the Snow route (snow_bids).
    out["snowBid"] = bool(snow)
    if sent_to:
        out.update(sentAt=_now().isoformat(), sentTo=sent_to)
    if notice:
        out.update(lienNoticeFor=e["Id"], lienNoticeId=notice)
    _db().collection("jobs").document(job_id).set({"qbEstimate": out, "lastModified": _stamp()}, merge=True)
    return out


def _keep_record(job_id, e, customer_id):
    """What QuickBooks now has, onto the job, when the save went through but
    a later step did not -- so the next try updates this estimate."""
    _db().collection("jobs").document(job_id).set(
        {"qbEstimate": _estimate_record(e, customer_id), "lastModified": _stamp()}, merge=True)


def _estimate_record(e, customer_id=None):
    """What the job keeps of its QuickBooks estimate. acceptedDate tells an
    estimate accepted and then invoiced (Closed) from one closed unaccepted
    (_accepted); txnDate is the estimate's own date, which the hourly sweep
    stops asking about after SWEEP_MAX_AGE_DAYS. emailedAt is when QuickBooks
    last emailed it -- from Job Hub or from QuickBooks itself -- and is left
    out (not cleared) while it has never been, so the app's copy keeps it."""
    env = _env("QB_ENV", "sandbox")
    rec = {
        "id": e.get("Id"), "docNumber": e.get("DocNumber"),
        "customerId": customer_id or (e.get("CustomerRef") or {}).get("value"),
        "total": e.get("TotalAmt"), "status": e.get("TxnStatus") or "Pending",
        "acceptedBy": e.get("AcceptedBy"), "acceptedDate": e.get("AcceptedDate"),
        "txnDate": e.get("TxnDate"),
        "emailStatus": e.get("EmailStatus"), "env": env,
        "link": "%s/app/estimate?txnId=%s" % (QB_APP.get(env, QB_APP["sandbox"]), e.get("Id")),
        "syncedAt": _now().isoformat(),
    }
    emailed = _emailed_at(e)
    if emailed:
        rec["emailedAt"] = emailed
    return rec


def _emailed_at(e):
    """When QuickBooks last emailed the estimate (DeliveryInfo -- it keeps
    only the latest), as the app writes times (2026-10-22T18:22:14.000Z), or
    None. Its own text carries the company's offset; the app compares some
    stamps as text, so they must all be in one shape."""
    if (e or {}).get("EmailStatus") != "EmailSent":
        return None
    t = _parse_time(((e.get("DeliveryInfo") or {}).get("DeliveryTime")) or "")
    if not t:
        return None
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _deleted_record(q):
    """What a job keeps of its estimate once it is deleted in QuickBooks: what
    it was, under `deleted`, and whose it was (a new one goes to the same
    customer). No `id` -- so everything asking "is there a QuickBooks
    estimate?" says no: the Job tab offers to put it in again, the bid shows
    as drafted, and nothing chases or checks an estimate that isn't there."""
    gone = {k: q.get(k) for k in ("id", "docNumber", "total", "sentAt", "sentTo") if q.get(k) is not None}
    gone["at"] = _now().isoformat()
    out = {"deleted": gone, "env": q.get("env")}
    for k in ("customerId", "snowBid"):
        if q.get(k):
            out[k] = q[k]
    return out


def _mark_deleted(job_id, q):
    """The job's estimate record replaced -- not merged into, which would keep
    the deleted estimate's id -- by _deleted_record."""
    rec = _deleted_record(q)
    _db().collection("jobs").document(job_id).update({"qbEstimate": rec, "lastModified": _stamp()})
    print("quickbooks: estimate %s of job %s is deleted in QuickBooks" % (q.get("id"), job_id))
    return rec


def estimate_status(body):
    """Where the estimate stands in QuickBooks now: Pending, Accepted,
    Closed (made into an invoice), Rejected."""
    est_id = str(body.get("estimateId") or "").strip()
    if not est_id:
        raise RuntimeError("Which estimate?")
    if not _same_company(body):
        return {"missing": True, "error": "That estimate is in the QuickBooks test company, not the one connected now"}
    e = _query_one("Estimate", "Id = '%s'" % _quote(est_id))
    job_id = str(body.get("jobId") or "").strip()
    job = None
    if job_id and "/" not in job_id:
        snap = _db().collection("jobs").document(job_id).get()
        job = (snap.to_dict() or {}) if snap.exists else {}
    if not e:
        # Deleted in QuickBooks. Asked from its job, the job is told: it has
        # no QuickBooks estimate now, and the Job tab offers to put it in again.
        q = (job or {}).get("qbEstimate") or {}
        if job and str(q.get("id")) == est_id and q.get("env") == _env("QB_ENV", "sandbox"):
            return {"missing": True, "deleted": _mark_deleted(job_id, q)}
        return {"missing": True}
    if job_id and not _belongs(e, job_id, job):
        return {"missing": True, "error": "That QuickBooks estimate belongs to another job"}
    # acceptedDate rides on the record: Closed with it means accepted, then
    # invoiced (_accepted).
    rec = _estimate_record(e)
    if job and (job.get("qbEstimate") or {}).get("snowBid"):
        rec.update(_snow_bid_now(job_id, job, e, by_hand=body.get("snowYes") is True))
    return rec


def _snow_bid_now(job_id, job, e, by_hand=False):
    """A snow bid looked at from its job (estimate.js): said yes to in
    QuickBooks -- or, by_hand, said yes some other way ("Put them on the
    Snow route") -- goes on the Snow route now, not at the next hourly
    sweep. What it says goes back with the record, and the fields written on
    the job (snowDone) go into the app's own copy, or its next save could
    put the bid back before the server's copy reached it."""
    out = {"snowBid": True}
    if not (_accepted(e) or by_hand) or job.get("removeWhy") or job.get("snowChecked"):
        return out
    if _env("QB_ENV", "sandbox") != "production":
        if by_hand:
            out["snowError"] = "Not from the QuickBooks test company — only bids in your real QuickBooks go on the Snow route."
        return out
    got, patch = snow_bid_won(job_id, e, _stamp(), by_hand=by_hand)
    if got:
        out.update(snowDone=patch, snowAccount={"id": got[0], "made": got[1], "places": len(got[2])})
    else:
        out["snowError"] = ("Its lines in QuickBooks aren't all snow work any more, so it wasn't put on the Snow route — "
                            "add it there by hand, or book it as a job.")
    return out


def _stamp():
    """Now as JavaScript's toISOString() writes it. The app compares a job's
    lastModified as text and skips a copy whose stamp it already has -- so a
    change made here must carry a new stamp, in the same shape, or no device
    ever takes it (and the next save from one puts the old values back)."""
    t = datetime.datetime.now(datetime.timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (t.microsecond // 1000)


# A finished job's place on the Jobs board is its one stage (stages.py
# stage_of; app.js jobStage): with a QuickBooks invoice, QuickBooks decides --
# owed: Invoiced, nothing owed: Paid. Only a job marked Finished -- the
# deposit invoice is usually made the day the estimate is accepted, long
# before the work is done, and a job still being worked keeps its own column
# (Punch list, say). The column is written so devices still on older code
# show the same; newer ones work it out themselves.
END_STAGES = {"toInvoice": 0, "invoiced": 1, "paid": 2}

_job_status = stages.status_of


def _stage_patch(j, inv_rec, stamp):
    """{workStage, workStageAt} to put a finished job where its invoice
    (inv_rec: _invoice_record) says it is, or {} to leave it. QuickBooks is
    the answer, so this can move a job back too (a payment taken off)."""
    if _job_status(j) != "complete" or not (inv_rec or {}).get("id"):
        return {}
    after = dict(j or {}, qbInvoiceRef=inv_rec)
    # The invoice is from the other QuickBooks company: not this job's.
    if not stages.qb_invoice_of(after):
        return {}
    want = stages.board_column(after)
    if not want or (j or {}).get("workStage") == want:
        return {}
    return {"workStage": want, "workStageAt": stamp}


# The Jobs board's columns, as the app names them (boards.js).
STAGE_WORDS = {"scheduled": "Scheduled", "inProgress": "In progress", "punchList": "Punch list",
               "toInvoice": "Ready to invoice", "invoiced": "Invoiced", "paid": "Paid"}


def _log_stage(job_id, job, stage):
    """A job QuickBooks moved on (its invoice made, or paid off) goes into the
    change history (changelog.js) the way a move made by hand does, by
    'QuickBooks'. Never stops the move itself: a fault here is only printed."""
    if not stage or not stage.get("workStage"):
        return
    try:
        now = datetime.datetime.now(datetime.timezone.utc)
        try:
            from zoneinfo import ZoneInfo
            local = now.astimezone(ZoneInfo("America/Chicago"))
        except Exception:                               # noqa: BLE001 -- no time zone data: UTC is near enough
            local = now
        ms = int(now.timestamp() * 1000)
        job = job or {}
        had = job.get("workStage")
        num = _number(job.get("estimateNumber"))
        name = str(job.get("customerName") or "A job") + (" #" + num if num else "")
        rec = {
            "at": _stamp(), "atMs": ms,
            # The month as the app counts it -- Madison's, not UTC's.
            "month": local.strftime("%Y-%m"),
            "uid": "", "by": "QuickBooks", "area": "stage", "kind": "work", "access": "jobs",
            "what": name[:300], "field": "Job stage",
            "before": STAGE_WORDS.get(had, had or "—"), "after": STAGE_WORDS.get(stage["workStage"], stage["workStage"]),
            "ref": {"path": "jobs", "id": job_id}, "refId": job_id, "via": "QuickBooks",
        }
        _db().collection("changeLog").document("cl%x%s" % (ms, secrets.token_hex(3))).set(rec)
    except Exception as err:                            # noqa: BLE001
        print("quickbooks: stage move not put in the change history:", err)


def _invoice_record(inv):
    """What a job keeps of its QuickBooks invoice (qbInvoiceRef). subtotal:
    what it comes to before tax -- the job's price is before tax; changes:
    the change orders on it (_invoice_changes)."""
    env = _env("QB_ENV", "sandbox")
    tax = _amount((inv.get("TxnTaxDetail") or {}).get("TotalTax"))
    # QuickBooks' automatic late fees, and the card fee when he adds it, are
    # charges on the bill, not the work's price: left out of what it comes to.
    tax += sum(_amount(ln.get("Amount")) for ln in _flat_lines(inv.get("Line"))
               if ln.get("DetailType") == "SalesItemLineDetail"
               and BILL_FEE.search(str((((ln.get("SalesItemLineDetail") or {}).get("ItemRef")) or {}).get("name") or "")))
    return {
        "id": inv.get("Id"), "docNumber": inv.get("DocNumber"),
        "total": inv.get("TotalAmt"), "balance": inv.get("Balance"), "dueDate": inv.get("DueDate"),
        "subtotal": round(_amount(inv.get("TotalAmt")) - tax, 2), "changes": _invoice_changes(inv),
        "emailStatus": inv.get("EmailStatus"), "env": env,
        "link": "%s/app/invoice?txnId=%s" % (QB_APP.get(env, QB_APP["sandbox"]), inv.get("Id")),
        "syncedAt": _now().isoformat(),
    }


# ------------------------------------------- change orders on the invoice
#
# Jonah (22 Oct 2026): "his price in quickbooks is the accurate price" -- a
# job showed its estimate's price while its invoice had two change-order
# lines added in QuickBooks (more topsoil, more installation) and came to
# more. Lines added to an invoice after it was made from the
# estimate -- typed in there, or a signed change order sent from Job Hub
# (add_change_order) -- never reached the job. Now each one is kept on the
# job's invoice record (changes) and counted with the job's add-ons
# (app.js), which go on top of its price: in the price box, the Additional
# costs table (read-only, "from QuickBooks invoice #N") and the crew's page
# with its words. The job's price moves with them once (qbChangesIn: the
# cents already in it), and back again if a line is taken off the invoice.

def _invoice_changes(inv):
    """The lines on an invoice that are not its estimate's, as [{id, item,
    name, words, cents, kind}]: kind 'material' for a materials product,
    else 'work'. Only an invoice made from an estimate can tell -- its own
    lines name the estimate they came from (LinkedTxn); one made by hand
    has nothing to tell them apart by (the job was filled from it, and any
    gap shows as the invoice's price beside the job's, app.js). A discount
    is never one: QuickBooks names no estimate on a discount line even when
    it came from one. Late fees are QuickBooks' charges, not work."""
    if not any(t.get("TxnType") == "Estimate" for t in inv.get("LinkedTxn") or []):
        return []
    from_est = lambda ln: any(t.get("TxnType") == "Estimate" for t in ln.get("LinkedTxn") or [])
    sold = [ln for ln in _flat_lines(inv.get("Line")) if ln.get("DetailType") == "SalesItemLineDetail"]
    # Linked as a whole with no line naming the estimate: nothing tells the
    # estimate's lines from new ones -- every line would look added and the
    # price would double. None is taken (the gap shows instead, app.js).
    if not any(from_est(ln) for ln in sold):
        return []
    out = []
    for ln in sold:
        if from_est(ln):
            continue
        item = str((((ln.get("SalesItemLineDetail") or {}).get("ItemRef")) or {}).get("name") or "").strip()
        short = item.split(":")[-1].strip()
        cents = _cents(ln.get("Amount"))
        if BILL_FEE.search(item) or not cents:
            continue
        said = [s.strip() for s in str(ln.get("Description") or "").splitlines() if s.strip()]
        out.append({"id": str(ln.get("Id") or ""), "item": short[:100], "name": (said[0] if said else short or "Change order")[:200],
                    "words": "\n".join(said[1:])[:2000], "cents": cents,
                    "kind": "material" if MATERIAL_ITEM.search(short) else "work"})
    return out


def _price_of(v):
    """A job's price box as a number ("6237.66", 6237.66) -- None when it holds
    none ("", "TBD")."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v or "").replace("$", "").replace(",", "").strip()
    try:
        return float(s) if s else None
    except ValueError:
        return None


def _price_follows(j, rec):
    """What a job's patch carries besides its invoice record `rec`: the
    change orders on the invoice not yet in its price, added to it, and
    qbChangesIn (cents) saying they are in -- app.js counts exactly those
    with the add-ons. Taken off the invoice, taken off the price. A job
    whose change orders were already put in by hand (_changes_by_hand, the
    first time they are seen) is left as it is for good (qbChangesOff): its
    price never moves by them, and any gap shows as the invoice's figure
    under its price (app.js). {} when nothing moves."""
    if j.get("qbChangesOff"):
        return {}
    now = sum(int(c.get("cents") or 0) for c in rec.get("changes") or [] if isinstance(c, dict))
    had = j.get("qbChangesIn")
    if isinstance(had, bool) or not isinstance(had, (int, float)):
        had = None
    if had is not None and int(had) == now:
        return {}
    price = _price_of(j.get("jobPrice"))
    if had is None:
        if _changes_by_hand(j, rec, price):
            return {"qbChangesIn": 0, "qbChangesOff": True}
        had = 0
    out = {"qbChangesIn": now}
    if price is not None and now != int(had):
        out["jobPrice"] = "%.2f" % round(price + (now - int(had)) / 100, 2)
    return out


def _changes_by_hand(j, rec, price):
    """The first look at a job with change orders on its invoice: are they in
    its price already? -- add-ons typed on the job (his own record of the
    extra work, Oct 2026: one job's six add-ons were the invoice's two added
    lines in other words), its estimate filled from this very invoice (every
    line of it, the added ones too), or a price already the invoice's."""
    if not rec.get("changes"):
        return False
    if any(isinstance(a, dict) for a in j.get("additionalCosts") or []):
        return True
    iid = str(rec.get("id") or "")
    filled = (j.get("qbFilled") or {}).get("invoiceId"), (((j.get("estimate") or {}).get("fromQb")) or {}).get("invoiceId")
    if iid and iid in [str(x) for x in filled if x]:
        return True
    sub = rec.get("subtotal")
    return price is not None and isinstance(sub, (int, float)) and abs(price - sub) < 0.005


def _invoice_lines(e, link_lines=False):
    """The estimate's lines as they are, for its invoice; with link_lines,
    each one names the estimate line it came from. A bundle's lines come in
    its place, and a discount comes too: left out, the invoice billed more
    than the estimate the customer agreed to (one edited in QuickBooks)."""
    out = []
    top = {id(ln) for ln in e.get("Line") or []}
    for ln in _flat_lines(e.get("Line")):
        kind = ln.get("DetailType")
        if kind == "SalesItemLineDetail":
            d = ln.get("SalesItemLineDetail") or {}
            detail = {k: d[k] for k in ("ItemRef", "Qty", "UnitPrice", "TaxCodeRef", "ServiceDate") if d.get(k) is not None}
            line = {"DetailType": kind, "Amount": ln.get("Amount"), "Description": ln.get("Description") or "",
                    "SalesItemLineDetail": detail}
            # Only a line of the estimate itself is linked line by line: a
            # bundle's own lines have no line of their own to name.
            if link_lines and ln.get("Id") and id(ln) in top:
                line["LinkedTxn"] = [{"TxnId": e["Id"], "TxnType": "Estimate", "TxnLineId": ln["Id"]}]
            out.append(line)
        elif kind == "DiscountLineDetail":
            d = ln.get("DiscountLineDetail") or {}
            detail = {k: d[k] for k in ("PercentBased", "DiscountPercent", "DiscountAccountRef") if d.get(k) is not None}
            out.append({"DetailType": kind, "Amount": ln.get("Amount"), "Description": ln.get("Description") or "",
                        "DiscountLineDetail": detail})
        elif kind == "DescriptionOnly":
            out.append({"DetailType": kind, "Description": ln.get("Description") or "", "DescriptionLineDetail": {}})
    return out


def _chicago_day():
    """Today's date where the business is (YYYY-MM-DD)."""
    from zoneinfo import ZoneInfo
    return _now().astimezone(ZoneInfo("America/Chicago")).date().isoformat()


def _chicago_day_of(stamp):
    """The date of a stored time where the business is. Phones keep times in
    UTC, so a paper signed at 7 pm would read as the next day otherwise."""
    from zoneinfo import ZoneInfo
    text = str(stamp or "")
    try:
        when = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return text[:10]
    if when.tzinfo is None:
        return text[:10]
    return when.astimezone(ZoneInfo("America/Chicago")).date().isoformat()


def invoice_from_estimate(body):
    """The job's invoice, made from its estimate the way Jonah does it in
    QuickBooks: one invoice for the whole job with every line of the estimate,
    linked to it (which closes the estimate); the customer pays the deposit
    against it and the rest at the end. Emailed when asked. Asking again finds
    the invoice already made -- from here or in QuickBooks -- and never makes
    a second.

    body: jobId, estimateId, env, memo (the payment terms), email (true to
    send), invoiceId (from last time).
    """
    job_id = str(body.get("jobId") or "").strip()
    est_id = str(body.get("estimateId") or "").strip()
    if not job_id or "/" in job_id or not est_id:
        raise RuntimeError("Put the estimate in QuickBooks first")
    if not _same_company(body):
        raise RuntimeError("That estimate is in the QuickBooks test company, not the one connected now")
    e = _query_one("Estimate", "Id = '%s'" % _quote(est_id))
    if not e or not _belongs(e, job_id):
        raise RuntimeError("That estimate isn't in QuickBooks any more")

    inv = None
    differs = None
    known = str(body.get("invoiceId") or "").strip()
    if known:
        inv = _query_one("Invoice", "Id = '%s'" % _quote(known))
        # Only an invoice made for this job (or linked to this estimate): an
        # id from the test company names some other customer's invoice in the
        # real one.
        if inv and not (str(inv.get("PrivateNote") or "").startswith(_job_note(job_id)) or
                        any(t.get("TxnType") == "Estimate" and t.get("TxnId") == e["Id"] for t in inv.get("LinkedTxn") or [])):
            print("quickbooks: invoice %s is not job %s's; ignoring it" % (known, job_id))
            inv = None
    if not inv:
        # Made into an invoice in QuickBooks itself: the estimate names it.
        for t in e.get("LinkedTxn") or []:
            if t.get("TxnType") == "Invoice" and t.get("TxnId"):
                inv = _query_one("Invoice", "Id = '%s'" % _quote(t["TxnId"]))
                if inv:
                    break
    if not inv:
        if e.get("TxnStatus") == "Rejected":
            raise RuntimeError("The customer turned this estimate down in QuickBooks")
        if not any(ln["DetailType"] == "SalesItemLineDetail" for ln in _invoice_lines(e)):
            raise RuntimeError("The estimate has nothing on it to invoice")
        # Jonah (15 Oct 2026): "Invoices are due the day they are sent" -- with
        # 7 days' grace before QuickBooks' late fees start (his QuickBooks
        # late-fee setting). Made today, due today.
        today = _chicago_day()
        base = {"CustomerRef": e["CustomerRef"], "PrivateNote": _job_note(job_id), "TxnDate": today, "DueDate": today}
        if e.get("BillEmail"):
            base["BillEmail"] = e["BillEmail"]
        if e.get("ShipAddr"):
            # The address itself, not the estimate's own address record (Id).
            base["ShipAddr"] = {k: v for k, v in e["ShipAddr"].items() if k != "Id"}
        memo = str(body.get("memo") or "").strip()
        if memo:
            base["CustomerMemo"] = {"value": memo[:MEMO_MAX]}
        # Numbered once, so every way below carries the same number.
        _numbered("Invoice", base)
        # Linked to the estimate, which is what closes it in QuickBooks: on
        # the invoice as a whole first; if QuickBooks will not take that, line
        # by line; failing both, unlinked with the estimate named -- an
        # invoice made matters more than the link. One estimate, one invoice:
        # each way has its own request id, so pressing again is answered with
        # the invoice already made.
        ways = [
            ("whole", dict(base, Line=_invoice_lines(e), LinkedTxn=[{"TxnId": e["Id"], "TxnType": "Estimate"}])),
            ("lines", dict(base, Line=_invoice_lines(e, link_lines=True))),
            ("none", dict(base, Line=_invoice_lines(e),
                          PrivateNote=_job_note(job_id) + " · from estimate #%s" % (e.get("DocNumber") or e["Id"]))),
        ]
        first_error = None
        for way, new in ways:
            try:
                rid = hashlib.sha1(("inv|est|" + e["Id"] + ("" if way == "whole" else "|" + way)).encode()).hexdigest()
                inv = _make("Invoice", new, rid)
                if way != "whole":
                    print("quickbooks: invoice for estimate %s made with link '%s' after: %s" % (e["Id"], way, first_error))
                break
            except ReconnectNeeded:
                raise
            except RuntimeError as err:
                first_error = first_error or err
                inv = None
                # Only a refusal of what was sent (400) is worth another way.
                # A server error may have saved the invoice after all, and a
                # second try under another request id would make a second one.
                if getattr(err, "status", None) != 400:
                    break
        if not inv:
            raise first_error
        # Just made: its total against the estimate's. A line QuickBooks has
        # that cannot be copied would bill the customer something other than
        # what they agreed to -- so it is not emailed, and he is told. (One
        # made earlier may have change orders on it, and differ rightly.)
        if e.get("TotalAmt") is not None and inv.get("TotalAmt") is not None \
                and abs(_amount(inv["TotalAmt"]) - _amount(e["TotalAmt"])) > 0.01:
            differs = ("its total $%.2f is not the estimate's $%.2f — check it in QuickBooks before it goes"
                       % (_amount(inv["TotalAmt"]), _amount(e["TotalAmt"])))
            print("quickbooks: invoice %s for estimate %s: %s" % (inv.get("Id"), e["Id"], differs))

    sent_to = ""
    if body.get("email") and not differs:
        to = str(((inv.get("BillEmail") or e.get("BillEmail") or {}).get("Address")) or "").strip()
        if not to:
            raise RuntimeError("Made in QuickBooks, but the customer has no email to send it to")
        # Made earlier and never emailed until now: due the day it goes out.
        today = _chicago_day()
        if inv.get("EmailStatus") != "EmailSent" and str(inv.get("DueDate") or "") != today:
            try:
                inv = _call("POST", "invoice", body={"Id": inv["Id"], "SyncToken": inv["SyncToken"], "sparse": True,
                                                     "DueDate": today}).get("Invoice") or inv
            except RuntimeError as err:          # the bill still goes; its due date stays as it was
                print("quickbooks: due date of invoice %s not moved to today: %s" % (inv.get("Id"), err))
        sent = _call("POST", "invoice/%s/send" % inv["Id"], params={"sendTo": to}, empty_body=True,
                     retry=False)       # an email: never sent twice (_send)
        inv = sent.get("Invoice") or inv
        sent_to = to

    out = _invoice_record(inv)
    out["estimateId"] = e["Id"]
    if sent_to:
        out.update(sentAt=_now().isoformat(), sentTo=sent_to)
    # Invoiced: the estimate is closed in QuickBooks; the job says so too, so
    # the hourly check does not report it back as news.
    # The invoice record is written whole, not merged: merged, a test-company
    # invoice's "emailed to" stayed on the real one made after it, which then
    # showed as sent (review, 7 Oct). The same invoice again keeps what was
    # known about it.
    ref = _db().collection("jobs").document(job_id)
    snap = ref.get()
    job = (snap.to_dict() or {}) if snap.exists else {}
    cur = job.get("qbInvoiceRef") or {}
    if cur.get("id") == out.get("id") and cur.get("env") == out.get("env"):
        out = dict(cur, **out)
    # A finished job moves to Invoiced (or Paid) on the Jobs board in the
    # same write (_stage_patch) -- it used to sit in Ready to invoice.
    stamp = _stamp()
    stage = _stage_patch(job, out, stamp)
    ref.set(dict({"qbInvoiceRef": out, "qbEstimate": {"status": "Closed"}, "lastModified": stamp}, **stage),
            merge=["qbInvoiceRef", "qbEstimate.status", "lastModified"] + sorted(stage))
    _log_stage(job_id, job, stage)
    if differs:
        return dict(out, notEmailed=differs)        # said to him, not kept on the job
    return out


def invoice_status(body):
    """What the job's invoice has had paid against it."""
    inv_id = str(body.get("invoiceId") or "").strip()
    if not inv_id:
        raise RuntimeError("Which invoice?")
    if not _same_company(body):
        return {"missing": True, "error": "That invoice is in the QuickBooks test company, not the one connected now"}
    inv = _query_one("Invoice", "Id = '%s'" % _quote(inv_id))
    if not inv:
        return {"missing": True}
    return _invoice_record(inv)


# What the sweep reads of each job -- not the whole record (estimate chats,
# materials, notes), which every job carries and the sweep never looks at.
SWEEP_FIELDS = ["customerName", "qbEstimate", "qbInvoiceRef", "jobStatus", "bidStage", "estimateNumber", "payments",
                "acceptedSeenAt", "workStage", "qbFilled", "jobPrice", "removeWhy", "fromQuickBooks", "snowChecked",
                "deletedAt", "qbChangesIn", "customerId", "quoteDate", "qbInvoiceTaken"]


def live_jobs(jobs):
    """The jobs that are really there: not one in Recently deleted (app.js
    deleteJob marks it deletedAt; tidy.purge_jobs deletes it for good 30 days
    on). Nothing is asked of QuickBooks for it, filled into it, joined to it
    or told about it while it waits there."""
    return {k: v for k, v in (jobs or {}).items() if not v.get("deletedAt")}


# An estimate with no answer this long after it was made (or last emailed)
# is not asked about every hour for ever; opening the job still checks it
# (estimate.js). A year, because a bid sent in November is often said yes to
# in April -- and in batches of IN_BATCH an old one costs next to nothing.
SWEEP_MAX_AGE_DAYS = 365
IN_BATCH = 30               # ids per "where Id in (...)" question to QuickBooks


def _amount(v):
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _by_ids(entity, ids, unasked=None):
    """{Id: record} for many estimates or invoices, IN_BATCH to a question,
    rather than one question each.

    An id missing from the answer is either gone from QuickBooks or in a
    batch QuickBooks did not answer -- not the same thing: a paid invoice
    whose look failed is not a deleted one. Pass a set as `unasked` and the
    ids of every batch that failed are added to it, so the caller can leave
    those alone until the next look."""
    ids = sorted({str(i) for i in ids if str(i or "").strip()})
    out = {}
    for n in range(0, len(ids), IN_BATCH):
        part = ids[n:n + IN_BATCH]
        try:
            rows = _query(entity, "Id in (%s)" % ", ".join("'%s'" % _quote(i) for i in part))
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- the rest are still asked
            print("quickbooks sweep: %s %s: %s" % (entity.lower(), ",".join(part), err))
            if unasked is not None:
                unasked.update(part)
            continue
        for r in rows:
            out[str(r.get("Id"))] = r
    return out


def _too_old(q, now):
    """Whether a job's estimate record is past SWEEP_MAX_AGE_DAYS: counted
    from the later of the estimate's own date and when it was last emailed
    (a re-sent estimate is a live one), else from when it was last looked at
    (records from before txnDate was kept)."""
    times = [t for t in (_parse_time(q.get(k)) if q.get(k) else None for k in ("txnDate", "sentAt", "emailedAt")) if t]
    if not times and q.get("syncedAt"):
        t = _parse_time(q.get("syncedAt"))
        times = [t] if t else []
    return bool(times) and now - max(times) > datetime.timedelta(days=SWEEP_MAX_AGE_DAYS)


def sweep(deadline=None):
    """Once an hour (the card run): every estimate out with a customer and
    every invoice not yet paid off is asked about in QuickBooks, so a "yes" or
    a payment shows on the job without Jonah opening it. Returns what changed,
    for his phone.

    Asked in batches, the tokens read once (_holding_tokens), and only the
    fields it needs read of each job. An estimate with no answer after
    SWEEP_MAX_AGE_DAYS is left alone. `deadline` (time.monotonic()): after
    it, no further step is started."""
    news = []
    with _holding_tokens():
        try:
            _sweep(news, deadline)
        except Exception as err:                        # noqa: BLE001 -- see below
            # A step that failed part way (QuickBooks wanting connecting
            # again, or anything else) must not lose what was already found:
            # a "yes" or a payment is written onto its job as it is seen, so
            # it is never seen as news again -- if it isn't told now, it
            # never is. With nothing found, the failure goes up as before.
            if not news:
                raise
            print("quickbooks sweep: stopped part way (%s) -- telling the %d thing(s) found before" % (err, len(news)))
    return news


def check_estimates(jobs, news):
    """Every estimate still waiting for an answer asked about in QuickBooks,
    IN_BATCH to a question: a yes or a no goes onto its job and into `news`
    (for his phone), and so does one emailed since the last look. The hourly
    sweep's, and the Bids list's when it is looked at (/qb/estimates-now), so
    a bid Jonah has just emailed from QuickBooks says Sent there at once.
    jobs: live_jobs, SWEEP_FIELDS of each; their records are updated in place."""
    env = _env("QB_ENV", "sandbox")
    db = _db()
    now = _now()
    pending = {}                         # QuickBooks id -> [job ids]
    for job_id, j in jobs.items():
        q = j.get("qbEstimate") or {}
        # A lost bid is still asked about: a customer who said no in the fall
        # can say yes from the QuickBooks email in spring. acceptedSeenAt
        # (sync.js) keeps a bid marked lost AFTER a yes from being re-booked.
        if q.get("id") and q.get("env") == env and (q.get("status") or "Pending") == "Pending" \
                and not _too_old(q, now):
            pending.setdefault(str(q["id"]), []).append(job_id)

    unasked = set()
    estimates = _by_ids("Estimate", pending, unasked) if pending else {}
    for est_id, job_ids in pending.items():
        e = estimates.get(est_id)
        for job_id in job_ids:
            j = jobs[job_id]
            # Deleted in QuickBooks (asked, and not in the answer): the job
            # no longer has one (_mark_deleted). Not news -- Jonah did it.
            if not e and est_id not in unasked:
                try:
                    j["qbEstimate"] = _mark_deleted(job_id, j.get("qbEstimate") or {})
                except Exception as err:                # noqa: BLE001 -- the rest go on
                    print("quickbooks sweep: job %s not told its estimate is deleted: %s" % (job_id, err))
                continue
            if not (e and _belongs(e, job_id, j)):
                continue
            if (e.get("TxnStatus") or "Pending") == "Pending":
                # No answer yet -- but perhaps emailed since, from QuickBooks
                # itself (Jonah adds his tags there and sends it there).
                patch = _emailed_patch(j, e, _stamp())
                if patch:
                    db.collection("jobs").document(job_id).set(patch, merge=True)
                    j["qbEstimate"] = dict(j.get("qbEstimate") or {}, **patch["qbEstimate"])
                    j.update({k: v for k, v in patch.items() if k != "qbEstimate"})
                continue
            rec = _estimate_record(e)
            if (j.get("qbEstimate") or {}).get("linked"):
                rec["linked"] = True
            # A snow bid stays one (snow_bids, below).
            if (j.get("qbEstimate") or {}).get("snowBid"):
                rec["snowBid"] = True
            stamp = _stamp()
            patch = {"qbEstimate": rec, "lastModified": stamp}
            # The moment the yes was seen (sync.js bookIfAccepted: a bid moved
            # by hand after it is left where it was put). Every job here was
            # still waiting at the last look, so this IS that moment -- an
            # older acceptedSeenAt belongs to an earlier yes, before the
            # estimate was changed and sent again.
            if _accepted(e):
                patch["acceptedSeenAt"] = stamp
            db.collection("jobs").document(job_id).set(patch, merge=True)
            j["qbEstimate"] = rec
            # A snow bid said yes to goes on the Snow route just below, and
            # the news is that, not "booked as a job" (the test company's
            # never go there: its yes is told as it is).
            if rec.get("snowBid") and _accepted(e) and env == "production":
                continue
            news.append({"jobId": job_id, "kind": "estimate", "status": rec["status"], "accepted": _accepted(e),
                         "name": str(j.get("customerName") or "a customer"),
                         "docNumber": rec.get("docNumber"), "total": rec.get("total")})
    try:
        news += snow_bids(jobs, estimates)
    except ReconnectNeeded:
        raise
    except Exception as err:                            # noqa: BLE001
        print("quickbooks sweep: snow bids not put on the Snow route:", err)

    return news


# Where a bid sits before it goes out (boards.js BIDS columns). One emailed
# from QuickBooks moves on to Sent; one Jonah has put anywhere else is left.
BID_UNSENT = ("", "siteVisit", "toSend")


def _emailed_patch(j, e, stamp):
    """What to write on a job whose estimate (e, still waiting for an answer)
    QuickBooks has emailed since the job last heard -- or {}.

    Jonah (22 Oct 2026): "after a bid is sent it should be marked as sent".
    He adds his tags in QuickBooks and emails it from there, and Job Hub only
    heard of an estimate again once it was answered, so a bid he had sent sat
    under "Bid to send" for good. Now the record follows QuickBooks, and the
    first time the estimate is seen emailed a bid still waiting to go out
    moves to Sent, dated when it went. Only that once: a bid he moves back by
    hand afterwards (to send it again, changed) stays where he put it."""
    if (e or {}).get("EmailStatus") != "EmailSent":
        return {}
    q = j.get("qbEstimate") or {}
    at = _emailed_at(e)
    was_sent = q.get("emailStatus") == "EmailSent"
    if was_sent and (not at or q.get("emailedAt") == at):
        return {}
    rec = {"emailStatus": "EmailSent", "syncedAt": _now().isoformat()}
    if at:
        rec["emailedAt"] = at
    patch = {"qbEstimate": rec, "lastModified": stamp}
    if not was_sent and stages.status_of(j) == "quoting" and str(j.get("bidStage") or "") in BID_UNSENT:
        patch.update(bidStage="sent", bidStageAt=at or stamp)
    return patch


def _sweep(news, deadline=None):
    """sweep's work; what changed is added to `news` as it is found."""
    tokens = _load_tokens()
    if not tokens or not tokens.get("refreshToken"):
        return news
    # Half-finished connections (Connect pressed, never come back) cleared.
    try:
        sweep_stale_states()
    except Exception as err:                            # noqa: BLE001
        print("quickbooks sweep: old connection attempts not cleared:", err)
    env = _env("QB_ENV", "sandbox")
    db = _db()
    every = {snap.id: (snap.to_dict() or {}) for snap in db.collection("jobs").select(SWEEP_FIELDS).stream()}
    # Jobs in Recently deleted are left out of everything -- except the
    # import's look at which estimates are already a job here (import_accepted
    # gets them all): a deleted job's estimate must not come back as a new job.
    jobs = live_jobs(every)
    check_estimates(jobs, news)

    unpaid = {}                          # QuickBooks id -> [job ids]
    for job_id, j in jobs.items():
        r = j.get("qbInvoiceRef") or {}
        if r.get("id") and r.get("env") == env and _amount(r.get("balance")) > 0:
            unpaid.setdefault(str(r["id"]), []).append(job_id)

    invoices = _by_ids("Invoice", unpaid) if unpaid else {}
    for inv_id, job_ids in unpaid.items():
        inv = invoices.get(inv_id)
        for job_id in job_ids:
            r = jobs[job_id].get("qbInvoiceRef") or {}
            if not inv or _amount(inv.get("Balance")) == _amount(r.get("balance")):
                continue
            paid = round(_amount(r.get("balance")) - _amount(inv.get("Balance")), 2)
            rec = _invoice_record(inv)
            # Paid off: a finished job moves to Paid on the Jobs board (and
            # one still in Ready to invoice to Invoiced) -- _stage_patch.
            stamp = _stamp()
            stage = _stage_patch(jobs[job_id], rec, stamp)
            patch = dict({"qbInvoiceRef": rec, "lastModified": stamp}, **stage)
            # A change order added to the invoice moves its balance: the
            # price follows (from the job as it is now, not as the sweep
            # began -- a price is never moved twice).
            if rec.get("changes") or "qbChangesIn" in jobs[job_id]:
                patch.update(_price_follows(db.collection("jobs").document(job_id).get().to_dict() or {}, rec))
            db.collection("jobs").document(job_id).set(patch, merge=True)
            _log_stage(job_id, jobs[job_id], stage)
            # A balance that went UP (the invoice was changed) is no payment.
            if paid > 0:
                news.append({"jobId": job_id, "kind": "payment", "name": str(jobs[job_id].get("customerName") or "a customer"),
                             "paid": paid, "balance": inv.get("Balance"), "docNumber": inv.get("DocNumber")})
    def counted(what, n):
        if n:
            print("quickbooks sweep: " + what % n)

    def customers_sync():
        # The customer list (customers.py): who changed in QuickBooks since
        # the last look, and Job Hub's edits that have not reached it yet.
        # Off until the owner switches the first read on
        # (settings/customers.importOn).
        import customers
        got = customers.sync()
        if got:
            print("quickbooks sweep: customers %s" % got)

    def sub_clients():
        # A subcontractor's clients: what each was billed and paid, and what
        # was paid to the subcontractor (subclients.py, for subs.js).
        import subclients
        counted("%d subcontractor client(s) read", subclients.sync(db))

    # The rest, each on its own: one that fails is logged and the next still
    # runs. Past the run's deadline (main.py: the hourly request has only so
    # long) no new step is started -- the next hour carries on.
    # The payments step sends to QuickBooks only after the invoices list was
    # brought up to date this run (sync_payments `pushes`).
    invoices_read = []
    weekly = []                         # the week's key, when this is the week's deposits run

    def invoices():
        also = estimate_invoices(jobs, weekly)
        news.extend(sync_invoices(jobs, also=also) or [])
        invoices_read.append(True)

    later = [
        ("invoices list not brought up to date", invoices),
        ("payments not brought in step", lambda: sync_payments(jobs, pushes=bool(invoices_read))),
        ("payments on a job guessed by name not told",
         lambda: counted("%d payment(s) on an invoice tied by name only, told", tell_guessed() if weekly else 0)),
        ("accepted estimates not brought in", lambda: news.extend(import_accepted(every) or [])),
        ("snow contracts not moved",
         lambda: counted("%d snow contract(s) put on the Snow route", snow_from_jobs(jobs))),
        ("hand-typed jobs not looked for",
         lambda: counted("%d job(s) typed in by hand joined to their QuickBooks estimate", link_hand_jobs(jobs, every=every))),
        ("jobs not filled from QuickBooks",
         lambda: counted("%d job(s) filled from their QuickBooks estimate", fill_imported(jobs))),
        ("QuickBooks' words not checked",
         lambda: counted("%d job(s) given QuickBooks' words again", keep_qb_words(jobs))),
        ("copies' invoices not looked for",
         lambda: counted("%d job(s) given the invoice made from an earlier copy", copy_invoices(jobs))),
        ("customers not brought in step", customers_sync),
        ("subcontractors' clients not read", sub_clients),
    ]
    for n, (why, step) in enumerate(later):
        if deadline is not None and time.monotonic() > deadline:
            print("quickbooks sweep: out of time -- %d step(s) left for the next hour (first: %s)"
                  % (len(later) - n, why.split(" not ")[0]))
            break
        try:
            step()
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001
            print("quickbooks sweep: %s:" % why, err)
    return news


# ------------------------------------------------- accepted estimates in
#
# Jonah (9 Oct 2026): "pull accepted estimates from quickbooks and add them
# as jobs". An estimate made in QuickBooks itself that the customer accepts
# becomes a job here -- booked, on the Jobs board, the crew's clock -- with
# the customer, address, number, price and the estimate's lines as its notes.
# One already a job here (the same estimate number typed on it) is linked to
# that job instead of made twice. Estimates made in Job Hub are left to the
# sweep above, and the owner's device books those (sync.js bookIfAccepted).
#
# Only from the real company: the test company is full of made-up
# customers, and they must never land in the job list. The first look goes
# back IMPORT_LOOKBACK_DAYS; after that, whatever changed since the last
# look (a minute's overlap: two estimates changed in the same second must not
# fall either side of the line). Only estimates accepted since that first
# look's start (acceptedFrom): an old one accepted before Job Hub took them
# in, edited or invoiced since, is not new work. An estimate brought in once
# is remembered, so a job deleted here is not brought back; one whose job
# could not be made is tried again, IMPORT_MAX_TRIES times.
IMPORT_LOOKBACK_DAYS = 30
IMPORT_OVERLAP = datetime.timedelta(minutes=1)
IMPORT_MAX_TRIES = 3
NOTES_MAX = 4000


def _qb_time(t):
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + "+00:00"


def _parse_time(s):
    """QuickBooks' times carry the company's offset (-05:00); compared as
    times, not as text."""
    try:
        t = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
        return t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)
    except (TypeError, ValueError):
        return None


def _money_text(v):
    try:
        return "${:,.2f}".format(float(v))
    except (TypeError, ValueError):
        return ""


def _lines_as_notes(e):
    """What the first imports wrote into the job's notes: the estimate's
    lines as text. Kept only to recognise those notes untouched (fill_imported),
    now that the lines go into the job's estimate itself."""
    out = ["From QuickBooks estimate #%s, accepted%s%s." % (
        e.get("DocNumber") or e.get("Id"),
        (" " + str(e["AcceptedDate"])[:10]) if e.get("AcceptedDate") else "",
        (" by " + str(e["AcceptedBy"])) if e.get("AcceptedBy") else "")]
    for ln in e.get("Line") or []:
        kind = ln.get("DetailType")
        if kind == "SalesItemLineDetail":
            item = ((ln.get("SalesItemLineDetail") or {}).get("ItemRef") or {}).get("name") or ""
            desc = " ".join(str(ln.get("Description") or "").split())
            text = ": ".join(s for s in (item, desc) if s)
            out.append("• " + (text or "Line") + (" — " + _money_text(ln.get("Amount")) if ln.get("Amount") is not None else ""))
        elif kind == "DescriptionOnly" and ln.get("Description"):
            out.append(" ".join(str(ln["Description"]).split()))
    memo = ((e.get("CustomerMemo") or {}).get("value") or "").strip()
    if memo:
        out.append("\n" + memo)
    return "\n".join(out)[:NOTES_MAX]


# ----------------------------------------- a QuickBooks estimate, read in full
#
# Jonah (15 Oct 2026): a job brought in from QuickBooks must carry everything
# the estimate says -- "all notes line items and materials full list with
# pricing" -- not just its price. So the estimate becomes the job's own
# estimate (estimate.js, version 2), the way one built in Job Hub is:
#  - each product line a line of work at the amount it was sold for, its
#    description the scope;
#  - the Material Fee line (his materials go on one line, listed in its
#    description, "Screened topsoil: 2.5 cubic yards") taken apart into the
#    materials, one line each, by name, quantity and unit. Joined to his
#    Supplies on his device (estimate.js linkFromQb), which has the
#    catalogue, and from there to Materials to Order;
#  - the figures the customer said yes to kept as they are (fromQb):
#    pricing.js adds no delivery, fuel or rule lines on top and takes the
#    materials as the one amount QuickBooks had.
# The terms lines every estimate ends with (Pricing rules -> the end of every
# QuickBooks estimate) are the same on every job, so they are left out.

MATERIAL_ITEM = re.compile(r"\bmaterials?\b", re.I)
MATERIAL_BOILER = re.compile(r"^cost of materials? used in (a|the) project or service\.?$", re.I)
# A change order's own words (add_change_order, add_card_order), on a materials
# line or any other: not a material, and no down payment.
CHANGE_ROW = re.compile(r"^(?:change order\b|signed by\b)", re.I)
_QTY = r"(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)"
_ABOUT = r"(?:approx(?:imately|\.)?\s*|about\s+|~\s*)?"
_UNIT = r"([A-Za-z][A-Za-z./' ]*?)?"
# After a "Name:" -- "3 tons", "20pcs.", "x1", "approx. 6 tons", "".
_AMOUNT_ONLY = re.compile(r"^" + _ABOUT + r"x?\s*" + _QTY + r"\s*" + _UNIT + r"\.?$", re.I)
# No colon, the amount at the end -- "Compacted Aggregate Base (6\") approx. 6 tons",
# "... End Boulder approx. 2 tons + 1".
_AMOUNT_AT_END = re.compile(r"^(.+?)\s+" + _ABOUT + r"x?" + _QTY + r"\s*" + _UNIT + r"\.?(?:\s*\+.*)?$", re.I)
END_ALWAYS = ("terms of service",)
WORK_ID = re.compile(r"[^A-Za-z0-9]")

# A line of WORK in a Material Fee's list. One estimate listed "Existing
# vegetation removal — complete, including root systems 632 sq ft", "Small
# pine tree removal — ..." and "Bed excavation to 5\" depth ..." beside the
# fabric and the stone; each came in as a material and went onto the job's
# Materials to Order (Jonah, 21 Oct 2026: the job's services "listed as to be
# ordered"). Such a line goes with the words that are no line of work or
# material (the job's notes) instead. What a thing IS is the last word of its
# name before any note -- after a dash, a comma, in brackets, or "to / of /
# with ..." -- (removal, excavation), or the name starts by saying what to do
# ("Remove the old sod"). Only words that are never something bought count:
# edging, mulch, seed, planting and rental are things to buy as often as
# work, so they never do ("Dumpster — spoils removal" is a dumpster).
# supplymatch.js readsAsWork is the same rule -- keep the two the same.
WORK_HEADS = frozenset((
    "removal", "excavation", "extraction", "demolition", "demo", "installation", "install",
    "grading", "regrading", "hauling", "haul-off", "cleanup", "clean-up", "preparation", "prep", "labor", "labour",
    "tilling", "rototilling", "trenching", "digging", "compaction", "aeration", "dethatching", "pruning", "trimming",
    "mowing", "stripping", "restoration", "repair", "grinding", "service", "work"))
WORK_VERBS = frozenset((
    "remove", "excavate", "install", "haul", "dig", "trench", "till", "rototill", "demolish",
    "extract", "regrade", "dethatch", "aerate", "prune", "prep", "prepare"))
# "Trench drain", "Dig bar": a thing to buy, named after what it is for.
THING_AFTER = frozenset(("drain", "drains", "grate", "grates", "channel", "channels", "bar", "bars", "cover", "covers"))
_NOTE_CUT = re.compile(r"\s[—–-]\s|[,:;(]|\s(?:to|of|for|with|including|below|above|after|before|around|along|at|in|on"
                       r"|from|into|under|behind|and|&)\s")


def _reads_as_work(name):
    lead = _NOTE_CUT.split(re.sub(r"\([^)]*\)", " ", str(name or "").lower()), 1)[0]
    ws = [re.sub(r"^[^a-z]+|[^a-z-]+$", "", w) for w in lead.split()]
    ws = [w for w in ws if re.search(r"[a-z]", w)]
    if not ws:
        return False
    if ws[0] in WORK_VERBS and not (len(ws) > 1 and ws[1] in THING_AFTER):
        return True
    head = ws[-1]
    if head not in WORK_HEADS and head.endswith("s"):
        head = head[:-1]
    return head in WORK_HEADS


def _cents(v):
    return int(round(_amount(v) * 100))


def _qty_unit(qty, unit):
    try:
        q = float(str(qty).replace(",", ""))
    except (TypeError, ValueError):
        return None, ""
    u = " ".join(str(unit or "").split()).strip(" .").lower()[:24]
    return (int(q) if q == int(q) else q), u


def _material(line):
    """One line of a Material Fee's list -> (name, qty, unit), qty None when
    it gives none ("Screened topsoil:"); None when the line is not a
    material at all ("Material Delivery Included")."""
    s = line.strip().lstrip("-•*·–— ").strip()
    if not s or MATERIAL_BOILER.match(s) or CHANGE_ROW.match(s):
        return None
    if ":" in s:
        name, rest = (p.strip() for p in s.split(":", 1))
        if name and not rest:
            return name, None, ""
        m = _AMOUNT_ONLY.match(rest)
        if name and m:
            q, u = _qty_unit(m.group(1), m.group(2))
            return name, q, u
    m = _AMOUNT_AT_END.match(s)
    if m and m.group(1).strip(" ,:-"):
        q, u = _qty_unit(m.group(2), m.group(3))
        return m.group(1).strip(" ,:-"), q, u
    return None


def _flat_lines(lines):
    """The estimate's lines, a bundle's lines in its place."""
    for ln in lines or []:
        if ln.get("DetailType") == "GroupLineDetail":
            yield from _flat_lines((ln.get("GroupLineDetail") or {}).get("Line"))
        else:
            yield ln


def _end_names():
    """The products every estimate ends with (warranty, terms), lower case."""
    try:
        r = _db().collection("pricing").document("rules").get().to_dict() or {}
    except Exception as err:                            # noqa: BLE001 -- the lines then come in with the rest
        print("quickbooks import: pricing rules not read:", err)
        r = {}
    end = r.get("estimateEnd") or {}
    names = [str(n) for n in list(end.get("items") or []) + list(end.get("businessItems") or [])]
    return {" ".join(n.lower().split()) for n in names if n.strip()} | set(END_ALWAYS)


# The card fee's product; the same name is in pricing.js (CARD_FEE_ITEM).
CARD_FEE_ITEM = "Online Transaction Fee"
BILL_FEE = re.compile(r"\blate\s*fee|\b%s\b" % re.escape(CARD_FEE_ITEM), re.I)


def _work_id(doc, ln, n):
    """A QuickBooks line's id as a job's work line. The crew's ticks
    (workdone.js) and a material's line (forWork, allInOf) hang on it."""
    return "ewqb%s%s" % (WORK_ID.sub("", str(ln.get("Id") or n)), WORK_ID.sub("", str(doc.get("Id"))))


def _hub_estimate(e, end_names, stamp):
    """A QuickBooks estimate as the job's estimate (estimate.js v2), and the
    words that belong in the job's notes rather than on a line."""
    work, mats, words = [], [], []
    materials_cents = 0
    for n, ln in enumerate(_flat_lines(e.get("Line")), 1):
        kind = ln.get("DetailType")
        desc = str(ln.get("Description") or "").strip()
        if kind == "SalesItemLineDetail":
            d = ln.get("SalesItemLineDetail") or {}
            item = str((d.get("ItemRef") or {}).get("name") or "").strip()
            short = item.split(":")[-1].strip()
            if " ".join(short.lower().split()) in end_names or " ".join(item.lower().split()) in end_names:
                continue
            # Late fees and the card fee are charges on the bill, not work.
            if BILL_FEE.search(item):
                continue
            if MATERIAL_ITEM.search(short):
                materials_cents += _cents(ln.get("Amount"))
                for row in desc.splitlines():
                    got = _material(row)
                    # Not a material -- no amount to it, or a line of work
                    # (_reads_as_work): the words go in the notes.
                    if got is None or _reads_as_work(got[0]):
                        s = row.strip().lstrip("-•*·–— ").strip()
                        if s and not MATERIAL_BOILER.match(s):
                            words.append(s)
                        continue
                    name, q, u = got
                    mats.append({"id": "emqb%s%d" % (WORK_ID.sub("", str(e.get("Id"))), len(mats) + 1),
                                 "name": name[:200], "qty": q, "unit": u, "wastePct": 0, "qbText": row.strip()[:300]})
                continue
            qty, rate = d.get("Qty"), d.get("UnitPrice")
            title = short or "Work"
            try:
                if qty is not None and float(qty) != 1:
                    title += " (%s × %s)" % (("%g" % float(qty)), _money_text(rate))
            except (TypeError, ValueError):
                pass
            code = str((d.get("TaxCodeRef") or {}).get("value") or "")
            work.append({"id": _work_id(e, ln, n), "kind": "amount", "title": title[:200], "scope": desc[:6000], "amountCents": _cents(ln.get("Amount")),
                         "qbItem": item[:100], "taxable": code not in ("", "NON")})
        elif kind == "DiscountLineDetail":
            dd = ln.get("DiscountLineDetail") or {}
            title = "Discount" + ((" %g%%" % float(dd["DiscountPercent"])) if dd.get("PercentBased") and dd.get("DiscountPercent") else "")
            work.append({"id": "ewqbd%d%s" % (n, WORK_ID.sub("", str(e.get("Id")))), "kind": "amount", "title": title,
                         "scope": desc[:2000], "amountCents": -abs(_cents(ln.get("Amount"))), "taxable": False})
        elif kind == "DescriptionOnly" and desc:
            words.append(desc)
    tax = _cents((e.get("TxnTaxDetail") or {}).get("TotalTax"))
    est = {
        "v": 2, "notes": "", "chat": [], "questions": [], "flags": [], "work": work, "materials": mats,
        "spoilCuYd": None, "fuel": {}, "deliveryTown": "", "off": {}, "sent": [], "site": None, "payments": None,
        "memo": ((e.get("CustomerMemo") or {}).get("value") or "").strip()[:4000],
        "fromQb": {"estimateId": str(e.get("Id")), "docNumber": str(e.get("DocNumber") or ""),
                   "materialsCents": materials_cents, "taxCents": tax, "totalCents": _cents(e.get("TotalAmt")),
                   "acceptedDate": str(e.get("AcceptedDate") or ""), "at": stamp},
    }
    return est, words


WHAT_MAX = 40
PRICED_AS = re.compile(r"\s*\([^)]*×[^)]*\)\s*$")


def _what(est):
    """What the job is in a few words, beside the name on the crew's clock
    (app.js jobWhat, the same rule): the first line or two of work."""
    titles = [PRICED_AS.sub("", str(w.get("title") or "")).strip() for w in (est or {}).get("work") or []]
    titles = [t for t in titles if t]
    if not titles:
        return ""
    out = titles[0]
    if len(titles) > 1 and titles[1] != titles[0] and len(out + " & " + titles[1]) <= WHAT_MAX:
        out += " & " + titles[1]
    return out if len(out) <= WHAT_MAX else out[:WHAT_MAX - 1].strip() + "…"


def _hub_notes(e, words):
    """The job's notes for an estimate brought in: where it came from, and any
    words in it that are not a line of work or a material."""
    head = "From QuickBooks estimate #%s, accepted%s%s." % (
        e.get("DocNumber") or e.get("Id"),
        (" " + str(e["AcceptedDate"])[:10]) if e.get("AcceptedDate") else "",
        (" by " + str(e["AcceptedBy"])) if e.get("AcceptedBy") else "")
    return "\n".join([head] + words)[:NOTES_MAX]


STATE_ZIP = re.compile(r"^(.*?)[,\s]+([A-Z]{2})\.?\s+(\d{5})(?:-\d{4})?$")


def _addr_parts(addr, name=""):
    """An address as street, city, state, ZIP. QuickBooks keeps some as typed
    on the form -- the customer's name on the first line, then the street,
    then "Madison, WI  53714" -- with no city field (two jobs came in with the
    customer's name for an address, Oct 2026)."""
    addr = addr or {}
    street, city = "", str(addr.get("City") or "").strip()
    state, zipc = str(addr.get("CountrySubDivisionCode") or "").strip(), str(addr.get("PostalCode") or "").strip()
    lines = [" ".join(str(addr.get("Line%d" % i) or "").split()) for i in range(1, 6)]
    lines = [s for s in lines if s]
    who = " ".join(str(name or "").lower().split())
    for s in lines:
        m = STATE_ZIP.match(s)
        if m and not city:
            before = m.group(1).strip(" ,")
            # All on one line: "123 Main St, Madison, WI 53703".
            if "," in before and not street:
                street, before = (p.strip() for p in before.rsplit(",", 1))
            city, state, zipc = before, m.group(2), m.group(3)
        elif s.lower() == who or (not any(ch.isdigit() for ch in s) and not street and len(lines) > 1 and s is lines[0]):
            continue                    # the customer's name (or a company name) above the street
        elif not street:
            street = s
    return {"address": street, "city": city, "state": state, "zip": zipc}


def _best_addr(e, cust, name):
    """The job's address: where the work is (ShipAddr) before the billing
    one, the estimate's before the customer's -- the first with a street."""
    cust = cust or {}
    for a in (e.get("ShipAddr"), cust.get("ShipAddr"), e.get("BillAddr"), cust.get("BillAddr")):
        parts = _addr_parts(a, name)
        if parts["address"]:
            return parts
    return {"address": "", "city": "", "state": "", "zip": ""}


def _job_from_estimate(e, cust, stamp, end_names):
    cust = cust or {}
    name = (cust.get("DisplayName") or (e.get("CustomerRef") or {}).get("name") or "").strip()
    est, words = _hub_estimate(e, end_names, stamp)
    # The price before tax, as a job built in Job Hub has it (its estimate's
    # total) -- the same figure, from the same lines.
    price = (_cents(e.get("TotalAmt")) - est["fromQb"]["taxCents"]) / 100
    rec = _estimate_record(e, (e.get("CustomerRef") or {}).get("value"))
    rec["linked"] = True
    return dict(_best_addr(e, cust, name), **{
        "customerName": name or "Customer from QuickBooks",
        "firstName": str(cust.get("GivenName") or ""), "lastName": str(cust.get("FamilyName") or ""),
        "business": str(cust.get("CompanyName") or ""),
        "phone": str(((cust.get("PrimaryPhone") or cust.get("Mobile") or {}).get("FreeFormNumber")) or ""),
        "email": str(((e.get("BillEmail") or cust.get("PrimaryEmailAddr") or {}).get("Address")) or ""),
        "jobPrice": "%.2f" % price, "manualJobPrice": False, "baseJobPrice": price,
        "estimateNumber": str(e.get("DocNumber") or ""), "quoteDate": str(e.get("TxnDate") or ""),
        "notes": _hub_notes(e, words), "referral": "", "qbInvoice": "", "qbInvoiced": False, "taxable": False,
        "serviceTypes": [], "labor": [], "materials": [], "orderItems": [], "proposals": [],
        "payments": [], "additionalCosts": [], "estimate": est,
        "jobStatus": "booked", "workStage": "scheduled", "workStageAt": stamp,
        "bidStage": "won", "bidStageAt": stamp,
        "qbEstimate": rec, "fromQuickBooks": {"estimateId": e.get("Id"), "at": stamp},
        # Tied to the customer by QuickBooks' own id, not by the spelling of a name.
        "customerId": str((e.get("CustomerRef") or {}).get("value") or "") or None, "customerBy": "auto",
        "qbFilled": {"estimateId": str(e.get("Id")), "at": stamp}, "snowChecked": True,
        "acceptedSeenAt": stamp, "lastModified": stamp,
    })


def _number(s):
    return str(s or "").strip().lstrip("#").strip()


def _job_numbered(hits, jobs):
    """The one job here an estimate number names: the only one carrying it,
    or else the only bid among them (an old finished job can share a number
    typed years ago). None when that still leaves several, or none."""
    if len(hits) == 1:
        return hits[0]
    bids = [jid for jid in hits if (jobs[jid].get("jobStatus") or "quoting") == "quoting"]
    return bids[0] if len(bids) == 1 else None


def _lines_sig(e):
    """An estimate's lines as they read -- product, amount, words -- so two
    estimates can be told apart from a copy of one. Subtotals left out."""
    out = []
    for ln in e.get("Line") or []:
        if ln.get("DetailType") == "SubTotalLineDetail":
            continue
        item = ((ln.get("SalesItemLineDetail") or {}).get("ItemRef") or {}).get("value")
        out.append((ln.get("DetailType"), str(item or ""), round(_amount(ln.get("Amount")), 2),
                    " ".join(str(ln.get("Description") or "").split())))
    return out


def _copy_of(e, held):
    """The job (as [job id, estimate id, total, estimate, its number]) already
    holding an estimate for this customer with the same total and the same
    lines, or None. Only open jobs are in `held`: the same snow contract
    accepted again next season, after last year's job is finished, is new
    work. The other estimate is read from QuickBooks only when the totals
    match, which is rare."""
    total = round(_amount(e.get("TotalAmt")), 2)
    sig = None
    for row in held:
        if row[1] == str(e.get("Id")) or round(_amount(row[2]), 2) != total:
            continue
        other = row[3]
        if other is None:
            try:
                other = _query_one("Estimate", "Id = '%s'" % _quote(row[1]))
            except ReconnectNeeded:
                raise
            except Exception as err:                    # noqa: BLE001
                print("quickbooks import: estimate %s not read: %s" % (row[1], err))
                continue
            if not other:
                continue
            row[3] = other
        if sig is None:
            sig = _lines_sig(e)
        if sig and _lines_sig(other) == sig:
            return row[:4] + [other.get("DocNumber")]
    return None


# ----------------------------------------------- snow contracts in
#
# Jonah (15 Oct 2026): "the imports should be input into the snow route
# automatically when pulled". A snow estimate -- every line a snow removal,
# salt or labour product -- is a season's contract, not a job: it becomes a
# Snow account (snow.js: the crew-readable record + private/rates), which the
# route takes up by itself (storm.js buildRoute puts an account missing from
# the hand-set order after the last one). One he already has -- the same
# name, or the same house number and street -- is joined to the estimate and
# left priced as he set it (he folds salt and add-ons into each visit's
# price). He tags snow estimates "snow" in QuickBooks, but Intuit's API
# gives no tags (Oct 2026), so the products on it say what it is.
SNOW_ITEM = re.compile(r"snow|plow", re.I)
SALT_ITEM = re.compile(r"\bsalt", re.I)
# Named LABOR_WORD, not LABOR_ITEM: under that name it replaced the "Labor"
# product name above (_estimate_lines) when this file loaded, and a labour
# line with no product chosen went to QuickBooks as a product called
# "re.compile(...)" (Oct 2026).
LABOR_WORD = re.compile(r"\blabou?r\b", re.I)
SNOW_TIER = re.compile(r"(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*(?:in(?:ch(?:es)?)?\b|\"|”)?\s*(?:→|->|:|=)?\s*\$\s*([\d,]+(?:\.\d+)?)", re.I)
# The deepest price, open-ended: "9in+ → $X".
SNOW_TIER_UP = re.compile(r"(?<![\d.\-–])(\d+(?:\.\d+)?)\s*(?:in(?:ch(?:es)?)?|\"|”)?\s*\+\s*(?:in(?:ch(?:es)?)?\b)?\s*(?:→|->|:|=)\s*\$\s*([\d,]+(?:\.\d+)?)", re.I)
# So much an inch past a depth, said either way round -- "each additional
# inch beyond 3: +$Z" or, as Jonah writes it now, "For clearings of
# quantities over 6in each aditional inch is billed at an additional $Z"
# (16 Oct 2026; "additional" as it is sometimes typed, too).
_SNOW_MORE = r"(?:ad+i?t+i?onal\s+)?"
SNOW_PER_INCH = re.compile(r"(?:each|every|per)\s+" + _SNOW_MORE + r"inch[^$\n]*?\b(?:beyond|past|over|above)\s*(\d+(?:\.\d+)?)[^$\n]*?\$\s*([\d,]+(?:\.\d+)?)", re.I)
SNOW_OVER_INCH = re.compile(r"\b(?:beyond|past|over|above)\s*(\d+(?:\.\d+)?)\s*(?:in(?:ch(?:es)?)?\b|\"|”)?[^$\n]*?(?:each|every|per)\s+" + _SNOW_MORE + r"inch[^$\n]*?\$\s*([\d,]+(?:\.\d+)?)", re.I)
SNOW_HOURLY = re.compile(r"\$\s*([\d,]+(?:\.\d+)?)\s*/\s*(?:man[- ]?)?h(?:ou)?r", re.I)
SNOW_BOILER = re.compile(r"^(priced per|\(for storms|\(during extended|\*price per|\(price per|price is subject|estimated total)", re.I)
# Where a line's work is, as Jonah writes a snow estimate for a customer with
# more than one property (Nov 2026, a business's three lots on one
# estimate): "Clearing of snow from lot at: 123 Main St, Madison, WI 53711".
# The street, town, state and ZIP after "at", on that line of the words: a
# house number (a rural one too, "N1234", and a range, "2901-21") then a
# street name -- never "at 2 in. or more" -- and no more than a line's worth
# before the state and ZIP.
SITE_AT = re.compile(r"\b[Aa][Tt]:?\s+([A-Za-z]?\d+(?:-\d+)?[A-Za-z]?\s+(?!(?:in|inch(?:es)?|ft|feet|am|pm)\b)[A-Za-z]"
                     r"[^\n$]{0,80}?[,\s]+[A-Z]{2}\.?\s+\d{5}(?:-\d{4})?)\b")
# Salt priced inside the plow line's own words, the way he writes it --
# "Salt application at: <address>" / "(price per application)" / "$81.00" --
# rather than as a Salt product line of its own.
SALT_SAID = re.compile(r"\bsalt", re.I)


def _snow_lines(e, end_names):
    """A snow estimate's product lines (the terms left out) as (short name,
    full name, line) -- or None when any line is not snow work."""
    out = []
    for ln in _flat_lines(e.get("Line")):
        if ln.get("DetailType") != "SalesItemLineDetail":
            continue
        item = str(((ln.get("SalesItemLineDetail") or {}).get("ItemRef") or {}).get("name") or "").strip()
        short = item.split(":")[-1].strip()
        if _norm_name(short) in end_names or _norm_name(item) in end_names:
            continue
        out.append((short, item, ln))
    plows = [x for x in out if SNOW_ITEM.search(x[1]) and not SALT_ITEM.search(x[0])]
    if not plows or not all(SNOW_ITEM.search(i) or SALT_ITEM.search(i) or LABOR_WORD.search(i) for _, i, _ in out):
        return None
    return out


def _dollars_cents(s):
    try:
        return int(round(float(str(s).replace(",", "")) * 100))
    except ValueError:
        return None


def _salt_in_words(desc):
    """Salt priced inside a plow line's words -- a line naming salt, and a $
    on it or on one of the two lines under it ("Salt application at: ..." /
    "(price per application)" / "$81.00") -- as (cents, paw-friendly?), or
    None. A visit's price or the per-inch rate is never taken for it, and
    "salt included" / "no salt" is not a price for salt."""
    rows = [s.strip() for s in str(desc or "").splitlines()]
    for i, row in enumerate(rows):
        if not SALT_SAID.search(row):
            continue
        if re.search(r"includ|\bno salt|\bwithout salt", row, re.I):
            return None
        for near in rows[i:i + 3]:
            if near is not row and (SNOW_TIER.search(near) or SNOW_TIER_UP.search(near) or SNOW_PER_INCH.search(near)
                                    or SNOW_OVER_INCH.search(near) or SNOW_HOURLY.search(near) or SALT_SAID.search(near)):
                break
            m = re.search(r"\$\s*([\d,]+(?:\.\d+)?)", near)
            if m:
                cents = _dollars_cents(m.group(1))
                return (cents, bool(re.search(r"paw", " ".join(rows[i:i + 3]), re.I))) if cents else None
        return None
    return None


# Salt only when it is needed, not every visit (Jonah, 30 Nov 2026: a
# customer who wants it only when icy). A bid made in Job Hub says it under
# its salt line (pricing.js snowBid.saltWhenNeeded: "Spread only when it's
# needed"); one he writes by hand may say "as needed".
SALT_NEEDED = re.compile(
    r"\b(?:as|when|if|unless)[ -](?:it[’']?s\s+|it\s+is\s+)?(?:needed|necessary)\b"
    r"|\b(?:when|if)\s+(?:it[’']?s\s+|it\s+is\s+|conditions\s+are\s+|the\s+\w+\s+(?:is|are)\s+)?(?:icy|slick)\b"
    r"|\bwhen\s+(?:there\s+is\s+)?ice\b", re.I)


def _says_needed(text):
    """The words say salt only when needed -- not "not as needed"/"no ... as
    needed" (an every-visit estimate saying what it isn't)."""
    for m in SALT_NEEDED.finditer(str(text or "")):
        if not re.search(r"\b(?:not|no)\s+$", text[max(0, m.start() - 6):m.start()], re.I):
            return True
    return False


def _salt_as_needed(lines):
    """True when the estimate says its salt goes down only when it is needed:
    on a Salt line's words, or on the row of a visit's words that prices salt
    (_salt_in_words)."""
    for short, item, ln in lines:
        desc = str(ln.get("Description") or "")
        if SALT_ITEM.search(short):
            if _says_needed(desc):
                return True
            continue
        if any(SALT_SAID.search(row) and _says_needed(row) for row in desc.splitlines()):
            return True
    return False


def _snow_terms(lines):
    """The account's price per visit (snow.js pricing: tiers 1-3 / 4-6 / 6+ /
    9+, or 1-3 plus so much an inch above), its hourly labour, the extras
    priced on their own (salt per application, a deck per visit), and the
    words the crew may read -- none of them with a price in."""
    tiers, per_inch, labor, extras, words, salt = {}, None, None, [], [], False
    main = next((x for x in lines if SNOW_ITEM.search(x[1]) and not SALT_ITEM.search(x[0]) and SNOW_TIER.search(str(x[2].get("Description") or ""))), None) \
        or next(x for x in lines if SNOW_ITEM.search(x[1]) and not SALT_ITEM.search(x[0]))
    for short, item, ln in lines:
        desc = str(ln.get("Description") or "")
        cents = _cents(ln.get("Amount"))
        if LABOR_WORD.search(item) and not SNOW_ITEM.search(item):
            m = SNOW_HOURLY.search(desc)
            labor = _dollars_cents(m.group(1)) if m else labor
            continue
        if SALT_ITEM.search(short):
            salt = True
            extras.append({"name": "Salt" + (" — paw-friendly" if re.search(r"paw", desc, re.I) else ""),
                           "cents": cents, "per": "application"})
            continue
        if ln is not main[2]:
            said = [s.strip() for s in desc.splitlines() if s.strip() and "$" not in s and not SNOW_BOILER.match(s.strip())]
            name = short
            # An extra on the same product as the visit itself (a bid made in
            # Job Hub: "Back deck" / "*price per visit*") is named by its
            # first line -- the product's name would only say "Snow Removal".
            if item == main[1] and said and len(said[0]) <= 60:
                name, said = said[0], said[1:]
            extras.append({"name": name, "cents": cents, "per": "visit", "note": " ".join(said)[:200]})
            continue
        for lo, hi, dollars in SNOW_TIER.findall(desc):
            top = float(hi)
            label = "1-3" if top <= 3 else "4-6" if top <= 6 else "6+" if top <= 9 else "9+"
            tiers.setdefault(label, _dollars_cents(dollars))
        for lo, dollars in SNOW_TIER_UP.findall(desc):
            low = float(lo)
            tiers.setdefault("9+" if low >= 9 else "6+" if low >= 6 else "4-6", _dollars_cents(dollars))
        m = SNOW_PER_INCH.search(desc) or SNOW_OVER_INCH.search(desc)
        if m:
            per_inch = {"cents": _dollars_cents(m.group(2)) or 0, "aboveInches": float(m.group(1))}
        # Salt priced in this line's own words (and in its amount), when no
        # Salt line says it: so much an application, as a Salt line would.
        said = None if any(SALT_ITEM.search(x[0]) for x in lines) else _salt_in_words(desc)
        if said:
            salt = True
            extras.append({"name": "Salt" + (" — paw-friendly" if said[1] else ""), "cents": said[0], "per": "application"})
        if "1-3" not in tiers:
            # His way: the line's amount is the visit and the salt together.
            # An amount no bigger than the salt is the visit's alone.
            tiers["1-3"] = cents - said[0] if said and cents > said[0] else cents
        words += [s.strip() for s in desc.splitlines() if s.strip() and "$" not in s and not SNOW_BOILER.match(s.strip())]
    # A tier with no price of its own takes the one below (snow.js resolveTier).
    below = {"1-3": None, "4-6": "1-3", "6+": "4-6", "9+": "6+"}
    priced = {k: ({"mode": "flat", "cents": tiers[k]} if tiers.get(k) is not None else {"mode": "inherit", "from": below[k], "cents": None})
              for k in below}
    pricing = {"mode": "tieredPlusPerInch" if per_inch else "tiered", "tiers": priced, "perInch": per_inch,
               "salt": {"included": False, "portionCents": 0, "perBagCents": None}}
    if extras:
        words.append("Also: " + ", ".join(x["name"] for x in extras))
    return pricing, labor, extras, " · ".join(words)[:400], salt


_STREET_WORDS = {"st": "street", "rd": "road", "ave": "avenue", "av": "avenue", "dr": "drive", "ln": "lane",
                 "ct": "court", "blvd": "boulevard", "cir": "circle", "pl": "place", "pkwy": "parkway", "hwy": "highway",
                 "trl": "trail", "ter": "terrace", "n": "north", "s": "south", "e": "east", "w": "west"}


def _street_key(s):
    """House number and the whole street, for telling one address from
    another however it was typed ("12 Oak Rd" / "12 oak road, Middleton").
    The whole street, not its first word: "12 Oak St" and "12 Oak Rd" are
    two households (an accepted snow bid joined the other's account and kept
    its prices)."""
    words = re.sub(r"[^a-z0-9 ]+", " ", str(s or "").lower().split(",")[0]).split()
    if not words or not any(ch.isdigit() for ch in words[0]):
        return ""
    return " ".join(_STREET_WORDS.get(w, w) for w in words)


def _same_town(a, parts):
    """A snow account and an address in the same town, when both say: the
    same street number and name can be in two towns."""
    az, pz = str(a.get("zip") or "")[:5], str(parts.get("zip") or "")[:5]
    if az and pz:
        return az == pz
    ac, pc = _norm_name(a.get("city")), _norm_name(parts.get("city"))
    return not (ac and pc) or ac == pc


def _snow_season(now):
    y = now.year if now.month >= 7 else now.year - 1
    return "%d-%s" % (y, str(y + 1)[2:])


def _site_of(ln):
    """The property a line's words put its work at (SITE_AT) as address
    parts, or None when it names none."""
    m = SITE_AT.search(str((ln or {}).get("Description") or ""))
    if not m:
        return None
    parts = _addr_parts({"Line1": " ".join(m.group(1).split())})
    return parts if _street_key(parts["address"]) else None


def _snow_sites(lines):
    """One snow estimate for several properties -> [(address parts, its
    lines)], in the estimate's order -- each a stop of its own on the route,
    priced from its own line (Jonah, 10 Nov 2026: "locations can and should
    be split on the route"). None when the estimate is for one place, the
    usual: fewer than two plow lines that each name a different address.
    A plow line naming no address, salt or an add-on naming none, go with the
    first property; an hourly rate (a Labor line) holds at every one."""
    plows = [x for x in lines if SNOW_ITEM.search(x[1]) and not SALT_ITEM.search(x[0])]
    sites, order, loose = {}, [], []
    for x in plows:
        parts = _site_of(x[2])
        if not parts:
            loose.append(x)
            continue
        key = _street_key(parts["address"])
        if key not in sites:
            sites[key] = {"parts": parts, "lines": []}
            order.append(key)
        sites[key]["lines"].append(x)
    if len(order) < 2:
        return None
    sites[order[0]]["lines"] += loose
    for x in lines:
        if any(x is p for p in plows):
            continue
        parts = _site_of(x[2])
        key = _street_key(parts["address"]) if parts else None
        if key in sites:
            sites[key]["lines"].append(x)
        elif LABOR_WORD.search(x[1]) and not SNOW_ITEM.search(x[1]):
            for k in order:
                sites[k]["lines"].append(x)
        else:
            sites[order[0]]["lines"].append(x)
    return [(sites[k]["parts"], sites[k]["lines"]) for k in order]


def snow_account(e, cust, end_names, stamp, crew_notes=""):
    """A snow estimate -> its Snow account: the one he has for this customer,
    joined to the estimate, or a new one priced from it. Returns
    (account id, made, [every account id]) or None when the estimate is not
    snow work. An estimate for several properties (_snow_sites) makes one
    account each -- "<business> — <street>" -- and the first is the one
    returned; made is True when any was new.
    crew_notes: a snow bid's notes for the crew (estimate.js), added to a new
    account's area notes -- the crew read those on the route."""
    lines = _snow_lines(e, end_names)
    if not lines:
        return None
    db = _db()
    cust = cust or {}
    name = (cust.get("DisplayName") or (e.get("CustomerRef") or {}).get("name") or "").strip() or "Snow customer"
    accounts = {s.id: (s.to_dict() or {}) for s in db.collection("snowAccounts").stream()}
    ref = {"estimateId": str(e.get("Id")), "docNumber": str(e.get("DocNumber") or ""), "at": stamp}
    sites = _snow_sites(lines)
    if not sites:
        aid, made = _snow_place(db, accounts, e, cust, lines, _best_addr(e, cust, name), name, "", ref, crew_notes)
        return aid, made, [aid]
    # A business with several lots: the business's name, then the street, so
    # the three stops can be told apart on the route and on every invoice.
    base = str(cust.get("CompanyName") or "").strip() or name
    got = [_snow_place(db, accounts, e, cust, site_lines, parts, base + " — " + parts["address"], parts["address"], ref, crew_notes)
           for parts, site_lines in sites]
    return got[0][0], any(made for _, made in got), [aid for aid, _ in got]


def _snow_place(db, accounts, e, cust, lines, parts, name, site, ref, crew_notes):
    """One property's Snow account (snow_account): the one he has there --
    the same name, or the same house number and street in the same town --
    joined to the estimate and left priced as he set it, or a new one priced
    from these lines. Returns (account id, made); a new one goes into
    `accounts`, so the next property can't take its id."""
    key = _street_key(parts["address"])
    have = next((aid for aid, a in accounts.items() if _norm_name(a.get("name")) == _norm_name(name)), None) or \
        next((aid for aid, a in accounts.items() if key and _street_key(a.get("street") or a.get("address")) == key
              and _same_town(a, parts)), None)
    # A new account is tied to its customer by QuickBooks' own id
    # (customers.js reads customerId). One found by name or street is not:
    # that is a guess, and the Customers tab's "To sort" ties it by hand.
    cust_id = str((e.get("CustomerRef") or {}).get("value") or "") or None
    if have:
        db.collection("snowAccounts").document(have).collection("private").document("rates").set({"fromQb": ref}, merge=True)
        # His prices stand on an account he already has; but a customer who
        # asked this time for salt only when it is needed is told to the crew
        # (turned on only, never off: unticking stays his).
        if accounts[have].get("saltKind") in ("regular", "paw") and accounts[have].get("saltAsNeeded") is not True \
                and _salt_as_needed(lines):
            db.collection("snowAccounts").document(have).set({"saltAsNeeded": True}, merge=True)
            accounts[have]["saltAsNeeded"] = True
        return have, False
    pricing, labor, extras, notes, salt = _snow_terms(lines)
    paw = any(re.search(r"paw", str(x.get("name") or ""), re.I) for x in extras if x.get("per") == "application")
    crew = " ".join(str(crew_notes or "").split())
    if crew:
        notes = ((notes + " · ") if notes else "") + "For the crew: " + crew
    notes = notes[:1000]
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-") or "account"
    aid, n = base, 2
    while aid in accounts:
        aid, n = "%s-%d" % (base, n), n + 1
    geo_hit = None
    try:
        import geo
        geo_hit = geo.find(parts["address"], parts["city"], parts["state"] or "WI", parts["zip"])
    except Exception as err:                            # noqa: BLE001 -- the owner's device looks it up again (snow.js locateMissing)
        print("quickbooks snow: %s not found on the map: %s" % (aid, err))
    one_line = ", ".join(s for s in (parts["address"], parts["city"], " ".join(s for s in (parts["state"], parts["zip"]) if s)) if s)
    item_names = " ".join(i for _, i, _ in lines)
    business = str(cust.get("CompanyName") or "")
    pub = {
        "name": name, "firstName": str(cust.get("GivenName") or ""), "lastName": str(cust.get("FamilyName") or ""),
        "business": business,
        "address": one_line, "street": parts["address"], "city": parts["city"], "state": parts["state"], "zip": parts["zip"],
        "town": (geo_hit or {}).get("town") or parts["city"],
        "lat": (geo_hit or {}).get("lat"), "lng": (geo_hit or {}).get("lng"), "geocodedAs": (geo_hit or {}).get("matched"),
        # A business's several lots are a business's, whatever the product says.
        "type": "commercial" if re.search(r"commercial", item_names, re.I) or (site and business) else "residential",
        "active": True, "season": _snow_season(_now()), "minTriggerInches": 1, "serviceWindow": "standard",
        "areaNotes": notes, "vacationHolds": [], "driveSqFt": None, "walkSqFt": None, "saltApplies": salt,
        # What the crew are told on the route (snow.js saltTag): the estimate
        # priced salt, paw-friendly or not -- or priced none, so none goes
        # down there (Jonah, 10 Nov 2026).
        "saltKind": ("paw" if paw else "regular") if salt else "none", "pawSalt": bool(salt and paw),
        # Salt only when it is needed, when the estimate says so (snow.js
        # saltAsNeeded: the stop says "only if it's icy or slick").
        "saltAsNeeded": bool(salt and _salt_as_needed(lines)),
        "fromQuickBooks": {"estimateId": str(e.get("Id")), "docNumber": str(e.get("DocNumber") or "")},
        "customerId": cust_id,
    }
    if site:
        # Which of the customer's properties this is: snow.js keeps it on the
        # name when the account is saved from its form.
        pub["site"] = site
    priv = {
        "phone": str(((cust.get("PrimaryPhone") or cust.get("Mobile") or {}).get("FreeFormNumber")) or ""),
        "email": str(((e.get("BillEmail") or cust.get("PrimaryEmailAddr") or {}).get("Address")) or ""),
        "laborRateCents": labor, "pricing": pricing, "extras": extras, "fromQb": ref,
    }
    batch = db.batch()
    batch.set(db.collection("snowAccounts").document(aid), pub)
    batch.set(db.collection("snowAccounts").document(aid).collection("private").document("rates"), priv)
    batch.commit()
    accounts[aid] = pub
    return aid, True


SNOW_JOBS_MAX = 10


def snow_from_jobs(jobs):
    """Snow contracts brought in as jobs before they went to the Snow route:
    each joined to (or made into) its Snow account, and the job marked to be
    taken off (removeWhy 'snow') -- the owner deletes it from My Jobs."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    want = {jid: str(j["qbEstimate"]["id"]) for jid, j in jobs.items()
            if j.get("fromQuickBooks") and not j.get("removeWhy") and (j.get("qbEstimate") or {}).get("id")
            and (j.get("qbEstimate") or {}).get("env") == env and not j.get("snowChecked")}
    want = dict(list(want.items())[:SNOW_JOBS_MAX])
    if not want:
        return 0
    estimates = _by_ids("Estimate", set(want.values()))
    end_names = _end_names()
    db = _db()
    done = 0
    for jid, eid in want.items():
        e = estimates.get(eid)
        if not e:
            continue
        stamp = _stamp()
        cust = None
        cid = (e.get("CustomerRef") or {}).get("value")
        if cid:
            try:
                cust = _query_one("Customer", "Id = '%s'" % _quote(cid))
            except ReconnectNeeded:
                raise
            except Exception as err:                    # noqa: BLE001
                print("quickbooks snow: customer %s not read: %s" % (cid, err))
        got = snow_account(e, cust, end_names, stamp)
        patch = {"snowChecked": True, "lastModified": stamp}
        if got:
            patch.update({"removeWhy": "snow", "replacedBy": "snow:" + got[0],
                          "removeNote": "Snow contract — on the Snow route" + ("" if got[1] else " (you already had it there)")})
            done += 1
        db.collection("jobs").document(jid).set(patch, merge=True)
    return done


# ------------------------------------------------- snow bids said yes to
#
# Jonah (16 Oct 2026): "it should know i bid snow at the moment per push". A
# snow bid built in Job Hub (estimate.js: a price per push, salt per
# application, extras per visit) goes to QuickBooks in his own words
# (_snow_bid_lines), and its job's record says so (qbEstimate.snowBid). When
# the customer says yes it is not a job -- nothing to book, no crew list, no
# invoice for the whole: it is a season's contract, billed storm by storm. So
# it becomes (or joins) their Snow account, priced from the estimate's own
# lines exactly as an imported snow contract is (snow_account), and the bid
# is marked done the way those are: bidStage 'won', and removeWhy 'snow' with
# replacedBy 'snow:<account id>' -- off the Bids board, listed under "To take
# off" in My Jobs, where he deletes it or keeps it. The owner's device never
# books it (sync.js bookIfAccepted). Only from the real company: the test
# company's customers are made up and must never reach the Snow route.
SNOW_BIDS_MAX = 10


def _customer_of(e):
    """The QuickBooks customer an estimate is for, or None."""
    cid = (e.get("CustomerRef") or {}).get("value")
    if not cid:
        return None
    try:
        return _query_one("Customer", "Id = '%s'" % _quote(cid))
    except ReconnectNeeded:
        raise
    except Exception as err:                            # noqa: BLE001 -- the estimate's own name and address do
        print("quickbooks snow: customer %s not read: %s" % (cid, err))
        return None


def _said_yes(q):
    """A job's estimate record says the customer accepted (as _accepted)."""
    q = q or {}
    return q.get("status") == "Accepted" or (q.get("status") in ("Closed", "Converted") and bool(q.get("acceptedDate")))


def snow_bid_won(job_id, e, stamp, end_names=None, by_hand=False):
    """A snow bid the customer said yes to -> their Snow account, and the bid
    marked done. Returns ((account id, made), the fields written on the job)
    -- or (None, {}) when the estimate's lines are not all snow work (changed
    in QuickBooks since, say): it is then left for him to book."""
    db = _db()
    crew = ""
    try:
        snap = db.collection("jobs").document(job_id).get(field_paths=["estimate.snow"])
        est = (((snap.to_dict() or {}) if snap.exists else {}).get("estimate") or {})
        crew = str((est.get("snow") or {}).get("crewNotes") or "")
    except Exception as err:                            # noqa: BLE001 -- the account is made without them
        print("quickbooks snow bid: %s notes not read: %s" % (job_id, err))
    # The route is read by the crew: never a figure from the notes.
    crew = re.sub(r"\$\s*[\d,]+(?:\.\d+)?", "$—", " ".join(crew.split()))[:500]
    got = snow_account(e, _customer_of(e), end_names if end_names is not None else _end_names(), stamp, crew_notes=crew)
    if not got:
        return None, {}
    aid, made = got[0], got[1]
    patch = {"snowChecked": True, "removeWhy": "snow", "replacedBy": "snow:" + aid,
             "removeNote": ("They said yes" if by_hand else "Snow bid accepted") + " — on the Snow route" +
                           ("" if made else " (they were there already; your prices kept)"),
             "bidStage": "won", "bidStageAt": stamp}
    db.collection("jobs").document(job_id).set(dict(patch, lastModified=stamp), merge=True)
    return got, patch


def snow_bids(jobs, have=None):
    """Every snow bid accepted in QuickBooks and not on the Snow route yet
    (snow_bid_won) -- the hourly sweep's, or one a device saw first (its
    record already says Accepted, so the sweep's own look at waiting
    estimates passes it by). have: estimates the sweep already read, by id.
    Returns news for the owner's phone."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return []
    want = {}
    for jid, j in jobs.items():
        q = j.get("qbEstimate") or {}
        if q.get("snowBid") and q.get("id") and q.get("env") == env and _said_yes(q) \
                and not j.get("removeWhy") and not j.get("snowChecked"):
            want[jid] = str(q["id"])
    want = dict(list(want.items())[:SNOW_BIDS_MAX])
    if not want:
        return []
    have = dict(have or {})
    missing = {eid for eid in want.values() if eid not in have}
    if missing:
        have.update(_by_ids("Estimate", missing))
    end_names = _end_names()
    news = []
    for jid, eid in want.items():
        e, j = have.get(eid), jobs[jid]
        if not (e and _belongs(e, jid, j) and _accepted(e)):
            continue
        stamp = _stamp()
        got, patch = snow_bid_won(jid, e, stamp, end_names)
        if got:
            j.update(patch)
            news.append({"jobId": jid, "kind": "snowAdded" if got[1] else "snowLinked", "places": len(got[2]),
                         "name": str(j.get("customerName") or (e.get("CustomerRef") or {}).get("name") or "A customer"),
                         "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
            continue
        # Not snow work any more: an ordinary accepted bid, booked by the
        # owner's device like any other -- and he is told it was accepted.
        _db().collection("jobs").document(jid).set({"qbEstimate": {"snowBid": False}, "lastModified": stamp}, merge=True)
        j["qbEstimate"] = dict(j.get("qbEstimate") or {}, snowBid=False)
        news.append({"jobId": jid, "kind": "estimate", "status": e.get("TxnStatus") or "Accepted", "accepted": True,
                     "name": str(j.get("customerName") or "a customer"),
                     "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
    return news


def snow_yes(body, by=""):
    """A snow estimate the customer said yes to some other way than
    QuickBooks' own Accept -- a signed copy sent back by email, a call --
    put on the Snow route now (customers.js "They said yes", on a snow quote
    still waiting). Jonah, 10 Nov 2026, of one accepted by a signed PDF whose
    revised copy still read Pending: "needs to be pulled in". The same as
    import_accepted does once QuickBooks says Accepted: one account per
    property (snow_account), joined to any he already has there. A bid built
    in Job Hub goes through its job (snow_bid_won), as its own "Put them on
    the Snow route" does. QuickBooks is only read, never changed. The
    estimate is then counted as brought in, so QuickBooks' Accept later
    brings nothing in twice."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        raise RuntimeError("QuickBooks is connected to the test company -- only your real QuickBooks goes on the Snow route")
    eid = str(body.get("estimateId") or "").strip()
    if not eid or not re.match(r"^\d+$", eid):
        raise RuntimeError("Which estimate?")
    e = _query_one("Estimate", "Id = '%s'" % _quote(eid))
    if not e:
        return {"error": "That estimate isn't in QuickBooks any more."}
    num = str(e.get("DocNumber") or "")
    if (e.get("TxnStatus") or "") == "Rejected":
        return {"error": "QuickBooks says #%s was turned down. Mark it Pending or Accepted there first." % num}
    db = _db()
    stamp = _stamp()
    end_names = _end_names()
    job_id = None
    note = str(e.get("PrivateNote") or "").strip()
    if note.startswith(_job_note("")):
        job_id = note[len(_job_note("")):].strip() or None
    if not job_id:
        hit = next(iter(db.collection("jobs").where("qbEstimate.id", "==", eid).limit(1).stream()), None)
        job_id = hit.id if hit else None
    if job_id:
        snap = db.collection("jobs").document(job_id).get()
        if snap.exists and not (snap.to_dict() or {}).get("deletedAt"):
            got, _patch = snow_bid_won(job_id, e, stamp, end_names, by_hand=True)
        else:
            job_id, got = None, snow_account(e, _customer_of(e), end_names, stamp)
    else:
        got = snow_account(e, _customer_of(e), end_names, stamp)
    if not got:
        return {"error": "Not every line on #%s is snow work, so it isn't a snow contract." % num}
    realm = (_load_tokens() or {}).get("realmId") or "none"
    # Counted as brought in (import_accepted's own record), merged, so its
    # hourly write -- which merges too -- keeps it.
    db.collection("integrations").document("quickbooksImport").set(
        {realm: {"seen": {eid: (job_id or ("snow:" + got[0]))}}}, merge=True)
    names = {}
    for aid in got[2]:
        s = db.collection("snowAccounts").document(aid).get()
        names[aid] = str(((s.to_dict() or {}) if s.exists else {}).get("name") or aid)
    print("quickbooks snow yes: #%s by %s -> %s" % (num, by or "?", ", ".join(got[2])))
    return {"ok": True, "docNumber": num, "made": got[1], "jobId": job_id,
            "accounts": [{"id": aid, "name": names[aid]} for aid in got[2]]}


def import_accepted(jobs):
    """Accepted estimates made in QuickBooks -> jobs. `jobs` is every job,
    as the sweep read them. Returns news for the owner's phone."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return []
    realm = (_load_tokens() or {}).get("realmId") or "none"
    db = _db()
    ref = db.collection("integrations").document("quickbooksImport")
    snap = ref.get()
    state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
    lookback = _now() - datetime.timedelta(days=IMPORT_LOOKBACK_DAYS)
    since = state.get("since") or _qb_time(lookback)
    accepted_from = str(state.get("acceptedFrom") or lookback.date().isoformat())
    seen = dict(state.get("seen") or {})          # estimate id -> job id ("" = not brought in)
    tries = dict(state.get("tries") or {})        # estimate id -> failed tries at making its job

    asked_from = (_parse_time(since) or lookback) - IMPORT_OVERLAP
    rows = _query("Estimate", "MetaData.LastUpdatedTime > '%s' orderby MetaData.LastUpdatedTime maxresults 200"
                  % _quote(_qb_time(asked_from)))
    by_est = {str((j.get("qbEstimate") or {}).get("id")): jid for jid, j in jobs.items()
              if (j.get("qbEstimate") or {}).get("id") and (j.get("qbEstimate") or {}).get("env") == env}
    by_num = {}                                   # estimate number -> [job ids]
    by_cust = {}                                  # QuickBooks customer id -> [[job id, estimate id, total, estimate]]
    for jid, j in jobs.items():
        n = _number(j.get("estimateNumber"))
        if n:
            by_num.setdefault(n, []).append(jid)
        q = j.get("qbEstimate") or {}
        if q.get("id") and q.get("customerId") and q.get("env") == env and j.get("jobStatus") != "complete":
            by_cust.setdefault(str(q["customerId"]), []).append([jid, str(q["id"]), q.get("total"), None])
    news = []
    newest = _parse_time(since)
    hold = None             # the first estimate whose job could not be made: looked at again next time
    end_names = None        # the terms products, read once if anything is brought in
    for e in rows:
        t = _parse_time((e.get("MetaData") or {}).get("LastUpdatedTime"))
        if t and (not newest or t > newest):
            newest = t
        eid = str(e.get("Id") or "")
        if not eid or eid in seen or not _accepted(e):
            continue
        note = str(e.get("PrivateNote") or "").strip()
        if note.startswith(_job_note("")):           # made in Job Hub: the sweep has it
            seen[eid] = note[len(_job_note("")):].strip()
            continue
        if eid in by_est:
            seen[eid] = by_est[eid]
            continue
        if str(e.get("AcceptedDate") or "")[:10] and str(e["AcceptedDate"])[:10] < accepted_from:
            continue                                # accepted before Job Hub was looking
        stamp = _stamp()
        rec = _estimate_record(e)
        rec["linked"] = True
        # A snow contract goes on the Snow route, not the job list.
        if end_names is None:
            end_names = _end_names()
        if _snow_lines(e, end_names):
            cust = None
            cid = (e.get("CustomerRef") or {}).get("value")
            if cid:
                try:
                    cust = _query_one("Customer", "Id = '%s'" % _quote(cid))
                except ReconnectNeeded:
                    raise
                except Exception as err:                # noqa: BLE001
                    print("quickbooks import: customer %s not read: %s" % (cid, err))
            got = snow_account(e, cust, end_names, stamp)
            if got:
                seen[eid] = "snow:" + got[0]
                news.append({"jobId": "snow" + eid, "kind": "snowAdded" if got[1] else "snowLinked", "places": len(got[2]),
                             "name": str((e.get("CustomerRef") or {}).get("name") or "A customer"),
                             "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
                continue
        num = _number(e.get("DocNumber"))
        hits = (by_num.get(num) or []) if num else []
        if hits:
            jid = _job_numbered(hits, jobs)
            if jid is None:
                # Several jobs here carry the number and nothing says which:
                # neither linked to a guess nor made a second time -- told.
                seen[eid] = ""
                news.append({"jobId": "est" + eid, "kind": "notBrought", "why": "several", "count": len(hits),
                             "name": str((e.get("CustomerRef") or {}).get("name") or "A customer"),
                             "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
                continue
            # Already a job here, typed in by hand with this number: linked,
            # and booked by the owner's device if it is still a bid.
            if not ((jobs[jid].get("qbEstimate") or {}).get("id")):
                patch = {"qbEstimate": rec, "lastModified": stamp}
                if not jobs[jid].get("acceptedSeenAt"):
                    patch["acceptedSeenAt"] = stamp
                db.collection("jobs").document(jid).set(patch, merge=True)
                news.append({"jobId": jid, "kind": "linked", "name": str(jobs[jid].get("customerName") or "a customer"),
                             "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
            seen[eid] = jid
            continue
        # Already a job here for this customer, typed in by hand with no
        # number and not joined to any estimate (Oct 2026: three customers
        # got a second job this way): that one, when it is the only such job
        # and its price is this estimate's, or none yet.
        who = _norm_name((e.get("CustomerRef") or {}).get("name"))
        total = _amount(e.get("TotalAmt"))
        same = [jid for jid, j in jobs.items() if who and _norm_name(j.get("customerName")) == who
                and not (j.get("qbEstimate") or {}).get("id") and str(j.get("jobStatus") or "") != "complete" and not j.get("removeWhy")
                and not j.get("deletedAt")
                and (_job_price(j) is None or abs(_job_price(j) - total) < 0.005)]
        if len(same) == 1:
            jid = same[0]
            patch = {"qbEstimate": rec, "lastModified": stamp}
            if not jobs[jid].get("acceptedSeenAt"):
                patch["acceptedSeenAt"] = stamp
            if not str(jobs[jid].get("estimateNumber") or "").strip() and e.get("DocNumber"):
                patch["estimateNumber"] = str(e["DocNumber"])
            db.collection("jobs").document(jid).set(patch, merge=True)
            jobs[jid]["qbEstimate"] = rec
            news.append({"jobId": jid, "kind": "linked", "name": str(jobs[jid].get("customerName") or "a customer"),
                         "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
            seen[eid] = jid
            continue
        cid = (e.get("CustomerRef") or {}).get("value")
        # The same estimate made again under a new number (copied and
        # re-sent, then accepted again: two jobs were made from one, Oct
        # 2026) is the same job, not a second one.
        twin = _copy_of(e, by_cust.get(str(cid)) or []) if cid else None
        if twin:
            seen[eid] = twin[0]
            # Sent again only to be e-signed (Jonah, 15 Oct 2026: "i sent him
            # a second estimate in quickbooks so i could get an e-signature"):
            # the copy said yes to last is the job's estimate from now on --
            # its number on the job, its status the one checked.
            held = jobs.get(twin[0]) or {}
            if _accepted(e) and (held.get("qbEstimate") or {}).get("linked"):
                patch = {"qbEstimate": rec, "estimateNumber": str(e.get("DocNumber") or ""), "lastModified": stamp}
                if held.get("qbFilled"):
                    patch["qbFilled"] = {"estimateId": eid, "at": stamp}
                    patch["estimate"] = {"fromQb": {"estimateId": eid, "docNumber": str(e.get("DocNumber") or ""),
                                                    "acceptedDate": str(e.get("AcceptedDate") or "")}}
                db.collection("jobs").document(twin[0]).set(patch, merge=True)
                held["qbEstimate"] = rec
            news.append({"jobId": twin[0], "kind": "copy", "name": str((e.get("CustomerRef") or {}).get("name") or "A customer"),
                         "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt"), "sameAs": twin[4]})
            continue
        cust = None
        if cid:
            try:
                cust = _query_one("Customer", "Id = '%s'" % _quote(cid))
            except ReconnectNeeded:
                raise
            except Exception as err:                    # noqa: BLE001
                print("quickbooks import: customer %s not read: %s" % (cid, err))
        if end_names is None:
            end_names = _end_names()
        job = _job_from_estimate(e, cust, stamp, end_names)
        # One id per estimate: two sweeps at once make one job, not two.
        jid = "qb" + re.sub(r"[^A-Za-z0-9]", "", eid)
        try:
            db.collection("jobs").document(jid).create(job)
        except AlreadyExists:
            # A sweep at the same moment made it.
            seen[eid] = jid
            continue
        except Exception as err:                        # noqa: BLE001
            # Not made: tried again next hour (the look starts no later
            # than this estimate), and the owner told after the last try.
            n = int(tries.get(eid) or 0) + 1
            print("quickbooks import: job %s not made, try %d (%s)" % (jid, n, err))
            if n < IMPORT_MAX_TRIES:
                tries[eid] = n
                if t and (hold is None or t < hold):
                    hold = t
            else:
                seen[eid] = ""
                news.append({"jobId": jid, "kind": "notBrought", "why": "failed", "name": job["customerName"],
                             "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
            continue
        # On the crew's clock too (sync.js boardEntry).
        db.collection("jobBoard").document(jid).set({
            "name": job["customerName"], "status": "booked", "what": _what(job["estimate"]),
            "address": ", ".join(s for s in (job["address"], job["city"], job["state"]) if s),
            "updatedAt": stamp})
        seen[eid] = jid
        if num:
            by_num.setdefault(num, []).append(jid)
        if cid:
            by_cust.setdefault(str(cid), []).append([jid, eid, e.get("TotalAmt"), e])
        news.append({"jobId": jid, "kind": "imported", "name": job["customerName"],
                     "docNumber": e.get("DocNumber"), "total": e.get("TotalAmt")})
    end = newest if hold is None or (newest and newest < hold) else hold
    ref.set({realm: {"since": _qb_time(end) if end else since, "seen": seen, "tries": tries,
                     "acceptedFrom": accepted_from, "at": _now().isoformat()}}, merge=True)
    return news


LOOK_AGAIN = datetime.timedelta(days=1)   # a job typed in by hand is looked for in QuickBooks once a day
LOOK_AGAIN_BID = datetime.timedelta(minutes=10)   # a bid: on every hourly look, and the Bids list's
HAND_MAX = 10                             # and so many in one sweep
BID_EST_BEFORE = datetime.timedelta(days=3)    # a bid's estimate is dated no earlier than this before the bid
BID_EST_WITHIN = datetime.timedelta(days=60)   # (a bid with no date: an estimate this recent)
BID_EST_AFTER = datetime.timedelta(days=45)    # ... and no later than this after it (later is other work)


def _norm_name(s):
    return " ".join(str(s or "").lower().split())


def _job_price(j):
    try:
        return round(float(str(j.get("jobPrice") or "").replace(",", "").replace("$", "").strip()), 2)
    except ValueError:
        return None


def _sold(e):
    """The customer said yes to it, however QuickBooks shows that: accepted,
    or made into an invoice (Converted -- an estimate Jonah invoiced himself
    is never marked accepted, Oct 2026)."""
    status = (e or {}).get("TxnStatus") or ""
    return _accepted(e) or status == "Converted" or (status == "Closed" and any(
        (t or {}).get("TxnType") == "Invoice" for t in (e or {}).get("LinkedTxn") or []))


def _is_open_bid(j):
    """A bid still out (not lost): link_hand_jobs looks for the estimate
    Jonah made for it in QuickBooks by hand."""
    return str(j.get("jobStatus") or "") == "quoting" and str(j.get("bidStage") or "") != "lost"


def link_hand_jobs(jobs, bids_only=False, every=None):
    """Jobs typed in by hand -- booked or under way -- with no QuickBooks
    estimate joined to them (Jonah, 15 Oct 2026: one such job had only its
    price; it was typed in before the import, and its estimate was
    invoiced in QuickBooks without ever being marked accepted, so nothing
    brought it in). Each is looked for once a day: the customer of exactly
    the same name, and of their estimates not already on a job, the one the
    job names by number -- or else the one they said yes to for exactly the
    job's price. Anything less certain is left alone. Joined as an import
    is (linked), with its invoice; fill_imported then reads it in full.

    Bids too (Jonah, 26 Oct 2026: "check qb for when a bid is sent match it
    to bid in job hub and mark that job as sent"): a bid typed in here whose
    estimate he then made in QuickBooks by hand was never joined to it, so
    the hourly look never saw it emailed and it sat as not sent. A bid is
    looked for every time (LOOK_AGAIN_BID) -- the hourly sweep and the Bids
    list (bids_only) -- and joined once it is certain (_link_hand_job);
    one already emailed moves to Sent as a joined one would."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    now = _now()
    realm = (_load_tokens() or {}).get("realmId") or "none"
    db = _db()
    ref = db.collection("integrations").document("quickbooksImport")
    snap = ref.get()
    state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
    looked = {k: v for k, v in (state.get("looked") or {}).items()
              if k in jobs and (_parse_time(v) or now) > now - datetime.timedelta(days=30)}
    # Every job's estimate is taken -- one in Recently deleted too (`every`):
    # left out, a deleted duplicate's estimate went to another bid of theirs.
    everyone = every if every is not None else jobs
    used = {str((j.get("qbEstimate") or {}).get("id")) for j in everyone.values()
            if (j.get("qbEstimate") or {}).get("id") and (j.get("qbEstimate") or {}).get("env") == env}
    due = []
    # Finished jobs too (Jonah, 15 Oct 2026: link the finished jobs to their
    # QuickBooks estimates and invoices so their work comes in) -- but only
    # by their estimate number, never by price: a guess on a long-finished
    # job would be wrong more often than right.
    def finished(j):
        return str(j.get("jobStatus") or "") == "complete" and bool(re.search(r"\d{3,7}", str(j.get("estimateNumber") or "")))
    for jid, j in jobs.items():
        bid = _is_open_bid(j)
        if (j.get("qbEstimate") or {}).get("id") or j.get("removeWhy") or j.get("deletedAt") \
                or not (bid or (not bids_only and (str(j.get("jobStatus") or "") in ("booked", "inprogress", "active")
                                                   or finished(j)))):
            continue
        t = _parse_time(looked.get(jid))
        if (t and now - t < (LOOK_AGAIN_BID if bid else LOOK_AGAIN)) \
                or not (_norm_name(j.get("customerName")) or j.get("customerId")):
            continue
        due.append((t or datetime.datetime.min.replace(tzinfo=datetime.timezone.utc), jid))
    # The longest unasked first, so bids (asked every look) never keep the
    # finished jobs waiting for good, nor those the bids.
    want = [jid for _, jid in sorted(due)[:HAND_MAX]]
    # Each job is marked looked at before it is asked about, and the marks
    # are saved however the run ends: one job QuickBooks always refuses (a
    # name it cannot search for) used to stop the run there and leave the
    # same first jobs to be asked again every hour, and the rest never.
    done = 0
    try:
        for jid in want:
            looked[jid] = now.isoformat()
            try:
                done += _link_hand_job(db, jid, jobs[jid], used, finished, everyone)
            except ReconnectNeeded:
                raise
            except Exception as err:                    # noqa: BLE001 -- one job's trouble never stops the rest
                print("quickbooks link: %s not looked for: %s" % (jid, err))
    finally:
        ref.set({realm: {"looked": looked}}, merge=True)
    return done


def _job_customer(db, j):
    """The QuickBooks customer a job is for: the one it is tied to in
    Customers (customerId -- its QuickBooks id, or the customer record's
    qbCustomerId), else the one of exactly the same name, or None. A bid
    named by a first name only is a customer QuickBooks knows by the whole
    name: the name alone never found them."""
    cid = str(j.get("customerId") or "").strip()
    if cid:
        qid = ""
        try:
            snap = db.collection("customers").document(cid).get()
            if snap.exists:
                qid = str((snap.to_dict() or {}).get("qbCustomerId") or "")
        except Exception as err:                        # noqa: BLE001 -- the id itself, or the name, is tried
            print("quickbooks link: customer record %s not read: %s" % (cid, err))
        qid = qid or (cid if cid.isdigit() else "")
        if qid:
            cust = _query_one("Customer", "Id = '%s'" % _quote(qid))
            if cust:
                return cust
    name = " ".join(str(j.get("customerName") or "").split())
    if not name:
        return None
    cust = _query_one("Customer", "DisplayName = '%s'" % _quote(name))
    return cust if cust and _norm_name(cust.get("DisplayName")) == _norm_name(name) else None


def _bid_estimate(j, pool, now):
    """The one estimate in `pool` made for a bid that names none by number:
    still waiting for an answer, and dated no earlier than a few days before
    the bid (BID_EST_BEFORE; a bid with no date: within BID_EST_WITHIN) -- an
    old unanswered estimate of the same customer is other work. More than one
    (or none) is not certain: left alone."""
    try:
        quoted = datetime.date.fromisoformat(str(j.get("quoteDate") or "")[:10])
        start, end = quoted - BID_EST_BEFORE, quoted + BID_EST_AFTER
    except ValueError:
        start, end = (now - BID_EST_WITHIN).date(), None
    def dated(e):
        try:
            d = datetime.date.fromisoformat(str(e.get("TxnDate") or "")[:10])
        except ValueError:
            return False
        return d >= start and (end is None or d <= end)
    pick = [e for e in pool if (e.get("TxnStatus") or "Pending") == "Pending" and dated(e)]
    return pick[0] if len(pick) == 1 else None


def _snow_bid(j):
    """Whether a bid is for snow: its estimate says so, else every service
    on it is snow work."""
    est = j.get("estimate") if isinstance(j.get("estimate"), dict) else {}
    if est.get("snowBid") is not None:
        return bool(est.get("snowBid"))
    svc = [str(x) for x in (j.get("serviceTypes") or []) if str(x).strip()]
    return bool(svc) and all(re.search(r"(?i)snow|salt|plow", x) for x in svc)


def _same_customer(a, b):
    ca, cb = str(a.get("customerId") or ""), str(b.get("customerId") or "")
    if ca and cb:
        return ca == cb
    na, nb = _norm_name(a.get("customerName")), _norm_name(b.get("customerName"))
    return bool(na) and na == nb


def _guessable(jid, j, everyone):
    """Whether a bid that names no estimate may be given one by its date:
    only when it is the customer's ONE open bid with no estimate and no
    number. With two (a repeat customer, a second bid started from their
    first), the one estimate dated after them could be either's -- it went
    to whichever was looked at first."""
    for oid, o in everyone.items():
        if oid == jid or o.get("deletedAt") or o.get("removeWhy") or not _is_open_bid(o):
            continue
        if (o.get("qbEstimate") or {}).get("id") or re.search(r"\d{3,7}", str(o.get("estimateNumber") or "")):
            continue
        if _same_customer(o, j):
            return False
    return True


def _link_hand_job(db, jid, j, used, finished, everyone=None):
    """link_hand_jobs for one job. Returns 1 when it was joined, else 0."""
    everyone = everyone if everyone is not None else {jid: j}
    cust = _job_customer(db, j)
    if not cust:
        return 0
    theirs = _query("Estimate", "CustomerRef = '%s'" % _quote(cust["Id"]))
    # Not one already on a job -- nor a copy of one that is (the same
    # estimate sent again to be e-signed): that work has its job.
    held = [_lines_sig(x) + [round(_amount(x.get("TotalAmt")), 2)] for x in theirs if str(x.get("Id")) in used]
    pool = [x for x in theirs if str(x.get("Id")) not in used
            and _lines_sig(x) + [round(_amount(x.get("TotalAmt")), 2)] not in held]
    nums = set(re.findall(r"\d{3,7}", str(j.get("estimateNumber") or "")))
    pick = [e for e in pool if _number(e.get("DocNumber")) in nums]
    bid = _is_open_bid(j)
    if bid:
        # A bid: the estimate it names by number -- or, naming none, the
        # one made for it (_bid_estimate). Never by price: a bid's price is
        # still moving. One naming a number QuickBooks does not have is left
        # alone rather than guessed.
        if len(pick) != 1 and not nums:
            # By its date only when nothing else could be meant: no other
            # open bid of theirs that could be it, an estimate no other job
            # names by number, and snow with snow (a snow contract's estimate
            # once booked the landscaping bid and made no Snow account).
            if not _guessable(jid, j, everyone):
                return 0
            named = {n for oid, o in everyone.items() if oid != jid
                     for n in re.findall(r"\d{3,7}", str(o.get("estimateNumber") or ""))}
            ends = _end_names()
            snow = _snow_bid(j)
            fits = [e for e in pool if _number(e.get("DocNumber")) not in named
                    and (_snow_lines(e, ends) is not None) == snow]
            one = _bid_estimate(j, fits, _now())
            pick = [one] if one else []
    elif len(pick) != 1 and not finished(j):
        price = _job_price(j)
        pick = [e for e in pool if _sold(e) and price is not None and abs(_amount(e.get("TotalAmt")) - price) < 0.005]
    if len(pick) != 1:
        return 0
    e = pick[0]
    stamp = _stamp()
    rec = _estimate_record(e, cust["Id"])
    rec["linked"] = True
    patch = {"qbEstimate": rec, "lastModified": stamp}
    if bid:
        # Already emailed from QuickBooks: the bid moves to Sent, dated when
        # it went, as one joined from the start does (_emailed_patch -- the
        # job has no estimate record yet, so this is the first time).
        patch.update({k: v for k, v in _emailed_patch(j, e, stamp).items() if k in ("bidStage", "bidStageAt")})
    if not str(j.get("estimateNumber") or "").strip() and e.get("DocNumber"):
        patch["estimateNumber"] = str(e["DocNumber"])
    # Its invoice too, so what is still owed shows on the job.
    inv_id = next((str(t.get("TxnId")) for t in e.get("LinkedTxn") or [] if (t or {}).get("TxnType") == "Invoice"), None)
    if inv_id and not (j.get("qbInvoiceRef") or {}).get("id"):
        try:
            inv = _query_one("Invoice", "Id = '%s'" % _quote(inv_id))
            if inv:
                patch["qbInvoiceRef"] = _invoice_record(inv)
        except ReconnectNeeded:
            raise
        except Exception as err:                    # noqa: BLE001 -- the estimate is joined all the same
            print("quickbooks link: invoice %s not read: %s" % (inv_id, err))
    # Each field written whole: merged, a bid whose last estimate was deleted
    # in QuickBooks kept that `deleted` note (and a snowBid) beside the new one.
    db.collection("jobs").document(jid).set(patch, merge=list(patch.keys()))
    j["qbEstimate"] = rec           # so fill_imported reads it in this same sweep
    used.add(str(e.get("Id")))
    return 1


def copy_invoices(jobs):
    """A job whose estimate was sent a second time only to be e-signed: the
    first copy is often the one the deposit invoice was made from (Oct 2026),
    so the job takes that invoice -- what is still owed shows on it, and the
    hourly look follows its payments. Looked for once a day per job with no
    invoice; only a single copy with the same lines and total counts."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    now = _now()
    realm = (_load_tokens() or {}).get("realmId") or "none"
    db = _db()
    ref = db.collection("integrations").document("quickbooksImport")
    snap = ref.get()
    state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
    looked = {k: v for k, v in (state.get("invLooked") or {}).items() if k in jobs}
    want = []
    for jid, j in jobs.items():
        q = j.get("qbEstimate") or {}
        if not (q.get("linked") and q.get("id") and q.get("env") == env) or (j.get("qbInvoiceRef") or {}).get("id") \
                or j.get("removeWhy") or str(j.get("jobStatus") or "") == "quoting":
            continue
        t = _parse_time(looked.get(jid))
        if t and now - t < LOOK_AGAIN:
            continue
        want.append(jid)
        if len(want) >= HAND_MAX:
            break
    # Marked before each is asked about and saved however the run ends (as
    # link_hand_jobs): one refused question never holds up the rest.
    done = 0
    try:
        for jid in want:
            looked[jid] = now.isoformat()
            try:
                done += _copy_invoice(db, jid, jobs[jid]["qbEstimate"])
            except ReconnectNeeded:
                raise
            except Exception as err:                    # noqa: BLE001 -- one job's trouble never stops the rest
                print("quickbooks copies: %s not looked at: %s" % (jid, err))
    finally:
        ref.set({realm: {"invLooked": looked}}, merge=True)
    return done


def _copy_invoice(db, jid, q):
    """copy_invoices for one job (q: its qbEstimate). Returns 1 when it was
    given an invoice, else 0."""
    mine = _query_one("Estimate", "Id = '%s'" % _quote(q["id"]))
    cid = (mine or {}).get("CustomerRef", {}).get("value")
    if not mine or not cid:
        return 0
    sig = _lines_sig(mine) + [round(_amount(mine.get("TotalAmt")), 2)]
    copies = [x for x in _query("Estimate", "CustomerRef = '%s'" % _quote(cid))
              if str(x.get("Id")) != str(q["id"]) and _lines_sig(x) + [round(_amount(x.get("TotalAmt")), 2)] == sig
              and any((t or {}).get("TxnType") == "Invoice" for t in x.get("LinkedTxn") or [])]
    if len(copies) != 1:
        return 0
    inv_id = next(str(t.get("TxnId")) for t in copies[0]["LinkedTxn"] if (t or {}).get("TxnType") == "Invoice")
    inv = _query_one("Invoice", "Id = '%s'" % _quote(inv_id))
    if not inv:
        return 0
    stamp = _stamp()
    db.collection("jobs").document(jid).set({"qbInvoiceRef": _invoice_record(inv), "lastModified": stamp}, merge=True)
    return 1


FILL_MAX = 25               # jobs filled in one sweep
FILL_TRIES = 3              # looks at a job whose estimate/invoice can't be had, before it is left alone
# What a job's estimate already holds that a fill from QuickBooks keeps:
# the site-visit notes, a conversation, what was sent.
EST_KEEP = ("notes", "chat", "questions", "flags", "sent", "site", "payments", "customerType")


def _job_estimate(have, doc, end_names, stamp, invoice_id=None):
    """A QuickBooks estimate -- or invoice (invoice_id) -- as a job's estimate
    (_hub_estimate), keeping what the job's estimate already had besides its
    lines (EST_KEEP). Every fill goes through here, and so does a refill
    (keep_qb_words), so they cannot differ."""
    est, words = _hub_estimate(doc, end_names, stamp)
    for k in EST_KEEP:
        if have.get(k):
            est[k] = have[k]
    if invoice_id:
        # Where it came from: the invoice, not an estimate.
        est["fromQb"] = {"invoiceId": invoice_id, "docNumber": str(doc.get("DocNumber") or ""), "kind": "invoice",
                         "materialsCents": est["fromQb"]["materialsCents"], "taxCents": est["fromQb"]["taxCents"],
                         "totalCents": _cents(doc.get("TotalAmt")), "at": stamp}
    return est, words


def _words_under(old, head, words):
    """A job's notes with the words of what it was filled from that are no
    line of work or material -- a line of work written among the materials,
    say -- under the notes he already has (never over them), once (head).
    None when there is nothing to add."""
    old = str(old or "").strip()
    if not words or head in old:
        return None
    return (((old + "\n\n") if old else "") + "\n".join([head] + words))[:NOTES_MAX]


def _fill_from_invoices(db, want_inv, docs, end_names, invoices, failed):
    """fill_imported's part for jobs tied to an invoice (see there): the
    estimate built from the invoice's lines when the job's own estimate is
    empty -- work he built in Job Hub is never replaced -- and the job marked
    looked at either way (qbFilled.invoiceId), so it is read once. A job
    whose fill went wrong is added to `failed`."""
    done = 0
    for jid, iid in want_inv.items():
        j, inv = docs.get(jid), invoices.get(iid)
        if j is None or inv is None:
            continue                    # gone, or QuickBooks did not answer: next hour
        try:
            done += _fill_one_invoice(db, jid, j, iid, inv, end_names)
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- one job's trouble never stops the rest
            print("quickbooks fill: %s not filled from invoice %s: %s" % (jid, iid, err))
            failed.add(jid)
    return done


def _fill_one_invoice(db, jid, j, iid, inv, end_names):
    """_fill_from_invoices for one job. Returns 1 (it is always marked)."""
    stamp = _stamp()
    patch = {"qbFilled": dict(j.get("qbFilled") or {}, invoiceId=iid, at=stamp), "lastModified": stamp}
    have = j.get("estimate") or {}
    if not (have.get("work") or have.get("materials")):
        est, words = _job_estimate(have, inv, end_names, stamp, invoice_id=iid)
        patch["estimate"] = est
        notes = _words_under(j.get("notes"), "From QuickBooks invoice #%s:" % (inv.get("DocNumber") or iid), words)
        if notes is not None:
            patch["notes"] = notes
        if not str(j.get("crewWhat") or "").strip():
            board = db.collection("jobBoard").document(jid)
            if board.get().exists:
                board.set({"what": _what(est), "updatedAt": stamp}, merge=True)
    db.collection("jobs").document(jid).set(patch, merge=True)
    return 1


def fill_imported(jobs):
    """Jobs joined to an estimate made in QuickBooks before the import read
    estimates in full -- brought in with their lines only as notes, or typed
    in by hand and linked by number -- get the estimate itself (_hub_estimate),
    once. A job whose estimate already has lines keeps it: that is his work
    in Job Hub. Notes still exactly as the first import wrote them become the
    short ones; an address that was only the customer's name (a free-form
    QuickBooks address) is read again. qbFilled marks it done."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    now = _now()
    realm = (_load_tokens() or {}).get("realmId") or "none"
    db = _db()
    ref = db.collection("integrations").document("quickbooksImport")
    snap = ref.get()
    state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
    # A job whose estimate (or invoice) QuickBooks no longer has -- deleted
    # there -- or whose fill goes wrong every time was asked for every hour,
    # for good, and took one of the FILL_MAX places each time: after
    # FILL_TRIES it is left alone (fillMisses), until it is joined to
    # another one.
    misses = {k: v for k, v in (state.get("fillMisses") or {}).items() if k in jobs and isinstance(v, dict)}
    def given_up(jid, src):
        m = misses.get(jid) or {}
        return m.get("src") == src and int(m.get("n") or 0) >= FILL_TRIES
    want, want_inv = {}, {}
    for jid, j in jobs.items():
        q = j.get("qbEstimate") or {}
        if q.get("linked") and q.get("id") and q.get("env") == env and not j.get("removeWhy") and \
                str((j.get("qbFilled") or {}).get("estimateId") or "") != str(q["id"]) and \
                not given_up(jid, "Estimate:%s" % q["id"]):
            want[jid] = str(q["id"])
        # A job tied to its QuickBooks INVOICE but no estimate -- typed in by
        # hand, its two estimates made into one invoice there -- is filled
        # from the invoice: every
        # line of work with its description, and the materials (Jonah, 15 Oct
        # 2026: "nothing from the descriptions of his services is in there").
        r = j.get("qbInvoiceRef") or {}
        if not q.get("linked") and r.get("id") and r.get("env") == env and not j.get("removeWhy") and \
                str((j.get("qbFilled") or {}).get("invoiceId") or "") != str(r["id"]) and \
                not given_up(jid, "Invoice:%s" % r["id"]):
            want_inv[jid] = str(r["id"])
        if len(want) + len(want_inv) >= FILL_MAX:
            break
    if not want and not want_inv:
        return 0
    refs = [db.collection("jobs").document(jid) for jid in list(want) + list(want_inv)]
    docs = {s.id: (s.to_dict() or {}) for s in db.get_all(refs) if s.exists}
    unasked_est, unasked_inv, failed = set(), set(), set()
    estimates = _by_ids("Estimate", set(want.values()), unasked_est) if want else {}
    invoices = _by_ids("Invoice", set(want_inv.values()), unasked_inv) if want_inv else {}
    end_names = _end_names()
    done = _fill_from_invoices(db, want_inv, docs, end_names, invoices, failed) if want_inv else 0
    for jid, eid in want.items():
        j = docs.get(jid)
        e = estimates.get(eid)
        if j is None or e is None:
            continue                    # gone, or QuickBooks did not answer: next hour
        try:
            done += _fill_one_estimate(db, jid, j, eid, e, end_names)
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- one job's trouble never stops the rest
            print("quickbooks fill: %s not filled from estimate %s: %s" % (jid, eid, err))
            failed.add(jid)
    # Misses counted: QuickBooks answered and had no such estimate or invoice,
    # or the fill went wrong. A question QuickBooks did not answer is no miss.
    changed = False
    for kind, wanted, got, unasked in (("Estimate", want, estimates, unasked_est),
                                       ("Invoice", want_inv, invoices, unasked_inv)):
        for jid, qid in wanted.items():
            if jid not in docs or qid in unasked or (qid in got and jid not in failed):
                continue
            src = "%s:%s" % (kind, qid)
            m = misses.get(jid) or {}
            n = (int(m.get("n") or 0) if m.get("src") == src else 0) + 1
            misses[jid] = {"src": src, "n": n, "at": now.isoformat()}
            changed = True
            if n >= FILL_TRIES:
                print("quickbooks fill: %s -- %s %s not to be had after %d tries; left alone"
                      % (jid, kind.lower(), qid, n))
    if changed:
        ref.set({realm: {"fillMisses": misses}}, merge=True)
    return done


def _fill_one_estimate(db, jid, j, eid, e, end_names):
    """fill_imported for one job and its QuickBooks estimate. Returns 1."""
    stamp = _stamp()
    patch = {"qbFilled": {"estimateId": eid, "at": stamp}, "lastModified": stamp}
    have = j.get("estimate") or {}
    if not (have.get("work") or have.get("materials")):
        # Anything already on the job's estimate (notes from the site
        # visit, a conversation) stays.
        est, words = _job_estimate(have, e, end_names, stamp)
        patch["estimate"] = est
        if str(j.get("notes") or "") == _lines_as_notes(e):
            patch["notes"] = _hub_notes(e, words)
        else:
            # A job typed in by hand and joined to the estimate keeps its
            # notes; the estimate's other words go under them, as for an
            # invoice -- they were lost (Oct 2026).
            notes = _words_under(j.get("notes"), "From QuickBooks estimate #%s:" % (e.get("DocNumber") or eid), words)
            if notes is not None:
                patch["notes"] = notes
        # The price the import set, before tax, now follows the estimate
        # as on any job (the same figure); one he typed stays his.
        if j.get("fromQuickBooks") and str(j.get("jobPrice") or "") == "%.2f" % _amount(e.get("TotalAmt")):
            price = (_cents(e.get("TotalAmt")) - est["fromQb"]["taxCents"]) / 100
            patch.update({"jobPrice": "%.2f" % price, "manualJobPrice": False, "baseJobPrice": price})
    name = str(j.get("customerName") or "")
    street = " ".join(str(j.get("address") or "").split())
    if j.get("fromQuickBooks") and (not street or street.lower() == " ".join(name.lower().split())):
        cust = None
        cid = (e.get("CustomerRef") or {}).get("value")
        if cid:
            try:
                cust = _query_one("Customer", "Id = '%s'" % _quote(cid))
            except ReconnectNeeded:
                raise
            except Exception as err:                # noqa: BLE001 -- the estimate's own address is tried
                print("quickbooks fill: customer %s not read: %s" % (cid, err))
        parts = _best_addr(e, cust, name)
        if parts["address"]:
            patch.update(parts)
    # The crew's clock list: the address read again, and what the job is.
    board_patch = {}
    if patch.get("address"):
        board_patch["address"] = ", ".join(s for s in (patch["address"], patch.get("city"), patch.get("state")) if s)
    if patch.get("estimate") and not str(j.get("crewWhat") or "").strip():
        board_patch["what"] = _what(patch["estimate"])
    if board_patch:
        board = db.collection("jobBoard").document(jid)
        if board.get().exists:
            board.set(dict(board_patch, updatedAt=stamp), merge=True)
    db.collection("jobs").document(jid).set(patch, merge=True)
    return 1


# ----------------------------------- the work, in QuickBooks' own words
#
# Jonah (16 Oct 2026, after asking many times): "when i say service
# descriptions i mean whats actually written on the qwuickbooks estimate" --
# for the guys to read. A job made from a QuickBooks estimate (or filled from
# its invoice) carries each line's Description as that line's scope, and the
# crew's page shows it (crewjobs.js). Filling it once was not enough: a fill
# is marked done (qbFilled), and a device holding the job -- open with typing
# in it, or a copy it thought newer -- saved its own estimate over the filled
# one, empty, and nothing ever filled it again (one job's, 15 Oct).
# Nor did a description changed in QuickBooks after the job came in ever
# reach it. So every hour each such job is held up against QuickBooks:
#  - its estimate gone empty -> filled again, as the first time;
#  - a line whose words are not QuickBooks' -> QuickBooks' words put back
#    (the Job tab shows them read-only for that reason: Job Hub cannot change
#    an estimate made in QuickBooks; notes for the crew go in "Notes for the
#    crew", which this never touches).
# A line is matched by its id (ewqb<line><estimate>), or -- an estimate sent
# again as a copy to be e-signed has new ids -- by its QuickBooks product when
# only one line on each side has it. Nothing else on the job is changed: not
# a price, not a line he took off. Jobs made in Job Hub are not looked at --
# their words went to QuickBooks from here.
WORDS_MAX = 40              # jobs held up against QuickBooks in one sweep
# Taken in turn, the one looked at longest ago first (wordsLooked, on
# integrations/quickbooksImport.<realm>): always the first 40 in id order left
# every job after them never looked at once there were more than 40. A
# finished job's words matter less and change less: once a day is enough.


def _words_source(j, env):
    """("Estimate"|"Invoice", id) whose words a job's lines are, or None.
    The invoice first: a job filled from it, or one that took it
    (take_invoice), has its lines from there even when it is joined to an
    estimate too -- the estimate's words would undo a change order's."""
    q, r, f = j.get("qbEstimate") or {}, j.get("qbInvoiceRef") or {}, j.get("qbFilled") or {}
    if r.get("id") and r.get("env") == env and str(f.get("invoiceId") or "") == str(r["id"]):
        return "Invoice", str(r["id"])
    if q.get("linked") and q.get("id") and q.get("env") == env and str(f.get("estimateId") or "") == str(q["id"]):
        return "Estimate", str(q["id"])
    return None


def _same_words(a, b):
    return str(a or "").strip() == str(b or "").strip()


def _item_key(w):
    return " ".join(str(w.get("qbItem") or "").lower().split())


def _words_key(s):
    """Words to compare, whatever their capitals and punctuation."""
    return " ".join(re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).split())


def _title_key(w):
    return _words_key(PRICED_AS.sub("", str(w.get("title") or "")))


def _line_pairs(work, qb_work, named=None):
    """Which of a job's lines each of QuickBooks' lines is: [(line, its
    QuickBooks line)], only the sure ones. By id -- or the QuickBooks line it
    was given last time (qbLine), or the estimate line an invoice line was
    made from (`named`: invoice line's id -> estimate line's) -- then the same
    product with the same words, then the only line left of its product, then
    the only one left of its title. Two lines of one product, as a job often
    has, are told apart that way: each one found leaves the other alone."""
    used, done, pairs = set(), set(), []

    def pair(w, q):
        used.add(id(w))
        done.add(id(q))
        pairs.append((w, q))

    def lines():
        return [w for w in work if id(w) not in used]

    def theirs():
        return [q for q in qb_work if id(q) not in done]

    by_id = {}
    for w in work:
        for key in (w.get("qbLine"), w.get("id")):
            if key:
                by_id.setdefault(key, w)
    for q in qb_work:
        w = by_id.get(q["id"]) or by_id.get((named or {}).get(q["id"]))
        if w is not None and id(w) not in used:
            pair(w, q)
    for q in theirs():
        said = str(q.get("scope") or "").strip()
        same = [w for w in lines() if said and _item_key(q) and _item_key(w) == _item_key(q) and _same_words(w.get("scope"), said)]
        if same:
            pair(same[0], q)
    for key in (_item_key, _title_key):
        for q in theirs():
            k = key(q)
            here = [w for w in lines() if k and key(w) == k]
            there = [x for x in theirs() if key(x) == k]
            if len(here) == 1 and len(there) == 1:
                pair(here[0], q)
    return pairs


def _words_onto(work, qb_work):
    """`work` (the job's lines) with QuickBooks' words on each line that is
    one of QuickBooks' (qb_work, from _hub_estimate). Returns (lines, how many
    changed, titles of QuickBooks lines found nowhere on the job)."""
    work = [dict(w) for w in work or [] if isinstance(w, dict)]
    pairs = _line_pairs(work, qb_work)
    found = {id(q) for _w, q in pairs}
    missing = [q.get("title") or "Work" for q in qb_work if id(q) not in found]
    changed = 0
    for w, q in pairs:
        if not _same_words(w.get("scope"), q.get("scope")):
            w["scope"] = q.get("scope") or ""
            changed += 1
        if not str(w.get("title") or "").strip() and q.get("title"):
            w["title"] = q["title"]
            changed += 1
    return work, changed, missing


def keep_qb_words(jobs):
    """Every job made from QuickBooks (not quoting, not taken off) held up
    against its estimate or invoice there: see above. Returns how many jobs
    were changed."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    now = _now()
    realm = (_load_tokens() or {}).get("realmId") or "none"
    db = _db()
    ref = db.collection("integrations").document("quickbooksImport")
    snap = ref.get()
    state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
    looked = {k: v for k, v in (state.get("wordsLooked") or {}).items() if k in jobs}
    cands = []
    for jid, j in jobs.items():
        if j.get("removeWhy") or j.get("deletedAt") or str(j.get("jobStatus") or "") == "quoting":
            continue
        # Its words' source, and its invoice -- whatever made the job: the
        # change orders on an invoice are every job's (_invoice_for).
        src, inv = _words_source(j, env), _invoice_of(j, env)
        if not src and not inv:
            continue
        t = _parse_time(looked.get(jid))
        if t and str(j.get("jobStatus") or "") == "complete" and now - t < LOOK_AGAIN:
            continue
        cands.append((t.isoformat() if t else "", jid, src, inv))
    # Never looked at first, then the one looked at longest ago.
    want = {jid: (src, inv) for _t, jid, src, inv in sorted(cands)[:WORDS_MAX]}
    if not want:
        return 0
    docs = {s.id: (s.to_dict() or {}) for s in db.get_all([db.collection("jobs").document(jid) for jid in want]) if s.exists}
    qb_docs, unasked = {}, set()
    for kind in ("Estimate", "Invoice"):
        ids = {src[1] for src, _inv in want.values() if src and src[0] == kind}
        if kind == "Invoice":
            ids |= {inv for _src, inv in want.values() if inv}
        if ids:
            missed = set()
            qb_docs.update({(kind, i): d for i, d in _by_ids(kind, ids, missed).items()})
            unasked.update((kind, i) for i in missed)
    # Every job QuickBooks answered for has had its look -- one whose
    # estimate is gone there too, or it would be first in line every hour.
    stamp_looked = now.isoformat()
    for jid, (src, inv) in want.items():
        if (not src or src not in unasked) and (not inv or ("Invoice", inv) not in unasked):
            looked[jid] = stamp_looked
    ref.set({realm: {"wordsLooked": looked}}, merge=True)
    end_names = _end_names()
    done = 0
    for jid, (src, inv) in want.items():
        j = docs.get(jid)
        if j is None:
            continue                    # gone
        try:
            doc = qb_docs.get(src) if src else None
            if doc is not None:         # else QuickBooks did not answer: next hour
                done += _words_for(db, jid, j, src[0], src[1], doc, env, end_names)
            doc = qb_docs.get(("Invoice", inv)) if inv else None
            if doc is not None:
                done += _invoice_for(db, jid, j, doc)
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- one job's trouble never stops the rest
            print("quickbooks words: %s not checked: %s" % (jid, err))
    return done


def _invoice_of(j, env):
    """The id of a job's QuickBooks invoice in this company, or None."""
    r = j.get("qbInvoiceRef") or {}
    return str(r["id"]) if r.get("id") and r.get("env") == env else None


def _invoice_for(db, jid, j, inv):
    """keep_qb_words' look at a job's invoice: its record brought up to date
    -- what it comes to before tax, the change orders on it -- and the
    job's price with them (_price_follows). The balance stays as the job has
    it: the sweep tells a payment by the balance moving. 1 when the job was
    changed."""
    old = j.get("qbInvoiceRef") or {}
    if j.get("deletedAt") or j.get("removeWhy") or str(old.get("id") or "") != str(inv.get("Id")):
        return 0
    rec = dict(_invoice_record(inv), balance=old.get("balance"))
    same = all(rec.get(k) == old.get(k) for k in ("total", "subtotal", "changes", "docNumber", "dueDate", "emailStatus"))
    follow = _price_follows(j, rec)
    if same and not follow:
        return 0
    patch = dict(follow, lastModified=_stamp())
    if not same:
        patch["qbInvoiceRef"] = rec
    if "jobPrice" in follow:
        print("quickbooks invoice: %s: price %s -> %s (change orders on invoice %s)"
              % (jid, j.get("jobPrice"), follow["jobPrice"], inv.get("DocNumber") or inv.get("Id")))
    db.collection("jobs").document(jid).set(patch, merge=True)
    return 1


def _words_for(db, jid, j, kind, qid, doc, env, end_names):
    """keep_qb_words for one job: 1 when it was changed, else 0."""
    # Fresh from the database: the sweep's own list may be a moment old.
    if j.get("deletedAt") or j.get("removeWhy") or _words_source(j, env) != (kind, qid):
        return 0
    have = j.get("estimate") or {}
    stamp = _stamp()
    if not (have.get("work") or have.get("materials")):
        # Filled once, then saved over empty by a device: filled again.
        est, _words = _job_estimate(have, doc, end_names, stamp, invoice_id=qid if kind == "Invoice" else None)
        if not est["work"] and not est["materials"]:
            return 0
        patch = {"estimate": est, "lastModified": stamp}
        print("quickbooks words: %s's estimate was empty -- filled again from %s %s" % (jid, kind.lower(), qid))
    else:
        # Only an estimate that came from QuickBooks is QuickBooks' words;
        # one he built here (and then joined to an estimate) is his.
        if not have.get("fromQb"):
            return 0
        if kind == "Estimate" and _estimate_moved(j, have, doc, env):
            return _take_estimate(db, jid, j, have, doc, end_names, stamp)
        qb_est, _words = _hub_estimate(doc, end_names, stamp)
        work, changed, missing = _words_onto(have.get("work"), qb_est["work"])
        if missing:
            print("quickbooks words: %s: QuickBooks %s %s has lines not on the job: %s"
                  % (jid, kind.lower(), qid, "; ".join(missing)[:300]))
        if not changed:
            return 0
        # The estimate as it is, only the lines' words changed.
        est = dict(have, work=work)
        patch = {"estimate": est, "lastModified": stamp}
        print("quickbooks words: %s: %d line(s) given QuickBooks' words" % (jid, changed))
    db.collection("jobs").document(jid).set(patch, merge=True)
    return 1


# ---------------------------------------- the job follows a changed estimate
#
# Jonah (4 Nov 2026): "[a customer's] job has an updated total in quickbooks
# update it." He took a line off an estimate already accepted; only the words
# were followed, so the job went on showing the old lines and price until the
# invoice. An estimate changed in QuickBooks is what the customer agreed to
# (a job follows QuickBooks, never the other way), so a job made from one takes
# it when its total moves: its lines as QuickBooks has them, each keeping what
# was put on it here (_lines_kept), and the price with them. The materials
# list stays: what has been ordered hangs on it, and QuickBooks' figures for
# them come along in fromQb. Once there is an invoice the invoice is the price
# (take_invoice), a price typed by hand stands, and "Price it by my rules
# instead" leaves the estimate his.


def _estimate_moved(j, have, e, env):
    """Whether a job's estimate made from QuickBooks is behind it (above)."""
    fq = have.get("fromQb") or {}
    if str(fq.get("estimateId") or "") != str(e.get("Id")) or fq.get("kind") == "invoice" or fq.get("reprice"):
        return False
    if _invoice_of(j, env) or not isinstance(fq.get("totalCents"), (int, float)):
        return False
    return _cents(e.get("TotalAmt")) != int(fq["totalCents"])


def _take_estimate(db, jid, j, have, e, end_names, stamp):
    """A job made from an estimate given it again as it is now. Returns 1."""
    est, _words = _job_estimate(have, e, end_names, stamp)
    if not est["work"] and not est["materials"]:
        return 0
    est, gone = _lines_kept(have, est, None)
    fq = est["fromQb"]
    price = round((fq["totalCents"] - fq["taxCents"]) / 100, 2)
    patch = {"estimate": est, "lastModified": stamp,
             "qbEstimate": dict(j.get("qbEstimate") or {}, **_estimate_record(e)),
             "qbFilled": dict(j.get("qbFilled") or {}, estimateId=str(e.get("Id")), at=stamp)}
    if not j.get("manualJobPrice"):
        # jobPrice is the whole job, the add-ons typed on it included.
        patch.update(jobPrice="%.2f" % round(price + _typed_add_ons(j), 2), baseJobPrice=price)
    # Each part written whole, as _save_take: merged, the old fromQb would stay.
    db.collection("jobs").document(jid).set(patch, merge=list(patch.keys()))
    if not str(j.get("crewWhat") or "").strip():
        board = db.collection("jobBoard").document(jid)
        if board.get().exists:
            board.set({"what": _what(est), "updatedAt": stamp}, merge=True)
    print("quickbooks words: %s took estimate %s as changed: price %s -> %s, %d line(s), gone: %s"
          % (jid, e.get("DocNumber") or e.get("Id"), j.get("jobPrice"), patch.get("jobPrice", "left"),
             len(est["work"]), "; ".join(gone)[:200] or "none"))
    return 1


# ----------------------------------------------- the job takes its invoice
#
# Jonah (3 Nov 2026): "wen final invoice is sent from quickbooks job hub pulls
# its current info to update the info in job hub since i do change orders on
# quickbooks right now." Each time the invoice is emailed -- the final one
# included -- the job takes it as it is: its price is the invoice before tax
# and late fees (the same subtotal as _invoice_record), and its lines and
# their words come from the invoice's lines. That catches what _price_follows
# cannot see: a line changed or taken off, an invoice typed by hand. Job Hub
# never writes to QuickBooks to match the job: the invoice is the truth.
#  - An estimate made from QuickBooks, or a job with no work lines: filled
#    again from the invoice (_job_estimate). Each line keeps what was put on
#    it here (_carried_work) -- crew-days, the crew's note, its id, which the
#    crew's ticks hang on -- and the materials and what they cost stay as they
#    are. qbFilled then names the invoice, so keep_qb_words follows it. Added
#    lines are work lines now, so they are no longer change orders too.
#  - An estimate built in Job Hub keeps its lines, crew-days, materials, costs
#    and what was sent, but for the words of a line that surely is one of the
#    invoice's. Added lines stay change orders, counted once (qbChangesIn).
#  - Add-ons typed on the job stay listed as his record. They are inside the
#    price now, so nothing is counted twice: baseJobPrice is the rest.
# Only a job truly tied to its invoice takes it by itself: never one tied by a
# guess at the name (jobBy 'name'), never one taken off or in Recently deleted,
# and each email once (qbInvoiceTaken.emailAt). A price typed by hand after
# that stands until the next email. "Make it the price" under the job's price
# takes it at once, whatever the dates (invoice_take).
TAKE_FROM = "2026-11-04T00:00:00+00:00"     # older emails went out before this: they change nothing
TAKEN_BY = "QuickBooks"
MATERIALS_SAID = re.compile(r"\s*Materials included: [^\n]*\s*$")     # estimate.js withIncludes
DOWN_PAYMENT = re.compile(r"\bdown\s*payment\b|\bdeposit\b", re.I)


def _lines_from_estimate(inv):
    """{invoice line's work id: the work id of the estimate line it was made
    from}, where the invoice's lines say so -- the job's lines have the
    estimate's ids until it first takes the invoice."""
    out = {}
    for n, ln in enumerate(_flat_lines(inv.get("Line")), 1):
        for t in ln.get("LinkedTxn") or []:
            if t.get("TxnType") == "Estimate" and t.get("TxnId") and t.get("TxnLineId"):
                out[_work_id(inv, ln, n)] = _work_id({"Id": t["TxnId"]}, {"Id": t["TxnLineId"]}, n)
    return out


def _carried_work(work, qb_work, named):
    """The invoice's lines (qb_work) as the job's: each keeps everything the
    job had on its line -- crew-days, the crew's note, a sub, its id -- with
    QuickBooks' part (price, title, words, product) from the invoice. A line
    here that is not on the invoice has been taken off there. Returns (lines,
    titles of those taken off)."""
    old = [w for w in work or [] if isinstance(w, dict)]
    of = {id(q): w for w, q in _line_pairs(old, qb_work, named)}
    kept = {id(w) for w in of.values()}
    ids = {w.get("id") for w in of.values()}
    out = []
    for q in qb_work:
        w = of.get(id(q))
        if w is None:
            line = dict(q)
            while line["id"] in ids:            # an id made from two numbers run together
                line["id"] += "x"
            ids.add(line["id"])
        else:
            line = dict(w, **q)
            line["id"], line["qbLine"] = w.get("id") or q["id"], q["id"]
        out.append(line)
    return out, [str(w.get("title") or "Work") for w in old if id(w) not in kept]


def _invoice_estimate(have, inv, end_names, stamp, sub):
    """The job's estimate filled again from its invoice, keeping all it held
    besides the lines: (estimate, words that are no line, titles of lines
    taken off). None when the invoice has no lines to fill it from -- then the
    job's stay."""
    est, words = _job_estimate(have, inv, end_names, stamp, invoice_id=str(inv.get("Id")))
    if not est["work"] and (have.get("work") or not est["materials"]):
        return None
    est, gone = _lines_kept(have, est, _lines_from_estimate(inv))
    # What the customer pays for the work: QuickBooks' total can hold late fees.
    est["fromQb"]["totalCents"] = _cents(sub) + est["fromQb"]["taxCents"]
    return est, words, gone


def _lines_kept(have, est, named):
    """A fresh fill from QuickBooks (est) as the job's estimate: QuickBooks'
    lines, each with what the job had on it, and all the estimate held besides
    its lines. Returns (estimate, titles of lines taken off)."""
    work, gone = _carried_work(have.get("work"), est["work"], named)
    was, fq = have.get("fromQb") or {}, est["fromQb"]
    # Its materials are joined to Supplies already: not joined all over again.
    if have.get("materials"):
        fq.update({k: was[k] for k in ("linkedAt", "linkedV", "linked") if k in was})
    keep = {k: v for k, v in have.items() if k not in ("work", "materials", "fromQb") and v not in (None, "", [], {})}
    return dict(dict(est, **keep), work=work, materials=have.get("materials") or est["materials"], fromQb=fq), gone


def _under_heading(text, title, site=""):
    """A line's words without the heading Job Hub sends above them
    (_estimate_lines: the title in capitals, the job's address under the first
    one, a blank line, the scope) and without the "Materials included" it adds
    after them."""
    text = str(text or "").replace("\r\n", "\n").strip()
    first, _, rest = text.partition("\n")
    if _words_key(title) and _words_key(first) == _words_key(title):
        text = rest.strip()
        place, _, after = text.partition("\n\n")
        if site and _words_key(site) and "\n" not in place and _words_key(place).startswith(_words_key(site)):
            text = after.strip()
    return MATERIALS_SAID.sub("", text).strip()


def _scopes_onto(work, qb_work, site=""):
    """`work` (lines built in Job Hub) with the invoice's words on each line
    that surely is one of its lines -- told by the heading Job Hub sent, or the
    only line of a product it names. Returns (lines, how many changed)."""
    work = [dict(w) for w in work or [] if isinstance(w, dict)]
    heads = [dict(q, title=str(q.get("scope") or "").strip().split("\n")[0]) for q in qb_work]
    changed = 0
    for w, q in _line_pairs(work, heads):
        words = _under_heading(q.get("scope"), w.get("title"), site)
        if words and not _same_words(words, _under_heading(w.get("scope"), w.get("title"))):
            w["scope"] = words[:6000]
            changed += 1
    return work, changed


def _typed_add_ons(j):
    """What the add-ons typed on a job come to (app.js addOnsOf)."""
    return round(sum(_price_of(a.get(k)) or 0 for a in j.get("additionalCosts") or [] if isinstance(a, dict)
                     for k in ("materialCost", "laborCost")), 2)


def _only_deposit(inv):
    """An invoice for just the down payment (his 2025 way: a "Down Payment"
    line and nothing else): it bills part of the job, so it is not the job's
    price."""
    sold = [str((((ln.get("SalesItemLineDetail") or {}).get("ItemRef")) or {}).get("name") or "")
            for ln in _flat_lines(inv.get("Line")) if ln.get("DetailType") == "SalesItemLineDetail" and _cents(ln.get("Amount"))
            and not CHANGE_ROW.match(str(ln.get("Description") or "").strip())]
    return bool(sold) and all(DOWN_PAYMENT.search(n) for n in sold)


def take_invoice(job, inv, end_names, email_at="", by=TAKEN_BY):
    """One patch for `job` (the whole record) from its QuickBooks invoice as
    it is now, and what it did: (patch, {refilled, lines, gone}). None when the
    invoice comes to nothing or is only a down payment. Nothing is written
    here, and nothing ever goes back to QuickBooks."""
    rec = _invoice_record(inv)
    sub = rec.get("subtotal")
    if not isinstance(sub, (int, float)) or sub <= 0 or _only_deposit(inv):
        return None
    stamp = _stamp()
    iid = str(inv.get("Id"))
    old = job.get("qbInvoiceRef") or {}
    # Its balance stays as the job has it: the sweep tells a payment by the
    # balance moving (as _invoice_for).
    ref = dict(old, **rec)
    if "balance" in old:
        ref["balance"] = old["balance"]
    patch = {"qbInvoiceRef": ref, "lastModified": stamp}
    have = job.get("estimate") or {}
    filled = _invoice_estimate(have, inv, end_names, stamp, sub) if have.get("fromQb") or not have.get("work") else None
    said = {"refilled": bool(filled), "lines": 0, "gone": []}
    changes_in = 0
    if filled:
        est, words, said["gone"] = filled
        said["lines"] = len(est["work"])
        # keep_qb_words follows the invoice from now on (_words_source). Its
        # added lines are work lines now: as change orders too they would show
        # twice, on the crew's page and in the add-ons.
        patch.update(estimate=est, qbFilled=dict(job.get("qbFilled") or {}, invoiceId=iid, at=stamp),
                     qbChangesIn=0, qbChangesOff=True)
        fresh = [w for w in words if w not in str(job.get("notes") or "")]
        notes = _words_under(job.get("notes"), "From QuickBooks invoice #%s:" % (inv.get("DocNumber") or iid), fresh)
        if notes is not None:
            patch["notes"] = notes
    else:
        qb_est, _words = _hub_estimate(inv, end_names, stamp)
        work, said["lines"] = _scopes_onto(have.get("work"), qb_est["work"], job.get("address"))
        if said["lines"]:
            patch["estimate"] = dict(have, work=work)
        # Change orders put in by hand stay out for good (_price_follows).
        if not job.get("qbChangesOff"):
            changes_in = sum(int(c.get("cents") or 0) for c in rec.get("changes") or [] if isinstance(c, dict))
            patch["qbChangesIn"] = changes_in
    # jobPrice is the total, add-ons in it; base + add-ons (app.js) must come
    # to the invoice's figure. By hand as far as the form goes (manualJobPrice):
    # its price no longer follows the estimate's lines, and typing one still
    # works until the next email.
    patch.update(jobPrice="%.2f" % sub, baseJobPrice=max(0, round(sub - _typed_add_ons(job) - changes_in / 100, 2)),
                 manualJobPrice=True,
                 qbInvoiceTaken={"id": iid, "docNumber": str(inv.get("DocNumber") or ""), "emailAt": email_at or "",
                                 "cents": _cents(sub), "at": stamp, "by": str(by or TAKEN_BY)[:100]})
    return patch, said


def _save_take(db, jid, job, inv, email_at, by, end_names):
    """take_invoice written to the job. Returns (patch, said), or None when
    there was nothing to take."""
    got = take_invoice(job, inv, end_names, email_at=email_at, by=by)
    if not got:
        return None
    patch, said = got
    # Each part written whole: merged, the estimate's old fromQb stayed under
    # the new one, and a line's price with it.
    db.collection("jobs").document(jid).set(patch, merge=list(patch.keys()))
    if said["refilled"] and not str(job.get("crewWhat") or "").strip():
        board = db.collection("jobBoard").document(jid)
        if board.get().exists:
            board.set({"what": _what(patch["estimate"]), "updatedAt": patch["lastModified"]}, merge=True)
    print("quickbooks invoice: %s took invoice %s: price %s -> %s, %s line(s)%s, %s line(s) gone"
          % (jid, inv.get("DocNumber") or inv.get("Id"), job.get("jobPrice"), patch["jobPrice"], said["lines"],
             " filled again" if said["refilled"] else " given new words", len(said["gone"])))
    return patch, said


def _newest_email(times):
    """The latest of some email times, as it is written, or None."""
    dated = [(t, s) for t, s in ((_when(s), s) for s in times if s) if t is not None]
    return max(dated, key=lambda x: x[0])[1] if dated else None


def _new_email(j, at):
    """Whether an email at `at` is one the job has not taken yet."""
    t, took = _when(at), _when((j.get("qbInvoiceTaken") or {}).get("emailAt"))
    return t is not None and t > _when(TAKE_FROM) and (took is None or t > took)


def _email_to_take(jobs, inv_id, rec):
    """sync_invoices: the time of an email this invoice's job has not taken
    yet, or None. A job tied by hand that holds a different invoice is left:
    which of the two is its price is his to say."""
    j = jobs.get(rec.get("jobId"))
    if not j or rec.get("jobBy") not in ("job", "hand") or j.get("removeWhy") or j.get("deletedAt"):
        return None
    if str((j.get("qbInvoiceRef") or {}).get("id") or "") != str(inv_id):
        return None
    at = _newest_email(rec.get("emails") or [])
    return at if at and _new_email(j, at) else None


def _emails_so_far(db, inv):
    """The newest email of this invoice that has gone out: what a job taking
    it now has taken, so the next look does not take it over a price typed
    after this."""
    doc = db.collection("invoices").document(str(inv.get("Id"))).get()
    sent = list(((doc.to_dict() or {}) if doc.exists else {}).get("emails") or [])
    sent.append((inv.get("DeliveryInfo") or {}).get("DeliveryTime"))
    return _newest_email(sent)


def _take_emailed(db, jobs, jid, inv, at, end_names):
    """One job taking the invoice just seen emailed, from the job as it is now
    (the sweep's list is a moment old, and holds only SWEEP_FIELDS). Returns
    1 when it did, and the list follows for the rest of the sweep."""
    snap = db.collection("jobs").document(jid).get()
    j = (snap.to_dict() or {}) if snap.exists else None
    if not j or j.get("deletedAt") or j.get("removeWhy") or not _new_email(j, at) \
            or str((j.get("qbInvoiceRef") or {}).get("id") or "") != str(inv.get("Id")):
        return 0
    got = _save_take(db, jid, j, inv, at, TAKEN_BY, end_names)
    if not got:
        return 0
    jobs[jid].update({k: v for k, v in got[0].items() if k in SWEEP_FIELDS})
    return 1


def invoice_take(body, who=""):
    """"Make it the price" under a job's price (app.js useInvoicePrice): the
    job takes its invoice now, whatever the dates. Read from QuickBooks,
    written to the job only. The emails already sent count as taken, so the
    next look does not take it over a price typed after this."""
    jid = str(body.get("jobId") or "").strip()
    if not jid:
        raise RuntimeError("Which job?")
    db = _db()
    snap = db.collection("jobs").document(jid).get()
    job = (snap.to_dict() or {}) if snap.exists else None
    if not job or job.get("deletedAt"):
        raise RuntimeError("No such job")
    if job.get("removeWhy"):
        raise RuntimeError("That job is marked to be taken off")
    r = job.get("qbInvoiceRef") or {}
    if not r.get("id"):
        raise RuntimeError("This job has no QuickBooks invoice")
    if r.get("env") != _env("QB_ENV", "sandbox"):
        return {"missing": True, "error": "That invoice is in the QuickBooks test company, not the one connected now"}
    iid = str(r["id"])
    inv = _query_one("Invoice", "Id = '%s'" % _quote(iid))
    if not inv:
        return {"missing": True, "error": "QuickBooks has no such invoice now"}
    got = _save_take(db, jid, job, inv, _emails_so_far(db, inv), who or "By hand", _end_names())
    if not got:
        return {"missing": True, "error": "That invoice has no work on it to take: it comes to nothing, or only a down payment"}
    patch, said = got
    return {"ok": True, "jobId": jid, "jobPrice": patch["jobPrice"], "docNumber": str(inv.get("DocNumber") or ""),
            "refilled": said["refilled"], "lines": said["lines"], "gone": said["gone"]}


# ------------------------------------------------ invoices and reminders
#
# Jonah (15 Oct 2026): "track invoices & when they were sent and when to send
# reminder invoices". Every unpaid invoice in QuickBooks -- made from a job
# here, a storm, or by hand there -- is kept in invoices/{QuickBooks id}: who,
# how much is still owed, its date and due date, every time it was emailed
# (QuickBooks keeps only the last, DeliveryInfo; each one seen is added), and
# whether the customer has opened it. When a reminder is due is the app's to
# work out from settings/invoiceReminders (invoices.js, digest.py), and a
# reminder is the invoice emailed again from QuickBooks (/qb/invoice-remind),
# with its pay link, as QuickBooks' own reminders are. An invoice paid off
# stays a month (paidAt), then goes.
INVOICES_KEEP_PAID = datetime.timedelta(days=30)
EMAILS_KEEP = 20


def _open_invoices():
    """Every invoice with money still owed, in pages."""
    out, start = [], 1
    while True:
        rows = _query("Invoice", "Balance > '0' startposition %d maxresults 200" % start)
        out += rows
        if len(rows) < 200:
            return out
        start += 200


def _when(s):
    try:
        t = datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)


def _add_email(emails, sent):
    """`emails` with one more send -- unless it is one already there (the
    same send, timed by QuickBooks and by Job Hub a moment apart)."""
    t = _when(sent)
    if not sent or t is None:
        return emails
    for e in emails:
        u = _when(e)
        if u is not None and abs((u - t).total_seconds()) < 900:
            return emails
    return sorted(emails + [sent], key=lambda e: _when(e) or t)[-EMAILS_KEEP:]


def _inv_doc(inv, have, job_id, job_by=None):
    """What invoices/{id} keeps of a QuickBooks invoice. `have`: what it kept
    before -- the times it was emailed are added to, never lost. A job picked
    by hand (invoices.js) is kept whatever the sweep would have said."""
    env = _env("QB_ENV", "sandbox")
    emails = _add_email(list(have.get("emails") or []),
                        ((inv.get("DeliveryInfo") or {}).get("DeliveryTime")) or "")
    bal, total = _amount(inv.get("Balance")), _amount(inv.get("TotalAmt"))
    rec = {
        "id": str(inv.get("Id")), "docNumber": str(inv.get("DocNumber") or ""),
        "customerId": str((inv.get("CustomerRef") or {}).get("value") or ""),
        "customerName": str((inv.get("CustomerRef") or {}).get("name") or "A customer"),
        "email": str(((inv.get("BillEmail") or {}).get("Address")) or ""),
        "total": total, "balance": bal, "open": bal > 0,
        "txnDate": str(inv.get("TxnDate") or ""), "dueDate": str(inv.get("DueDate") or ""),
        "emailStatus": str(inv.get("EmailStatus") or ""), "viewed": str(inv.get("EInvoiceStatus") or "") == "Viewed",
        "emails": emails, "env": env,
        "link": "%s/app/invoice?txnId=%s" % (QB_APP.get(env, QB_APP["sandbox"]), inv.get("Id")),
    }
    if have.get("jobBy") == "hand":
        rec["jobId"], rec["jobBy"] = have.get("jobId") or None, "hand"
    else:
        rec["jobId"], rec["jobBy"] = (job_id, job_by) if job_id else (None, None)
    if bal <= 0 and have.get("open", True):
        rec["paidAt"] = _now().isoformat()
    return rec


def _inv_changed(rec, have):
    keys = ("docNumber", "customerName", "email", "total", "balance", "open", "txnDate", "dueDate",
            "emailStatus", "viewed", "emails", "jobId", "jobBy", "payments", "paymentIds")
    return any(rec.get(k) != have.get(k) for k in keys)


def _payment_ids(inv):
    return sorted(str(t.get("TxnId")) for t in inv.get("LinkedTxn") or []
                  if t.get("TxnType") == "Payment" and t.get("TxnId"))


def _payments_on(inv_id, pays, names=None):
    """[{id, date, amount, method}] -- each QuickBooks payment's part paid on
    this invoice, oldest first. When the deposit came in is what tells the
    bill for the rest from the first one (invoices.js stateOf)."""
    out = []
    for pid, p in pays.items():
        amt = sum(_amount(ln.get("Amount")) for ln in p.get("Line") or []
                  if any(str(t.get("TxnId")) == str(inv_id) and t.get("TxnType") == "Invoice"
                         for t in ln.get("LinkedTxn") or []))
        # Only money that came in: a QuickBooks "payment" can also just apply
        # a credit memo to the invoice (a bad-debt write-off, 15 Oct 2026:
        # TotalAmt 0) -- that is no payment, and must never reach the job's
        # payments as one.
        if p.get("TotalAmt") is not None:
            amt = min(amt, _amount(p.get("TotalAmt")))
        if amt > 0:
            out.append({"id": pid, "date": str(p.get("TxnDate") or ""), "amount": round(amt, 2),
                        "method": (names or {}).get(str((p.get("PaymentMethodRef") or {}).get("value") or ""), "")})
    return sorted(out, key=lambda x: (x["date"], x["id"]))


def _name_jobs(jobs, env):
    """Customer name -> the one job of that name, for an invoice no job holds
    (made by hand in QuickBooks, for a job typed in by hand here) -- booked,
    under way or finished (the bill for the rest is on a finished one). Two
    jobs of one name, as a customer back for more work has: neither -- a
    wrong guess is worse than none, and the job can be picked by hand. A job
    marked to take off (removeWhy) or already holding an invoice is never a
    candidate."""
    seen = {}
    for jid, j in jobs.items():
        ref = j.get("qbInvoiceRef") or {}
        if j.get("removeWhy") or (ref.get("id") and ref.get("env") == env):
            continue
        if str(j.get("jobStatus") or "") not in ("booked", "inprogress", "active", "complete"):
            continue
        key = _norm_name(j.get("customerName"))
        if key:
            seen.setdefault(key, []).append(jid)
    return {k: v[0] for k, v in seen.items() if len(v) == 1}


# An invoice made from a job's own estimate is that job's invoice. Jonah turns
# an accepted estimate into an invoice in QuickBooks to take the deposit (15
# Oct 2026), and nothing gave the job that invoice: it was matched to the job
# by the customer's name only, and a name match never brings a payment onto
# the job (_sync_job_payments), so two jobs' deposits sat in QuickBooks and
# not on their jobs (11 Nov 2026). Now the hourly look ties such an invoice to
# the job for sure, and the job takes it, as one made with Make the invoice is.
def _estimates_of(inv):
    """The QuickBooks estimates an invoice was made from: named on the invoice
    and on its lines (an estimate turned into an invoice says so in both)."""
    ids = set()
    for t in list(inv.get("LinkedTxn") or []) + [t for ln in _flat_lines(inv.get("Line"))
                                                  for t in ln.get("LinkedTxn") or []]:
        if (t or {}).get("TxnType") == "Estimate" and t.get("TxnId"):
            ids.add(str(t["TxnId"]))
    return ids


def _estimate_jobs(jobs, env):
    """QuickBooks estimate id -> the one job here holding it (qbEstimate). An
    estimate two jobs hold (a duplicate not yet taken off) is neither's: that
    would be a guess, and a guess never moves money."""
    seen = {}
    for jid, j in jobs.items():
        q = j.get("qbEstimate") or {}
        if q.get("id") and q.get("env") == env and not j.get("removeWhy") and not j.get("deletedAt"):
            seen.setdefault(str(q["id"]), []).append(jid)
    return {k: v[0] for k, v in seen.items() if len(v) == 1}


def _held_invoice(j, env):
    """The invoice id a job holds in this company ('' for none)."""
    ref = j.get("qbInvoiceRef") or {}
    return str(ref.get("id") or "") if ref.get("env") == env else ""


def _from_estimate(inv, by_est, jobs, env):
    """The job whose own estimate this invoice was made from, when that job
    holds no other invoice (a second invoice from one estimate is left to be
    picked by hand). None when it names no estimate a job here holds, or the
    estimates it names are two jobs'."""
    found = {by_est[e] for e in _estimates_of(inv) if e in by_est}
    if len(found) != 1:
        return None
    jid = found.pop()
    held = _held_invoice(jobs[jid], env)
    return jid if not held or held == str(inv.get("Id")) else None


def _snow_invoice(inv, ends):
    """A storm's invoice -- snow, salt and labor lines only. Never a
    landscaping job's, whatever the name on it: a snow customer with a job
    here (a fall cleanup, say) would have every storm's bill guessed onto
    that job by the name."""
    return _snow_lines(inv, ends) is not None


# Once a week (Jonah, 11 Nov 2026: "add weekly routine to connect deposits to
# jobs"): the first sweep of each week from 7 am, Chicago -- Monday's, unless
# none ran that day (sweeps run 7 am to 7 pm every day). The hourly look reads only
# invoices with money owed, so one made from a job's estimate and paid in full
# before a look saw it open would never reach the job; this asks QuickBooks
# about every job with an accepted estimate and no invoice. Then a payment
# still on an invoice tied to a job by the customer's name alone (never moved
# onto the job) is told in one push, for him to say it is the right job.
DEPOSIT_WEEK_HOUR = 7


def _week_key(now):
    """This week where the business is ('2026-W46'), and the hour there."""
    try:
        from zoneinfo import ZoneInfo
        local = now.astimezone(ZoneInfo("America/Chicago"))
    except Exception:                                   # noqa: BLE001 -- no time zone data: UTC is near enough
        local = now
    y, w, _ = local.isocalendar()
    return "%d-W%02d" % (y, w), local.hour


def estimate_invoices(jobs, ran=None, now=None):
    """The week's run (see above): invoice ids for sync_invoices (`also`) --
    each the one invoice made from the estimate of a job that holds none.
    [] when it is not the week's run, or nothing was found. `ran` (a list)
    is given the week's key when this is the run, so the push follows
    (tell_guessed). Never raises but ReconnectNeeded: the hourly invoices
    look must go on whatever this does."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return []
    try:
        key, hour = _week_key(now or _now())
        if hour < DEPOSIT_WEEK_HOUR:
            return []
        realm = (_load_tokens() or {}).get("realmId") or "none"
        ref = _db().collection("integrations").document("quickbooksImport")
        snap = ref.get()
        state = (((snap.to_dict() or {}) if snap.exists else {}).get(realm)) or {}
        if state.get("depositWeek") == key:
            return []
        ask = {e: jid for e, jid in _estimate_jobs(jobs, env).items()
               if not _held_invoice(jobs[jid], env)
               and str(jobs[jid].get("jobStatus") or "") in ("booked", "inprogress", "active", "complete")}
        unasked = set()
        out = []
        for e in (_by_ids("Estimate", ask, unasked) if ask else {}).values():
            invs = sorted({str(t.get("TxnId")) for t in e.get("LinkedTxn") or []
                           if (t or {}).get("TxnType") == "Invoice" and t.get("TxnId")})
            if len(invs) == 1:
                out.append(invs[0])
        # Marked only after every estimate was asked about: a question
        # QuickBooks didn't answer leaves the week unmarked, so the next hour
        # asks again (what was found now is still read now).
        if not unasked:
            ref.set({realm: {"depositWeek": key}}, merge=True)
            if ran is not None:
                ran.append(key)
        return out
    except ReconnectNeeded:
        raise
    except Exception as err:                            # noqa: BLE001
        print("quickbooks deposits: the week's look at estimates' invoices failed:", err)
        return []


def tell_guessed():
    """The week's push: payments on invoices tied to a job by the customer's
    name alone. Those are never moved onto the job (a repeat customer's old
    invoice would take the new job's deposit), so they wait for him to say
    it is the right job on Money -> Owed to you. Returns how many."""
    db = _db()
    rows = []
    for s in db.collection("invoices").where("jobBy", "==", "name").stream():
        d = s.to_dict() or {}
        if d.get("deletedAt") or not d.get("jobId"):
            continue
        pays = [p for p in d.get("payments") or [] if _amount(p.get("amount")) > 0]
        if not pays:
            continue
        # Already on the job -- logged there and tied to QuickBooks' payment
        # (qbPaymentId) -- is no news, however the invoice was matched.
        snap = db.collection("jobs").document(str(d["jobId"])).get()
        on_job = {str(p.get("qbPaymentId")) for p in ((snap.to_dict() or {}) if snap.exists else {}).get("payments") or []
                  if isinstance(p, dict) and p.get("qbPaymentId")}
        if all(str(p.get("id")) in on_job for p in pays):
            continue
        paid = round(sum(_amount(p.get("amount")) for p in pays), 2)
        rows.append((str(d.get("customerName") or "A customer"), paid, str(d.get("docNumber") or "")))
    if not rows:
        return 0
    rows.sort(key=lambda r: -r[1])
    said = ", ".join("%s %s%s" % (n, _money_text(p), " (#%s)" % d if d else "") for n, p, d in rows[:3])
    if len(rows) > 3:
        said += " and %d more" % (len(rows) - 3)
    note = {"push": {"title": "💵 %d payment%s not on a job yet" % (len(rows), "" if len(rows) == 1 else "s"),
                     "body": said + ". Matched to a job by name only, so not added to it. "
                             "Tap ✓ Right job or pick the job in Money → Owed to you."}}
    import digest as dg
    for uid in [u.id for u in db.collection("users").where("role", "==", "owner").stream()]:
        try:
            dg.send_push(uid, note, tag="yd-deposits", ttl=20 * 3600, opens="invoices")
        except Exception as err:                        # noqa: BLE001 -- the list still shows them
            print("quickbooks deposits: push failed:", err)
    return len(rows)


def sync_invoices(jobs, also=None):
    """The invoices list brought up to date with QuickBooks. Returns news of
    payments on invoices no job here holds (a job's own invoice is told by the
    sweep above, so a payment is never told twice). `also`: invoice ids to
    read even though no money is owed on them and they are not on the list --
    ones made from a job's estimate and paid off before a look saw them open
    (estimate_invoices, the week's run)."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return []
    db = _db()
    col = db.collection("invoices")
    have = {s.id: (s.to_dict() or {}) for s in col.where("open", "==", True).stream()}
    # The job holding the invoice (its qbInvoiceRef) -- never one marked to
    # take off, which may hold a copy of the same invoice (a duplicate job).
    by_inv = {str((j.get("qbInvoiceRef") or {}).get("id")): jid for jid, j in jobs.items()
              if (j.get("qbInvoiceRef") or {}).get("id") and (j.get("qbInvoiceRef") or {}).get("env") == env
              and not j.get("removeWhy")}
    by_est = _estimate_jobs(jobs, env)
    by_name = _name_jobs(jobs, env)
    ends = _end_names()
    news = []
    now_open = {str(i.get("Id")): i for i in _open_invoices()}
    # Open here, gone from the open list there: paid off (or deleted).
    gone = [i for i in have if i not in now_open]
    extra = sorted({str(i) for i in also or [] if str(i or "").strip()} - set(now_open) - set(have))
    # Asked for by id: paid off, or deleted. One whose question failed is
    # neither -- it is left as it is until the next look, not marked deleted
    # (that would lose its paidAt, and its payments would never reach the job).
    unasked = set()
    closed = _by_ids("Invoice", gone + extra, unasked) if gone or extra else {}
    gone = [i for i in gone if i not in unasked]
    # One asked for only because a job's estimate named it: read when
    # QuickBooks answered with it, never marked deleted when it didn't.
    extra = [i for i in extra if i in closed]
    olds = {}
    for inv_id in list(now_open) + gone + extra:
        old = have.get(inv_id)
        if old is None:
            snap = col.document(inv_id).get()
            old = (snap.to_dict() or {}) if snap.exists else {}
        olds[inv_id] = old
    # The payments on each, asked for only when the list of them changed --
    # against every id seen last time (paymentIds), not just the ones kept: a
    # $0 credit-memo "payment" is never kept, and was asked for every hour.
    want, ids_of = {}, {}
    for inv_id, inv in list(now_open.items()) + list(closed.items()):
        ids = ids_of[inv_id] = _payment_ids(inv)
        seen = olds[inv_id].get("paymentIds")
        if seen is None:
            seen = sorted(str(p.get("id")) for p in olds[inv_id].get("payments") or [])
        if ids != sorted(str(i) for i in seen):
            want[inv_id] = ids
    pays = _by_ids("Payment", [i for ids in want.values() for i in ids]) if want else {}
    names = {}
    if pays:
        try:
            names = {str(m.get("Id")): str(m.get("Name") or "") for m in _query("PaymentMethod", "Active = true")}
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- the payments without their method
            print("quickbooks invoices: payment methods not read:", err)
    batch, n = db.batch(), 0
    takes = []                          # (job id, invoice, email time): see take_invoice
    for inv_id in list(now_open) + gone + extra:
        old = olds[inv_id]
        inv = now_open.get(inv_id) or closed.get(inv_id)
        if inv is None:                                 # deleted in QuickBooks
            batch.set(col.document(inv_id), {"open": False, "deletedAt": _now().isoformat()}, merge=True)
            n += 1
            continue
        mine = None
        if by_inv.get(inv_id):
            link = (by_inv[inv_id], "job")
        else:
            mine = _from_estimate(inv, by_est, jobs, env)
            if mine:
                link = (mine, "job")
            elif _snow_invoice(inv, ends):
                link = (None, None)
            else:
                nj = by_name.get(_norm_name((inv.get("CustomerRef") or {}).get("name")))
                link = (nj, "name") if nj else (None, None)
        rec = _inv_doc(inv, old, *link)
        # Tied to a job by hand on the Invoices list (Jonah, 15 Oct 2026:
        # a job typed in by hand), or made from the job's own estimate: the
        # invoice goes on that job too, when the job holds none, so its work
        # lines are filled from it (fill_imported) and what is owed shows on it.
        # A hand pick wins over the estimate (_inv_doc keeps it).
        hand = rec.get("jobId") if rec.get("jobBy") == "hand" else None
        if not hand and mine and rec.get("jobBy") == "job" and rec.get("jobId") == mine:
            hand = mine
        if hand and hand in jobs and not (jobs[hand].get("qbInvoiceRef") or {}).get("id") \
                and not jobs[hand].get("removeWhy"):
            db.collection("jobs").document(hand).set({"qbInvoiceRef": _invoice_record(inv), "lastModified": _stamp()},
                                                     merge=True)
            jobs[hand]["qbInvoiceRef"] = _invoice_record(inv)
        # Before the look at whether its record changed: a reminder has
        # already written its email there (invoice_remind).
        emailed = _email_to_take(jobs, inv_id, rec)
        if emailed:
            takes.append((rec["jobId"], inv, emailed))
        if inv_id in want:
            got = {i: pays[i] for i in want[inv_id] if i in pays}
            # A payment QuickBooks didn't answer for: keep what was known
            # (and ask again next time).
            if len(got) == len(want[inv_id]):
                rec["payments"], rec["paymentIds"] = _payments_on(inv_id, got, names), want[inv_id]
            else:
                rec["payments"] = list(old.get("payments") or [])
                if old.get("paymentIds") is not None:
                    rec["paymentIds"] = old["paymentIds"]
        else:
            rec["payments"], rec["paymentIds"] = list(old.get("payments") or []), ids_of[inv_id]
        if not _inv_changed(rec, old):
            continue
        paid = round(_amount(old.get("balance")) - rec["balance"], 2) if old else 0
        if paid > 0 and not rec.get("jobId"):
            news.append({"jobId": "inv" + inv_id, "kind": "payment", "name": rec["customerName"], "paid": paid,
                         "balance": rec["balance"], "docNumber": rec["docNumber"]})
        rec["syncedAt"] = _now().isoformat()
        batch.set(col.document(inv_id), rec, merge=True)
        n += 1
        if n >= 400:
            batch.commit()
            batch, n = db.batch(), 0
    if n:
        batch.commit()
    end_names = _end_names() if takes else None
    for jid, inv, at in takes:
        try:
            _take_emailed(db, jobs, jid, inv, at, end_names)
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- not marked, so the next look tries again
            print("quickbooks invoices: %s did not take invoice %s: %s" % (jid, inv.get("Id"), err))
    # Paid a month ago: off the list.
    cutoff = (_now() - INVOICES_KEEP_PAID).isoformat()
    for s in col.where("open", "==", False).stream():
        if str((s.to_dict() or {}).get("paidAt") or (s.to_dict() or {}).get("deletedAt") or "") < cutoff:
            s.reference.delete()
    return news


REMIND_AGAIN_AFTER = datetime.timedelta(minutes=10)


def invoice_remind(body, who=""):
    """A reminder: the invoice emailed again from QuickBooks, with its pay
    link, to the address on it. Noted on invoices/{id}."""
    inv_id = str(body.get("id") or "").strip()
    if not inv_id:
        raise RuntimeError("Which invoice?")
    inv = _query_one("Invoice", "Id = '%s'" % _quote(inv_id))
    if not inv:
        raise RuntimeError("QuickBooks has no such invoice")
    if _amount(inv.get("Balance")) <= 0:
        raise RuntimeError("That invoice is paid")
    to = str(((inv.get("BillEmail") or {}).get("Address")) or "").strip()
    if not to:
        raise RuntimeError("The invoice has no email address in QuickBooks — add one there first")
    ref = _db().collection("invoices").document(inv_id)
    snap = ref.get()
    old = (snap.to_dict() or {}) if snap.exists else {}
    # Emailed in the last few minutes (a second tap, or the first answered
    # too late on a phone with poor signal): not again -- the customer would
    # get it twice. QuickBooks' own send time counts too.
    last = [t for t in (_when(e) for e in list(old.get("emails") or []) + [r.get("at") for r in old.get("reminders") or []
                                                                         if isinstance(r, dict)]
                        + [((inv.get("DeliveryInfo") or {}).get("DeliveryTime"))]) if t is not None]
    if last and (_now() - max(last)) < REMIND_AGAIN_AFTER:
        raise RuntimeError("It was emailed a few minutes ago — not sent again")
    sent = _call("POST", "invoice/%s/send" % inv_id, params={"sendTo": to}, empty_body=True,
                 retry=False).get("Invoice") or inv
    rec = _inv_doc(sent, old, old.get("jobId"), old.get("jobBy"))
    rec["payments"] = list(old.get("payments") or [])
    stamp = _now().isoformat()
    # The send itself is an email, timed by QuickBooks when it says (then
    # this is the same one, and not added twice).
    rec["emails"] = _add_email(rec["emails"], stamp)
    rec["reminders"] = list(old.get("reminders") or []) + [{"at": stamp, "by": who, "to": to}]
    rec["syncedAt"] = stamp
    ref.set(rec, merge=True)
    return rec


# ------------------------------------------------ payments, both ways
#
# Jonah (15 Oct 2026): "can we set it up where logged payments in the job hub
# auto get logged in quickbooks or vice versa?" -- both ways, automatic. One
# payment is one record in each place, tied by its QuickBooks payment id
# (qbPaymentId on the job's payments list):
#   - a payment in QuickBooks (a card through QuickBooks Payments, a check he
#     entered there) is added to the job's payments here;
#   - a payment logged here on a job with a QuickBooks invoice goes on that
#     invoice, into Undeposited Funds -- so the bank feed MATCHES the deposit
#     to it instead of booking the check a second time as a sale (what had
#     happened to two checks by 15 Oct);
#   - before anything is made, a payment of the same amount within
#     MATCH_DAYS on the other side is taken to be the same one and tied to
#     it, never copied;
#   - one deleted in QuickBooks leaves the job's list too.
# Payments logged here before PAYMENTS_FROM were already entered in
# QuickBooks by hand: they are tied to theirs, never sent.
PAYMENTS_FROM = "2026-10-15T19:00:00.000Z"
MATCH_DAYS = 14
_METHOD_WORDS = [            # what is typed in a payment's notes -> QuickBooks' payment method
    (r"\bzelle\b", "Zelle"), (r"cash\s*app", "Cashapp"), (r"\bach\b|bank transfer|direct deposit", "ACH"),
    (r"\bcredit\b|\bcard\b|\bvisa\b|mastercard|\bamex\b|discover", "Credit Card"),
    (r"\bcheck\b|\bchk\b|\bcheque\b|#\s*\d", "Check"), (r"\bcash\b", "Cash"),
]


def _hub_amount(p):
    try:
        return round(float(str(p.get("amount") or 0).replace(",", "").replace("$", "").strip() or 0), 2)
    except ValueError:
        return 0.0


def _days_apart(a, b):
    try:
        return abs((datetime.date.fromisoformat(str(a)[:10]) - datetime.date.fromisoformat(str(b)[:10])).days)
    except ValueError:
        return 9999


def _method_of(p):
    """The payment method a payment logged here names: picked (method) or
    written in its notes ("check #1042", "Zelle")."""
    if p.get("method"):
        return str(p["method"])
    text = str(p.get("notes") or "").lower()
    for pat, name in _METHOD_WORDS:
        if re.search(pat, text):
            return name
    return ""


def _payment_setup():
    """{undeposited: account id, methods: {lower name: id}, names: {id: name}}."""
    accts = _query("Account", "AccountType = 'Other Current Asset'")
    und = next((str(a.get("Id")) for a in accts if a.get("AccountSubType") == "UndepositedFunds"), None)
    methods = _query("PaymentMethod", "Active = true")
    return {"undeposited": und,
            "methods": {str(m.get("Name") or "").lower(): str(m.get("Id")) for m in methods},
            "names": {str(m.get("Id")): str(m.get("Name") or "") for m in methods}}


def sync_payments(jobs, only=None, pushes=True):
    """Each job's payments here and its invoice's payments in QuickBooks
    brought into one list (see above). `only`: one job id (the app asking
    right after a payment was logged). `pushes` False: QuickBooks' payments
    are brought in but nothing is sent there -- the invoices list could not
    be brought up to date this run, so a payment he entered in QuickBooks
    meanwhile would not be seen, and the one logged here would go in a
    second time. Returns how many jobs changed."""
    env = _env("QB_ENV", "sandbox")
    if env != "production":
        return 0
    db = _db()
    by_job, inv_job = {}, {}
    for s in db.collection("invoices").stream():
        inv = dict(s.to_dict() or {}, id=s.id)
        if inv.get("jobId"):
            inv_job[s.id] = inv["jobId"]
        if inv.get("jobId") and not inv.get("deletedAt"):
            by_job.setdefault(inv["jobId"], []).append(inv)
    # Chicago's day, summer or winter (a fixed five hours behind was an hour
    # off all winter: a payment logged after 11 pm would be dated tomorrow).
    run = {"setup": None, "today": _chicago_day(), "pushes": pushes}
    changed_jobs = 0
    for jid, j in jobs.items():
        if (only and jid != only) or j.get("removeWhy") or j.get("deletedAt"):
            continue
        # One job that breaks (a write refused, a QuickBooks answer that is
        # not what was expected) never stops the others.
        try:
            if _sync_job_payments(db, jid, j, by_job.get(jid) or [], inv_job, run):
                changed_jobs += 1
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001
            print("quickbooks payments: %s not brought in step: %s" % (jid, err))
    return changed_jobs


def _payment_stands(row, jid, inv_job):
    """A QuickBooks payment tied to this job that still counts as paid on it:
    not voided (a bounced check voided there keeps its record, at $0), and
    not moved wholly onto invoices other jobs hold. One whose invoice has
    left the list (paid off over a month ago) still counts."""
    if row.get("TotalAmt") is not None and _amount(row.get("TotalAmt")) <= 0:
        return False
    invs = [str(t.get("TxnId")) for ln in row.get("Line") or [] for t in ln.get("LinkedTxn") or []
            if t.get("TxnType") == "Invoice" and t.get("TxnId")]
    return not (invs and all(inv_job.get(i) and inv_job.get(i) != jid for i in invs))


def _payment_marked(marker, customer_id, txn_date, p):
    """A payment already in QuickBooks for this entry -- its marker in the
    note: one an earlier look made whose answer was lost, or made under an
    earlier request id. Asked by date (from a little before the payment's
    day, the day it was logged and the day it would be dated), looked through
    here: QuickBooks can't search notes."""
    days = [d for d in (str(p.get("date") or "")[:10], str(p.get("createdAt") or "")[:10], txn_date)
            if re.match(r"^\d{4}-\d{2}-\d{2}$", d)]
    lo = (datetime.date.fromisoformat(min(days)) - datetime.timedelta(days=2)).isoformat()
    for r in _query("Payment", "TxnDate >= '%s' MAXRESULTS 1000" % lo):
        if marker in str(r.get("PrivateNote") or "") \
                and str((r.get("CustomerRef") or {}).get("value") or "") == str(customer_id or ""):
            return r
    return None


def _sync_job_payments(db, jid, j, all_mine, inv_job, run):
    """One job's payments both ways (sync_payments). Returns whether the job
    changed."""
    today = run["today"]
    # Only an invoice that is this job's for sure -- its own (qbInvoiceRef)
    # or one picked for it on the Invoices list -- moves money either way.
    # One matched by the customer's name alone is a guess: a repeat
    # customer's old invoice, made before Job Hub, would take this job's
    # deposit as a real QuickBooks payment, and give it that invoice's
    # payments. It still drives the reminders (invoices.js).
    mine = [i for i in all_mine if i.get("jobBy") != "name"]
    guessed = [i for i in all_mine if i.get("jobBy") == "name"]
    pays = [dict(p) for p in j.get("payments") or [] if isinstance(p, dict)]
    wants_push = [p for p in pays if not p.get("qbPaymentId") and not p.get("fromQb")
                  and str(p.get("createdAt") or "") >= PAYMENTS_FROM and _hub_amount(p) > 0]
    if not mine and not wants_push:
        return False
    before = json.dumps(pays, sort_keys=True)
    # One QuickBooks payment can pay two of this job's invoices (one check for
    # the deposit bill and the rest): one entry for all of it, not its first part.
    whole = {}
    for inv in mine:
        for p in inv.get("payments") or []:
            k = str(p.get("id"))
            amt = round(float(p.get("amount") or 0), 2)
            if k in whole:
                whole[k]["amount"] = round(whole[k]["amount"] + amt, 2)
            else:
                whole[k] = dict(p, id=k, invoiceId=inv["id"], amount=amt)
    qb_pays = sorted(whole.values(), key=lambda x: (x.get("date") or "", x.get("id") or ""))
    linked = {str(p["qbPaymentId"]) for p in pays if p.get("qbPaymentId")}
    # QuickBooks -> here: tied to the same payment logged here, else added.
    for qp in qb_pays:
        if str(qp["id"]) in linked:
            continue
        # Within a dollar: the same payment typed with or without its cents --
        # the one nearest in date (two equal instalments a week apart each
        # find their own).
        near = [p for p in pays if not p.get("qbPaymentId") and abs(_hub_amount(p) - qp["amount"]) < 1
                and _days_apart(p.get("date"), qp.get("date")) <= MATCH_DAYS]
        same = min(near, key=lambda p: (_days_apart(p.get("date"), qp.get("date")),
                                        abs(_hub_amount(p) - qp["amount"]))) if near else None
        if same:
            same["qbPaymentId"] = str(qp["id"])
            same.pop("qbError", None)
        else:
            # Its label as he would write it: the one that paid it off is
            # the final payment, the first of several the deposit.
            inv = next(i for i in mine if i["id"] == qp["invoiceId"])
            earlier = any(str(p.get("date") or "") < str(qp.get("date") or "") for p in pays if _hub_amount(p) > 0)
            label = ("Final" if qp is qb_pays[-1] and _amount(inv.get("balance")) <= 0
                     else "Payment" if earlier else "Deposit")
            pays.append({"id": "qb" + str(qp["id"]), "date": qp.get("date") or "", "amount": "%.2f" % qp["amount"],
                         "label": label, "notes": qp.get("method") or "", "qbPaymentId": str(qp["id"]), "fromQb": True})
        linked.add(str(qp["id"]))
    # Gone from QuickBooks (deleted there, voided there, or moved onto another
    # job's invoice): gone from here -- asked of QuickBooks itself first,
    # never guessed from a list that may be short.
    ours = {str(p["id"]) for p in qb_pays}
    missing = [str(p["qbPaymentId"]) for p in pays if p.get("qbPaymentId") and str(p["qbPaymentId"]) not in ours]
    if missing and mine:
        try:
            rows = _query("Payment", "Id in (%s)" % ", ".join("'%s'" % _quote(i) for i in missing))
            still = {str(r.get("Id")) for r in rows if _payment_stands(r, jid, inv_job)}
            pays = [p for p in pays if not (p.get("qbPaymentId") and str(p["qbPaymentId"]) in missing
                                            and str(p["qbPaymentId"]) not in still)]
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- kept until QuickBooks answers
            print("quickbooks payments: could not check %s: %s" % (missing, err))
    # Here -> QuickBooks.
    open_inv = next((i for i in mine if i.get("open") and _amount(i.get("balance")) > 0), None)
    left = _amount(open_inv.get("balance")) if open_inv else 0.0
    for p in pays if run["pushes"] else []:
        if p.get("qbPaymentId") or p.get("fromQb") or str(p.get("createdAt") or "") < PAYMENTS_FROM:
            continue
        amt = _hub_amount(p)
        if amt <= 0:
            continue
        if not open_inv:
            p["qbError"] = (("QuickBooks invoice #%s was matched to this job by the customer's name only — pick this "
                             "job for it on the Invoices list (Change), then the payment is sent"
                             % (guessed[0].get("docNumber") or "?")) if guessed
                            else "No QuickBooks invoice with money owing on this job yet")
            continue
        if amt > left + 0.005:
            p["qbError"] = "More than the invoice's balance ($%.2f) — not sent" % left
            continue
        if not p.get("id"):
            p["qbError"] = "This payment has no id — take it off and log it again"
            continue
        # On the job as it is NOW: the sweep's copy is minutes old, and a
        # payment taken off or changed on a phone meanwhile is never sent.
        now = db.collection("jobs").document(jid).get()
        now = (now.to_dict() or {}) if now.exists else {}
        cur = next((x for x in now.get("payments") or [] if isinstance(x, dict) and x.get("id") == p["id"]), None)
        if now.get("deletedAt") or now.get("removeWhy") or cur is None or cur.get("qbPaymentId") \
                or _hub_amount(cur) != amt:
            continue
        if run["setup"] is None:
            run["setup"] = _payment_setup()
        setup = run["setup"]
        txn_date = min(str(p.get("date") or today)[:10], today)
        # Its mark in QuickBooks' note: an earlier look that made it but lost
        # the answer is found by it, so it is tied, never made twice.
        marker = "[Job Hub %s/%s]" % (jid, p["id"])
        try:
            found = _payment_marked(marker, open_inv.get("customerId"), txn_date, p)
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- never sent without looking first
            p["qbError"] = "Couldn't look in QuickBooks first — tried again next hour"
            print("quickbooks payments: %s/%s not looked for: %s" % (jid, p["id"], err))
            continue
        if found:
            p["qbPaymentId"] = str(found.get("Id"))
            p["qbSyncedAt"] = _now().isoformat()
            p.pop("qbError", None)
            left = round(left - amt, 2)
            continue
        method = _method_of(p)
        note = ("Logged in Job Hub: %s %s" % (p.get("label") or "", p.get("notes") or "")).strip()
        body = {
            "CustomerRef": {"value": open_inv.get("customerId")},
            "TotalAmt": amt,
            "TxnDate": txn_date,
            "PrivateNote": (note[:3900] + " " + marker).strip(),
            "Line": [{"Amount": amt, "LinkedTxn": [{"TxnId": open_inv["id"], "TxnType": "Invoice"}]}],
        }
        if setup.get("undeposited"):
            body["DepositToAccountRef"] = {"value": setup["undeposited"]}
        if method and setup["methods"].get(method.lower()):
            body["PaymentMethodRef"] = {"value": setup["methods"][method.lower()]}
        # The request id names what is sent (invoice, amount, day typed), so
        # one QuickBooks refused is not handed the same refusal for ever once
        # it is put right; the marker above stops a second payment.
        what = hashlib.sha1(("%s|%.2f|%s" % (open_inv["id"], amt, p.get("date") or "")).encode()).hexdigest()[:10]
        try:
            made = _call("POST", "payment", body=body,
                         request_id="pay|%s|%s|%s" % (jid, p["id"], what)).get("Payment") or {}
        except ReconnectNeeded:
            raise
        except Exception as err:                        # noqa: BLE001 -- told on the payment, tried again next hour
            p["qbError"] = "QuickBooks said no: %s" % str(err)[:200]
            continue
        if not made.get("Id"):
            # No payment in the answer: never tied to nothing (it was then
            # taken off the job next hour as "deleted in QuickBooks"). The
            # marker finds it next hour if it was made.
            p["qbError"] = "QuickBooks gave no answer — looked for again next hour"
            continue
        p["qbPaymentId"] = str(made.get("Id"))
        p["qbSyncedAt"] = _now().isoformat()
        p.pop("qbError", None)
        left = round(left - amt, 2)
    if json.dumps(pays, sort_keys=True) != before:
        return _write_payments(db, jid, json.loads(before), pays)
    return False


QB_PAY_FIELDS = ("qbPaymentId", "qbError", "qbSyncedAt")


def _pay_key(p):
    """How one payment entry is known in two copies of a job's list: its id
    (every payment logged since ids were given), else what it says."""
    if p.get("id"):
        return "id:" + str(p["id"])
    return "is:" + json.dumps({k: p.get(k) for k in ("date", "amount", "label", "notes")}, sort_keys=True, default=str)


def _merge_payments(fresh, was, now):
    """The job's payments as they are in the database NOW (`fresh`), with only
    what this look changed between `was` (the list it read) and `now` (the
    list it worked out) put onto it: the QuickBooks fields of an entry
    (QB_PAY_FIELDS), entries brought in from QuickBooks, entries deleted
    there. The sweep's list is minutes old by the time it writes, so a
    payment a phone saved meanwhile -- just logged, or a note changed -- is
    kept, never written over with the older list."""
    was_by = {_pay_key(p): p for p in was}
    now_by = {_pay_key(p): p for p in now}
    out, seen, seen_qb = [], set(), set()
    for f in fresh:
        if not isinstance(f, dict):
            continue
        f, k = dict(f), _pay_key(f)
        seen.add(k)
        if k in was_by and k not in now_by:
            continue                        # deleted in QuickBooks (sync_payments): gone here too
        mine = now_by.get(k)
        if mine is not None:
            b = was_by.get(k) or {}
            for field in QB_PAY_FIELDS:
                if mine.get(field) == b.get(field):
                    continue                # not changed by this look: as the database has it
                if mine.get(field) is None:
                    f.pop(field, None)
                else:
                    f[field] = mine[field]
        if f.get("qbPaymentId"):
            seen_qb.add(str(f["qbPaymentId"]))
        out.append(f)
    for p in now:
        k = _pay_key(p)
        if k in was_by or k in seen:
            continue
        if p.get("qbPaymentId") and str(p["qbPaymentId"]) in seen_qb:
            continue                        # a phone tied it meanwhile
        if p.get("fromQb"):
            # The same payment logged on a phone meanwhile (not in the list
            # this look read): tied to it, as sync_payments ties one it sees,
            # rather than added beside it -- or the next look would send the
            # phone's to QuickBooks as a second payment.
            same = next((f for f in out if _pay_key(f) not in was_by and not f.get("qbPaymentId")
                         and abs(_hub_amount(f) - _hub_amount(p)) < 1
                         and _days_apart(f.get("date"), p.get("date")) <= MATCH_DAYS), None)
            if same is not None:
                same["qbPaymentId"] = str(p["qbPaymentId"])
                same.pop("qbError", None)
                seen_qb.add(str(p["qbPaymentId"]))
                continue
        out.append(dict(p))                 # brought in from QuickBooks by this look
    return out


def _write_payments(db, jid, was, now):
    """sync_payments' change to one job's payments written onto the job as it
    is at that moment (_merge_payments), in a transaction, so a phone's save
    in between is never undone. Returns whether the job changed."""
    ref = db.collection("jobs").document(jid)

    @firestore.transactional
    def put(tx):
        snap = ref.get(transaction=tx)
        if not snap.exists:
            return False
        fresh = [p for p in (snap.to_dict() or {}).get("payments") or [] if isinstance(p, dict)]
        merged = _merge_payments(fresh, was, now)
        if json.dumps(merged, sort_keys=True, default=str) == json.dumps(fresh, sort_keys=True, default=str):
            return False
        tx.set(ref, {"payments": merged, "lastModified": _stamp()}, merge=True)
        return True

    return put(db.transaction())


def create_invoice(body):
    """Create one invoice and hand back the number QuickBooks gave it.

    QuickBooks keeps its own sequence and assigns the number; the app records
    what came back rather than predicting it. The one exception is when
    QuickBooks is set to custom numbers and would leave the invoice with none:
    then it gets the next one after the highest (_numbered).

    The requestid makes a repeat of the same invoice harmless: Intuit answers it
    with the invoice it already made instead of making another. It is built from
    the app's requestKey (storm + account) AND the invoice itself, so retrying
    the identical invoice is deduplicated, while an invoice that was corrected
    after a refusal is treated as new rather than handed the old refusal back.
    """
    customer_id = str(body.get("customerId") or "").strip()
    lines = body.get("lines") or []
    if not customer_id:
        raise RuntimeError("No QuickBooks customer was chosen for this account")
    if not lines:
        raise RuntimeError("That invoice has no lines")

    # Only storm invoices come through here, and snow removal is never taxed
    # (Jonah, 4 Nov 2026). Said on every line: with no tax code QuickBooks
    # falls back on the product's own setting, and it taxed snow that way.
    qb_lines = []
    for ln in lines:
        amount = round(float(ln.get("amount", 0)), 2)
        detail = {"Qty": float(ln.get("qty", 1)), "UnitPrice": round(float(ln.get("rate", amount)), 2),
                  "TaxCodeRef": {"value": "NON"}}
        item_id = str(ln.get("itemId") or "").strip()
        if item_id:
            detail["ItemRef"] = {"value": item_id}
        qb_lines.append(
            {
                "DetailType": "SalesItemLineDetail",
                "Amount": amount,
                "Description": str(ln.get("description", ""))[:4000],
                "SalesItemLineDetail": detail,
            }
        )

    invoice = {
        "CustomerRef": {"value": customer_id},
        "Line": qb_lines,
    }
    if body.get("txnDate"):
        invoice["TxnDate"] = body["txnDate"]            # YYYY-MM-DD
    # Due the day it is made unless the app says otherwise (Jonah: "Invoices
    # are due the day they are sent").
    invoice["DueDate"] = body.get("dueDate") or invoice.get("TxnDate") or _chicago_day()
    if body.get("memo"):
        invoice["CustomerMemo"] = {"value": str(body["memo"])[:1000]}
    if body.get("privateNote"):
        invoice["PrivateNote"] = str(body["privateNote"])[:4000]

    key = str(body.get("requestKey") or "").strip()
    if key:
        fingerprint = key + "|" + json.dumps(invoice, sort_keys=True)
        request_id = hashlib.sha1(fingerprint.encode("utf-8")).hexdigest()   # 40 chars; Intuit allows 50
    else:
        request_id = uuid.uuid4().hex          # still protects this request's own retries

    # A snow bill is emailed as soon as it is made (snowbills.js; Jonah, 30
    # Nov 2026: bills every two weeks, due when sent). The address is the
    # customer's in QuickBooks, put on the invoice AFTER the request id is
    # worked out: an email changed in QuickBooks between a try and its retry
    # must not make the retry look like a different invoice -- that would
    # raise a second one.
    want_email = bool(body.get("email"))
    if want_email:
        to = _customer_email(customer_id)
        if to:
            invoice["BillEmail"] = {"Address": to}

    # The request id is worked out first (above), so a retry is recognised
    # whatever number this one is given.
    inv = _make("Invoice", _numbered("Invoice", invoice), request_id)
    out = {
        "id": inv.get("Id"),
        "docNumber": inv.get("DocNumber"),
        "total": inv.get("TotalAmt"),
        "txnDate": inv.get("TxnDate"),
    }
    if want_email:
        out.update(_email_new_invoice(inv))
    return out


def _customer_email(customer_id):
    """The customer's email in QuickBooks, or '' (none, or not readable)."""
    try:
        c = _query_one("Customer", "Id = '%s'" % _quote(customer_id)) or {}
    except (RuntimeError, PermissionError) as err:
        print("quickbooks: customer %s email not read: %s" % (customer_id, err))
        return ""
    return str(((c.get("PrimaryEmailAddr") or {}).get("Address")) or "").strip()


def _email_new_invoice(inv):
    """Email a just-made invoice from QuickBooks, once. Never raises: the
    invoice is made either way, and the answer says what happened to the
    email -- {emailedTo, emailedAt} or {emailError}.

    A repeat of the same request (a retry after a lost answer) hands back
    the invoice as it was first made, before any email; so it is read again
    first, and one QuickBooks says was emailed is not emailed a second time.
    Due the day it goes out, like every invoice (Jonah: "Invoices are due
    the day they are sent"): one made on an earlier try is moved to today."""
    inv_id = str(inv.get("Id") or "")
    if not inv_id:
        return {"emailError": "QuickBooks gave no invoice id"}
    try:
        fresh = _query_one("Invoice", "Id = '%s'" % _quote(inv_id)) or inv
    except (RuntimeError, PermissionError):
        fresh = inv
    to = str(((fresh.get("BillEmail") or {}).get("Address")) or "").strip()
    if fresh.get("EmailStatus") == "EmailSent":
        return {"emailedTo": to, "emailedAt": ((fresh.get("DeliveryInfo") or {}).get("DeliveryTime")) or "",
                "alreadyEmailed": True}
    if not to:
        return {"emailError": "The customer has no email in QuickBooks — add it on the invoice there, then press Send"}
    today = _chicago_day()
    if str(fresh.get("DueDate") or "") != today and fresh.get("SyncToken") is not None:
        try:
            fresh = _call("POST", "invoice", body={"Id": inv_id, "SyncToken": fresh["SyncToken"], "sparse": True,
                                                   "DueDate": today}).get("Invoice") or fresh
        except (RuntimeError, PermissionError) as err:   # the bill still goes; its due date stays as it was
            print("quickbooks: due date of invoice %s not moved to today: %s" % (inv_id, err))
    # Several addresses on the customer ("a@x.com, b@x.com"): QuickBooks
    # sends to the invoice's own BillEmail when no sendTo is given -- one
    # sendTo holding a list may be refused.
    several = "," in to or ";" in to
    try:
        _call("POST", "invoice/%s/send" % inv_id, params=None if several else {"sendTo": to}, empty_body=True,
              retry=False)                       # an email: never sent twice (_send)
    except (RuntimeError, PermissionError) as err:
        print("quickbooks: invoice %s made but not emailed: %s" % (inv_id, err))
        return {"emailError": "Made, but the email may not have gone (%s) — check it in QuickBooks before sending it again" % err}
    return {"emailedTo": to, "emailedAt": _now().isoformat()}


def keepalive():
    """Refresh for no reason but to stop the hundred days running out.

    Snow is a winter business. Without this the refresh token quietly dies over
    the summer and the connection is found to be broken during the first storm,
    which is the worst possible moment to discover it.
    """
    tokens = _load_tokens()
    if not tokens or not tokens.get("refreshToken"):
        return {"connected": False, "refreshed": False}
    _access_token(force_refresh=True)
    fresh = _load_tokens()
    return {
        "connected": True,
        "refreshed": True,
        "refreshExpiresAt": fresh.get("refreshExpiresAt", ""),
    }


def sweep_stale_states():
    """Abandoned half-connections are rubbish; do not keep them forever."""
    cutoff = (_now() - datetime.timedelta(minutes=STATE_MINUTES)).isoformat()
    removed = 0
    for doc in _db().collection(STATE_COLLECTION).stream():
        if (doc.to_dict() or {}).get("createdAt", "") < cutoff:
            doc.reference.delete()
            removed += 1
    return removed


# ------------------------------------------------- signed change orders
#
# Jonah (15 Oct 2026): change orders and sign-offs are signed on the iPad in
# Job Hub (signatures.js). A signed change order with a price goes onto the
# job's QuickBooks invoice -- "Add to QuickBooks", his tap, never by itself --
# as a "Change order" line, with the signed PDF attached and sent along when
# QuickBooks emails the invoice. No invoice yet: the estimate, while it is
# still waiting for the customer (an accepted one is changed through its
# invoice, which is where his deposits go). Added once: the paper notes it
# (jobDocs/{id}.qb), and the request id stops a second tap adding it twice.

CHANGE_ORDER_ITEM = "Change order"


# ------------------------------------------- the Change orders board
#
# Jonah (3 Nov 2026): "change order board where i enter the change orders
# basic info with service and price for material and labor then you enter them
# onto their respective jobs". A card (changeorders.js) priced by him, then
# signed or added without a signature, goes on the job's invoice -- or a
# still-Pending estimate -- one line per part, above the end lines, taxed on
# the materials he said, and is never emailed: he sends the invoice when he is
# ready. Labor is never taxed. The five-minute reminders run calls this
# (changeorders.py), and so does "Add to QuickBooks" on the card's signed
# paper (add_change_order), so the two can never add it twice: the card says
# it is done (qb), a claim in reminderLog stops two at once, the request id
# stops a repeat reaching QuickBooks twice, and lines already on the invoice
# are not added again (a run that died after QuickBooks answered).

CO_BOARD = "changeorders"
CO_ADDED = "co_added"            # the board's done column, unless it names another
CO_CLAIM_MINUTES = 15            # a claim older than this was left by a run that died
CO_BY = "Change order"           # qbInvoiceTaken.by


class SignAgain(RuntimeError):
    """The paper was signed for a price the card no longer has."""


class CardBusy(RuntimeError):
    """Another run has this card (or left it moments ago)."""


def _one_line(s):
    return re.sub(r"\s+", " ", str(s or "").strip())


def _material_words(m):
    """A material as the customer reads it ("Road gravel: 3 tons"), the way
    the estimate's materials lines say it. Never a price."""
    name = _one_line(m.get("name"))
    qty, unit = m.get("qty"), _one_line(m.get("unit"))
    if isinstance(qty, bool) or not isinstance(qty, (int, float)) or qty <= 0:
        return name
    return "%s: %s" % (name, " ".join(x for x in ("%g" % qty, unit) if x))


def _card_parts(k):
    """What a priced card comes to on QuickBooks, as [(kind, cents, words,
    taxed)]: the materials -- taxed and untaxed on a line each -- then labor.
    The price is his, as he saved it; it must add up, or nothing goes on."""
    price = k.get("price") or {}
    of = {str(p.get("id")): p for p in price.get("items") or [] if isinstance(p, dict)}
    plain, taxed = [], []
    for m in k.get("materials") or []:
        if isinstance(m, dict):
            p = of.get(str(m.get("id"))) or {}
            (taxed if p.get("taxable") is True else plain).append((int(p.get("cents") or 0), _material_words(m)))
    labor = int(price.get("laborCents") or 0)
    total = sum(c for c, _w in plain + taxed) + labor + int(price.get("taxCents") or 0)
    if total != int(price.get("totalCents") or 0):
        raise RuntimeError("The price on this card does not add up — save the price again")
    service, what = _one_line(k.get("service")), _one_line(k.get("what"))
    head = "CHANGE ORDER" + (": " + service if service else "")
    out = []
    for rows, is_taxed in ((taxed, True), (plain, False)):
        cents = sum(c for c, _w in rows)
        if cents:
            words = ", ".join(w for _c, w in rows if w)
            # No labor line to say what is changing: this one says it.
            out.append(("material", cents, head + ", materials: " + words + (". " + what if what and not labor else ""), is_taxed))
    if labor:
        out.append(("labor", labor, head + ", labor: " + what, False))
    return out


def _card_line(kind, cents, text, taxed):
    if kind == "labor":
        return _line(_item_named(CHANGE_ORDER_ITEM), cents, text)
    # The same products as an estimate's materials lines (_estimate_lines).
    item = _item_named(TAXED_MATERIALS_ITEM, taxable=True) if taxed else _item_named(MATERIALS_ITEM)
    return _line(item, cents, text, taxable=taxed)


def _card_claim(db, card_id):
    """This run's claim on adding a card, or None when another has it."""
    ref = db.collection("reminderLog").document("coadd_" + card_id)
    now = _now()
    try:
        ref.create({"at": now.isoformat()})
        return ref
    except AlreadyExists:
        pass
    t = _when((ref.get().to_dict() or {}).get("at"))
    if t is not None and now - t < datetime.timedelta(minutes=CO_CLAIM_MINUTES):
        return None
    ref.set({"at": now.isoformat()})
    return ref


def _card_paper(db, card_id, k, paper):
    """(id, record) of the paper signed for this card, or (None, None) when it
    goes on without one. Raises what stands in the way."""
    doc_id = str(k.get("signDoc") or paper or "")
    if not doc_id:
        if k.get("noSignature"):
            return None, None
        raise RuntimeError("This change order is not signed yet")
    snap = db.collection("jobDocs").document(doc_id).get()
    doc = (snap.to_dict() or {}) if snap.exists else {}
    if doc.get("cardId") != card_id or doc.get("jobId") != k.get("jobId"):
        raise RuntimeError("The signed paper does not match this change order")
    if doc.get("pending") or not doc.get("path"):
        if k.get("noSignature"):
            return None, None
        raise RuntimeError("The signed PDF is still on the phone it was signed on — it goes up when that phone has signal")
    total = int((k.get("price") or {}).get("totalCents") or 0)
    if int(doc.get("amountCents") or 0) != total:
        raise SignAgain("Signed for %s, but the price is %s now — get it signed again"
                        % (_money_text(int(doc.get("amountCents") or 0) / 100), _money_text(total / 100)))
    return doc_id, doc


def _card_done(db, ref, out, said):
    """The card moved to the board's done column, saying what went where."""
    stamp = _stamp()
    snap = db.collection("boards").document(CO_BOARD).get()
    col = ((snap.to_dict() or {}) if snap.exists else {}).get("doneColumn") or CO_ADDED
    ref.set({"column": col, "doneAt": stamp, "qb": out, "qbTry": None, "said": said,
             "updatedAt": stamp, "updatedBy": "Job Hub"}, merge=True)


def _job_of_card(db, jid):
    snap = db.collection("jobs").document(jid).get() if jid else None
    job = (snap.to_dict() or {}) if snap is not None and snap.exists else None
    if not job or job.get("deletedAt") or job.get("removeWhy"):
        raise RuntimeError("That job is gone, or marked to be taken off")
    return job


def add_card_order(card_id, paper=None):
    """One card of the Change orders board onto its job's QuickBooks invoice
    or Pending estimate, not emailed. Raises what stops it (the card stays,
    and says so). `paper`: the signed paper, when a tap on it brought us here
    before the card caught up. Returns what it did, as kept on the card (qb)."""
    db = _db()
    ref = db.collection("boards").document(CO_BOARD).collection("cards").document(card_id)
    snap = ref.get()
    k = (snap.to_dict() or {}) if snap.exists else None
    if not k:
        raise RuntimeError("That change order is not on the board any more")
    if (k.get("qb") or {}).get("ok"):
        return k["qb"]
    if not k.get("price"):
        raise RuntimeError("This change order has no price yet")
    doc_id, doc = _card_paper(db, card_id, k, paper)
    parts = _card_parts(k)
    if not parts:
        out = {"ok": True, "at": _now().isoformat(), "none": True}
        _card_done(db, ref, out, "No price change, so nothing went on QuickBooks")
        return out
    jid = str(k.get("jobId") or "")
    job = _job_of_card(db, jid)
    claim = _card_claim(db, card_id)
    if claim is None:
        raise CardBusy("That change order is going on QuickBooks right now")
    try:
        entity, txn = _change_target(job)
        signed = _chicago_day_of((doc or {}).get("signedAt"))
        tail = "\nSigned by %s on %s" % (str(doc.get("signedName") or "the customer").strip(), signed) if doc and signed else ""
        lines = [l for l in txn.get("Line") or [] if l.get("DetailType") != "SubTotalLineDetail"]
        new = [_card_line(kind, cents, words + tail, taxed) for kind, cents, words, taxed in parts]
        # Already on it (a run that died after QuickBooks answered): only
        # what is missing goes on.
        fresh = [ln for ln in new if not _line_there(lines, ln)]
        upd = txn
        if fresh:
            upd = _call("POST", entity.lower(), body={"Id": txn["Id"], "SyncToken": txn["SyncToken"], "sparse": True,
                                                      "Line": _above_end(lines, fresh)},
                        request_id=hashlib.sha1(("co|%s|%s" % (card_id, txn.get("SyncToken"))).encode()).hexdigest()).get(entity) or {}
            if upd.get("TotalAmt") is None:     # no record in the answer: asked for
                upd = _query_one(entity, "Id = '%s'" % _quote(txn["Id"])) or txn
        number = str(upd.get("DocNumber") or txn.get("DocNumber") or "")
        out = {"ok": True, "at": _now().isoformat(), "entity": entity, "id": str(txn["Id"]), "docNumber": number,
               "total": upd.get("TotalAmt"), "env": _env("QB_ENV", "sandbox"), "lines": len(new)}
        if not fresh:
            out["already"] = True
        if doc and not (doc.get("qb") or {}).get("attachId"):
            _attach_signed(entity, txn["Id"], doc_id, doc, signed, out)
        word = "invoice" if entity == "Invoice" else "estimate"
        said = "On %s #%s, new total %s, not emailed" % (word, number, _money_text(upd.get("TotalAmt")))
        # QuickBooks works out its own sales tax: when that lands on a figure
        # other than the one signed, the card says so instead of hiding it.
        if fresh and upd.get("TotalAmt") is not None and txn.get("TotalAmt") is not None:
            rose = round(float(upd["TotalAmt"]) - float(txn["TotalAmt"]), 2)
            signed_for = round(int((k.get("price") or {}).get("totalCents") or 0) / 100, 2)
            if abs(rose - signed_for) >= 0.01:
                said += ". QuickBooks added %s, the change order says %s (its sales tax)" % (_money_text(rose), _money_text(signed_for))
        if entity == "Invoice":
            said += _follow_invoice(db, jid, upd, out)
        else:
            said += ". The job follows once this estimate is made into its invoice"
    except Exception:
        try:
            claim.delete()
        except Exception as err:                        # noqa: BLE001 -- taken up when it is old
            print("change order %s: claim not given back: %s" % (card_id, err))
        raise
    if doc_id:
        db.collection("jobDocs").document(doc_id).set({"qb": out}, merge=True)
    _card_done(db, ref, out, said)
    return out


def _follow_invoice(db, jid, inv, out):
    """The job follows the invoice a change order just went on, now and not at
    the next email (take_invoice): its price, lines and crew page, a job with
    qbChangesOff too. The emails already sent stay counted as taken. The lines
    are on, so nothing here undoes them: what goes wrong is said. Returns what
    to add to the card's words."""
    try:
        job = _job_of_card(db, jid)
        got = _save_take(db, jid, job, inv, _emails_so_far(db, inv), CO_BY, _end_names())
    except Exception as err:                            # noqa: BLE001
        print("change order on %s: job did not take the invoice: %s" % (jid, err))
        return ". The job's price did not follow — tap Make it the price on the job"
    if not got:
        return ". That invoice is only a down payment, so the job's price did not move"
    out["jobPrice"] = got[0]["jobPrice"]
    return ""


def _change_target(job):
    """What a change order goes on: the job's invoice, else its estimate while
    that still waits for an answer -- (entity, record). Raises when there is
    neither."""
    env = _env("QB_ENV", "sandbox")
    inv, est = job.get("qbInvoiceRef") or {}, job.get("qbEstimate") or {}
    entity, txn = None, None
    if inv.get("id") and (inv.get("env") or env) == env:
        entity, txn = "Invoice", _query_one("Invoice", "Id = '%s'" % _quote(inv["id"]))
    if not txn and est.get("id") and (est.get("env") or env) == env:
        found = _query_one("Estimate", "Id = '%s'" % _quote(est["id"]))
        if found and found.get("TxnStatus") in ("Accepted", "Closed", "Converted"):
            raise RuntimeError("The estimate is already accepted — make the invoice first (Job tab), then add the change order to it")
        if found:
            entity, txn = "Estimate", found
    if not txn:
        raise RuntimeError("The job has no QuickBooks invoice or estimate yet — make one first")
    return entity, txn


def _line_there(lines, line):
    """The same words AND the same price on a line already -- two change
    orders signed the same day in the same words are two lines, and the
    second one's price must reach the invoice."""
    text, cents = str(line.get("Description") or "").strip(), _cents(line.get("Amount"))
    return any(str(l.get("Description") or "").strip() == text and _cents(l.get("Amount")) == cents for l in lines)


def _above_end(lines, new):
    """Above the warranty and terms (the $0 lines that end it), not under them."""
    at = len(lines)
    while at > 0 and (lines[at - 1].get("DetailType") == "DescriptionOnly" or not _amount(lines[at - 1].get("Amount"))):
        at -= 1
    return lines[:at] + new + lines[at:]


def _attach_signed(entity, txn_id, doc_id, doc, signed, out):
    """The signed PDF onto the invoice or estimate. The lines are on: a PDF
    that will not go is said, and can be attached by hand."""
    try:
        from firebase_admin import storage
        pdf = storage.bucket("yd-job-hub.firebasestorage.app").blob(doc["path"]).download_as_bytes()
        name = re.sub(r"[^A-Za-z0-9 ._-]+", "", "Change order signed %s.pdf" % signed).strip() or "Change order.pdf"
        out["attachId"] = _upload(entity, txn_id, name, pdf)
    except Exception as err:                            # noqa: BLE001 -- the line is on; the PDF can be attached by hand
        print("change order %s: PDF not attached: %s" % (doc_id, err))
        out["attachError"] = str(err)[:200]


def add_change_order(body):
    doc_id = str(body.get("docId") or "").strip()
    if not re.fullmatch(r"sg[a-z0-9]+", doc_id):
        raise RuntimeError("Which change order?")
    db = _db()
    ref = db.collection("jobDocs").document(doc_id)
    doc = ref.get().to_dict() or {}
    if doc.get("kind") != "change":
        raise RuntimeError("That is not a signed change order")
    if (doc.get("qb") or {}).get("ok"):
        return doc["qb"]
    # Signed for a card on the board: it goes on as the card, whoever gets
    # there first, and only once.
    if doc.get("cardId"):
        out = add_card_order(str(doc["cardId"]), paper=doc_id)
        ref.set({"qb": out}, merge=True)
        return out
    cents = doc.get("amountCents")
    if not isinstance(cents, int) or cents == 0:
        raise RuntimeError("This change order has no price change to add")
    if doc.get("pending") or not doc.get("path"):
        raise RuntimeError("The signed PDF is still on the phone it was signed on — it goes up when that phone has signal")
    job = (db.collection("jobs").document(str(doc.get("jobId") or "")).get().to_dict() or {})
    env = _env("QB_ENV", "sandbox")
    entity, txn = _change_target(job)

    signed = _chicago_day_of(doc.get("signedAt"))
    what = re.sub(r"\s+", " ", str(doc.get("what") or doc.get("title") or "").strip())
    text = "CHANGE ORDER" + (": " + what if what else "") + \
        ("\nSigned by %s on %s" % (str(doc.get("signedName") or "the customer").strip(), signed) if signed else "")
    lines = [l for l in txn.get("Line") or [] if l.get("DetailType") != "SubTotalLineDetail"]
    line = _line(_item_named(CHANGE_ORDER_ITEM), cents, text)
    # Already on it (a tap again after the line went on but the PDF or the
    # record did not): not a second time.
    if _line_there(lines, line):
        out = {"ok": True, "at": _now().isoformat(), "entity": entity, "id": str(txn["Id"]),
               "docNumber": str(txn.get("DocNumber") or ""), "total": txn.get("TotalAmt"), "env": env, "already": True}
        ref.set({"qb": out}, merge=True)
        return out
    upd = _call("POST", entity.lower(), body={"Id": txn["Id"], "SyncToken": txn["SyncToken"], "sparse": True,
                                              "Line": _above_end(lines, [line])},
                # The invoice's version in the id: an update QuickBooks
                # refused (it changed in between) is tried afresh next time,
                # not answered with the old refusal.
                request_id=hashlib.sha1(("co|%s|%s" % (doc_id, txn.get("SyncToken"))).encode()).hexdigest()).get(entity) or {}
    out = {"ok": True, "at": _now().isoformat(), "entity": entity, "id": str(txn["Id"]),
           "docNumber": str(upd.get("DocNumber") or txn.get("DocNumber") or ""),
           "total": upd.get("TotalAmt"), "env": env}
    _attach_signed(entity, txn["Id"], doc_id, doc, signed, out)
    ref.set({"qb": out}, merge=True)
    return out

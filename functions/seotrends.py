"""The website's trends: which days of the week, hours and devices bring the
searches, visits and requests for work, and how each month compares, so the
effort goes where it pays.

Jonah, 27 Nov 2026: "do our analytics for the site also check for which days
of the week and other important trends we can exploit to improve traffic?",
then "Yes, build it" to a monthly Trends part in Media → Website.

Once a month, from the FROM_DAY (when Google has counted the month just gone),
on the five-minute reminders run at most one try an hour, 7 am to 9 pm; plain
code, no Claude call; over the last WINDOW_DAYS days Google has counted:

  1. Search Console (the delegation the weekly report uses): clicks and views
     by day of the week and phone against computer; month by month for as
     far back as Google keeps (16 months), with the same month a year before
     once there is one; and for each kind of work, the months it is searched
     most, as its share of that month's searches (so the site's own growth
     never reads as a season).
  2. Google Analytics: visits by day of the week, by hour and by device, with
     the forms sent and phone or email taps beside each (events since 9 Nov),
     and visits month by month.
  3. Job Hub's own: when requests for work come in, by day and hour, from the
     website form (siteForms, since 9 Nov) and from Google Ads requests and
     emails asking for work (when the person wrote, read from the email).

ONLY REAL PATTERNS. A site this size has a few dozen clicks a month, and one
busy Monday can make Mondays look best. A difference is called real only when
chance would make one that big less than 1 time in 20: views and visits,
which come in bursts, by ranking each day against the others (ranks_test);
clicks for the views, forms and taps, and requests, which are single events,
by a chi-square on the counts once every day (or hour block) would expect
MIN_EACH (spread); phone against computer by a two-proportion test. A day
named as standing out has to stand out from the rest by itself. Otherwise
the screen says it looks like luck, or that it is too early to tell.

TIME ZONES: Analytics counts in its property's zone (GA_TZ); its hours are
turned into Chicago's, so days and hours are Central. Search Console only
gives days, in Pacific time; the screen says so.

Kept in settings/seoTrends (owner-only, like all settings); no email or push.
/digest/seo-trends works it out now (Media → Website → Trends).
"""

import datetime
import math

import digest as dg
import seoweekly as sw

STATE = ("settings", "seoTrends")
WINDOW_DAYS = 90
HISTORY_DAYS = 480                   # Search Console keeps 16 months
FROM_DAY = 3                         # Google counts two or three days behind
FROM_HOUR = 7
UNTIL_HOUR = 21
TRY_AGAIN_MIN = 60
MIN_EACH = 5                         # what each day must expect before a test means anything
Z95 = 1.96
# 95% points of the chi-square for 1 to 7 degrees of freedom.
CHI95 = {1: 3.841, 2: 5.991, 3: 7.815, 4: 9.488, 5: 11.070, 6: 12.592, 7: 14.067}
SEASON_MIN = 30                      # a kind of work's views before its months are shown
SEASON_MONTH_MIN = 100               # a month's views before its shares count
FULL_MONTH_DAYS = 20                 # a month a year back counts as that month once this much of it is in
QUERY_ROWS = 25000                   # Search Console's most rows a read
FILL_MAX = 40                        # requests whose email time is looked up in one go (and REQUEST_BUDGET_S)
DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
# Hour blocks, three hours each so totals compare: [name, first hour, last hour + 1].
HOURS = [["Midnight–3 am", 0, 3], ["3–6 am", 3, 6], ["6–9 am", 6, 9], ["9 am–noon", 9, 12], ["Noon–3 pm", 12, 15],
         ["3–6 pm", 15, 18], ["6–9 pm", 18, 21], ["9 pm–midnight", 21, 24]]
SC_DEVICES = {"MOBILE": "Phone", "DESKTOP": "Computer", "TABLET": "Tablet"}
GA_DEVICES = {"mobile": "Phone", "desktop": "Computer", "tablet": "Tablet"}
# The Analytics property counts in its own reporting time zone (Admin →
# Property details: Los Angeles, checked 29 Nov 2026); its hours are turned
# into Chicago's here.
GA_TZ_NAME = "America/Los_Angeles"
ACTS_FROM = "2026-11-10"             # the site sends its form and phone-tap events from here (yd-website 23bcf37)
MIN_DAYS = 5                         # days each group needs before a day-by-day test means anything
REQUEST_BUDGET_S = 45                # most time spent looking up when older requests were written
try:
    from zoneinfo import ZoneInfo
    GA_TZ = ZoneInfo(GA_TZ_NAME)
except Exception:                    # noqa: BLE001 -- no time zone data: Pacific is two hours behind Central
    GA_TZ = None


# ---------------------------------------------------------------- the tests

def spread(counts, weights):
    """Are the counts spread as the weights say (days in the window, hours in
    a block, views on a day), or does one stand out? Plain chi-square, 95%.
    {total, enough, real, chi, best, worst, need, high, low}: best/worst are
    indexes by count per weight; high/low the ones that stand out themselves;
    need is the total at which the test can be read."""
    total = sum(counts)
    room = sum(w for w in weights if w > 0)
    out = {"total": total, "enough": False, "real": False, "chi": None, "best": None, "worst": None, "need": None,
           "high": [], "low": []}
    live = [i for i, w in enumerate(weights) if w > 0]
    if len(live) < 2 or not room:
        return out
    least = min(weights[i] for i in live)
    out["need"] = int(math.ceil(MIN_EACH * room / least))
    if not total:
        return out
    rates = {i: counts[i] / float(weights[i]) for i in live}
    out["best"] = max(live, key=lambda i: (rates[i], -i))
    out["worst"] = min(live, key=lambda i: (rates[i], i))
    want = {i: total * weights[i] / float(room) for i in live}
    out["enough"] = min(want.values()) >= MIN_EACH
    chi = sum((counts[i] - want[i]) ** 2 / want[i] for i in live)
    out["chi"] = round(chi, 1)
    out["real"] = out["enough"] and chi > CHI95[min(len(live) - 1, 7)]
    # Which days themselves stand out: the test above only says the days
    # differ. One busy Monday makes them differ, and then the other six all
    # sit below the average (Monday is in it), though they are the same as
    # each other. So the day furthest from the rest is set aside (adjusted
    # residual past 1.96) and the rest tested again, as long as they still
    # differ among themselves.
    out["high"], out["low"] = [], []
    left = list(live) if out["real"] else []
    while len(left) >= 2:
        t = sum(counts[i] for i in left)
        r_room = sum(weights[i] for i in left)
        if not t:
            break
        exp = {i: t * weights[i] / float(r_room) for i in left}
        if min(exp.values()) < MIN_EACH:
            break
        if sum((counts[i] - exp[i]) ** 2 / exp[i] for i in left) <= CHI95[min(len(left) - 1, 7)]:
            break
        res = {i: (counts[i] - exp[i]) / math.sqrt(exp[i] * (1 - weights[i] / float(r_room))) for i in left}
        far = max(left, key=lambda i: (abs(res[i]), -i))
        if abs(res[far]) <= Z95:
            break
        (out["high"] if res[far] > 0 else out["low"]).append(far)
        left.remove(far)
    out["high"].sort(key=lambda i: -rates[i])
    out["low"].sort(key=lambda i: rates[i])
    return out


def two_way(hits_a, tries_a, hits_b, tries_b):
    """Is A's share (clicks of views, forms of visits) really above or below
    B's? Two-proportion z test, 95%. {enough, real, z, better: 'a'|'b'|None}."""
    out = {"enough": False, "real": False, "z": None, "better": None}
    if tries_a <= 0 or tries_b <= 0:
        return out
    hits = hits_a + hits_b
    out["enough"] = hits >= 2 * MIN_EACH and (tries_a + tries_b - hits) >= 2 * MIN_EACH
    p = hits / float(tries_a + tries_b)
    if p <= 0 or p >= 1:
        return out
    z = (hits_a / float(tries_a) - hits_b / float(tries_b)) / math.sqrt(p * (1 - p) * (1.0 / tries_a + 1.0 / tries_b))
    out["z"] = round(z, 2)
    out["better"] = "a" if z > 0 else "b" if z < 0 else None
    out["real"] = out["enough"] and abs(z) > Z95
    return out


def ranks_test(groups):
    """Day by day: are the days in one group (all the Mondays; or every day's
    6-9 pm) higher or lower than the others', judged from the days themselves
    (Kruskal-Wallis, 95%)? Views and visits come in bursts (a crawler, one
    search that took off), and a test on the totals calls such a burst a
    pattern; ranking the days doesn't. Same answer as spread(), with days and
    needDays in place of a total to wait for."""
    k = len(groups)
    n = [len(g) for g in groups]
    out = {"total": sum(sum(g) for g in groups), "enough": False, "real": False, "chi": None, "best": None,
           "worst": None, "need": None, "high": [], "low": [], "byDays": True, "days": sum(n), "needDays": MIN_DAYS * k}
    live = [i for i in range(k) if n[i]]
    if len(live) < 2:
        return out
    means = {i: sum(groups[i]) / float(n[i]) for i in live}
    out["best"] = max(live, key=lambda i: (means[i], -i))
    out["worst"] = min(live, key=lambda i: (means[i], i))
    out["enough"] = min(n[i] for i in live) >= MIN_DAYS and out["total"] > 0
    if not out["enough"]:
        return out
    h, z = _kw(groups, live)          # None when every day is the same: nothing stands out
    out["chi"] = round(h, 1) if h is not None else None
    out["real"] = h is not None and h > CHI95[min(len(live) - 1, 7)]
    # The ones that stand out themselves, set aside one at a time while the
    # rest still differ (as in spread()).
    left = list(live) if out["real"] else []
    while len(left) >= 2:
        h, z = _kw(groups, left)
        if h is None or h <= CHI95[min(len(left) - 1, 7)]:
            break
        far = max(left, key=lambda i: (abs(z[i]), -i))
        if abs(z[far]) <= Z95:
            break
        (out["high"] if z[far] > 0 else out["low"]).append(far)
        left.remove(far)
    out["high"].sort(key=lambda i: -means[i])
    out["low"].sort(key=lambda i: means[i])
    return out


def _kw(groups, which):
    """Kruskal-Wallis H over the groups named (ties share their rank), and
    each group's z: its average rank against the others'. (None, {}) when
    every value is the same."""
    vals = sorted((v, i) for i in which for v in groups[i])
    size = len(vals)
    if size < 2:
        return None, {}
    rank = {i: 0.0 for i in which}
    ties = 0.0
    a = 0
    while a < size:
        b = a
        while b + 1 < size and vals[b + 1][0] == vals[a][0]:
            b += 1
        t = b - a + 1
        ties += t ** 3 - t
        for q in range(a, b + 1):
            rank[vals[q][1]] += (a + b) / 2.0 + 1
        a = b + 1
    c = 1 - ties / float(size ** 3 - size)
    if c <= 0:
        return None, {}
    mid = (size + 1) / 2.0
    n = {i: len(groups[i]) for i in which}
    h = 12.0 / (size * (size + 1)) * sum(n[i] * (rank[i] / n[i] - mid) ** 2 for i in which) / c
    z = {}
    for i in which:
        var = c * (size + 1) * (size - n[i]) / (12.0 * n[i])
        z[i] = (rank[i] / n[i] - mid) / math.sqrt(var) if var > 0 else 0.0
    return h, z


# ---------------------------------------------------------------- dates

def _date(s):
    return datetime.date.fromisoformat(str(s)[:10])


def _day(d):
    return d.strftime("%Y-%m-%d")


def sunday_first(d):
    """0 = Sunday ... 6 = Saturday, as Google Analytics counts them."""
    return (d.weekday() + 1) % 7


def weekday_counts(start, end):
    """How many Sundays, Mondays... from start to end, both counted."""
    n = [0] * 7
    a, b = _date(start), _date(end)
    while a <= b:
        n[sunday_first(a)] += 1
        a += datetime.timedelta(days=1)
    return n


def block_of(hour):
    for i, (_, a, b) in enumerate(HOURS):
        if a <= hour < b:
            return i
    return len(HOURS) - 1


def block_hours():
    return [b - a for _, a, b in HOURS]


def _month(d):
    return d.strftime("%Y-%m")


def _month_add(m, k):
    y, mo = int(m[:4]), int(m[5:7]) - 1 + k
    return "%04d-%02d" % (y + mo // 12, mo % 12 + 1)


def month_days(m, first, end):
    """Days of month m inside first..end."""
    a = _date(m + "-01")
    b = _date(_month_add(m, 1) + "-01") - datetime.timedelta(days=1)
    a, b = max(a, _date(first)), min(b, _date(end))
    return max(0, (b - a).days + 1)


def window(end):
    return {"start": _day(_date(end) - datetime.timedelta(days=WINDOW_DAYS - 1)), "end": str(end),
            "days": WINDOW_DAYS}


# ---------------------------------------------------------------- Search Console

def search_part(by_date, devices, by_query, w):
    """by_date: Search Console rows by date for its whole history; devices:
    rows by device over the window; by_query: rows by date and search over
    the whole history."""
    days = {}
    for r in by_date:
        k = r.get("keys") or []
        if k:
            days[k[0]] = sw._row(r)
    first = min(days) if days else w["start"]
    start = max(w["start"], first)
    n = weekday_counts(start, w["end"])
    clicks, views = [0] * 7, [0] * 7
    for day, r in days.items():
        if start <= day <= w["end"]:
            i = sunday_first(_date(day))
            clicks[i] += r["clicks"]
            views[i] += r["impressions"]
    week = [{"d": i, "n": n[i], "clicks": clicks[i], "views": views[i]} for i in range(7)]
    # Each day's own views and clicks (no row from Google = none that day),
    # by weekday, for the day-by-day test.
    seen, clicked = [[] for _ in range(7)], [[] for _ in range(7)]
    d = _date(start)
    while d <= _date(w["end"]):
        r = days.get(_day(d)) or {"clicks": 0, "impressions": 0}
        seen[sunday_first(d)].append(r["impressions"])
        clicked[sunday_first(d)].append(r["clicks"])
        d += datetime.timedelta(days=1)
    # Month by month, as far back as Google keeps.
    months = {}
    for day, r in days.items():
        if day > w["end"]:
            continue
        m = months.setdefault(day[:7], {"clicks": 0, "views": 0, "pw": 0.0})
        m["clicks"] += r["clicks"]
        m["views"] += r["impressions"]
        m["pw"] += r["position"] * r["impressions"]
    month_list = []
    m = first[:7]
    while m <= w["end"][:7]:
        x = months.get(m) or {"clicks": 0, "views": 0, "pw": 0.0}
        month_list.append({"m": m, "days": month_days(m, first, w["end"]), "clicks": x["clicks"],
                           "views": x["views"], "position": round(x["pw"] / x["views"], 1) if x["views"] else None})
        m = _month_add(m, 1)
    keyed = {x["m"]: x for x in month_list}
    for x in month_list:
        y = keyed.get(_month_add(x["m"], -12))
        x["lastYear"] = ({"clicks": y["clicks"], "views": y["views"], "days": y["days"]}
                         if y and y["days"] >= FULL_MONTH_DAYS else None)
    dev = []
    for r in devices:
        k = (r.get("keys") or [""])[0]
        row = sw._row(r)
        dev.append({"name": SC_DEVICES.get(k, k.title() or "Other"), "clicks": row["clicks"],
                    "views": row["impressions"], "position": row["position"] if row["impressions"] else None})
    dev.sort(key=lambda x: -x["views"])
    phone = next((x for x in dev if x["name"] == "Phone"), {"clicks": 0, "views": 0})
    comp = next((x for x in dev if x["name"] == "Computer"), {"clicks": 0, "views": 0})
    return {
        "first": first, "from": start,
        "week": week,
        "dayViews": ranks_test(seen), "dayClicks": ranks_test(clicked), "dayRate": spread(clicks, views),
        "devices": dev, "deviceRate": two_way(phone["clicks"], phone["views"], comp["clicks"], comp["views"]),
        "months": month_list,
        "seasons": seasons(by_query, month_list, w["end"]),
        "seasonRows": len(by_query), "seasonCapped": len(by_query) >= QUERY_ROWS,
    }


def seasons(rows, months, end):
    """For each kind of work searched often enough: its views each month as a
    share of that month's searches (our own name left out), and the month it
    was most of them. A share, not a count: the new site doubled the views in
    November, which would otherwise read as everything peaking at once."""
    total = {}
    kinds = {}
    for r in rows:
        k = r.get("keys") or []
        if len(k) < 2 or k[0] > end or sw.BRAND.search(k[1]):
            continue
        m, views = k[0][:7], int(r.get("impressions") or 0)
        total[m] = total.get(m, 0) + views
        for name, rx in sw.SERVICES:
            if rx.search(k[1]):
                kinds.setdefault(name, {})
                kinds[name][m] = kinds[name].get(m, 0) + views
    out = []
    for name, by in kinds.items():
        views = sum(by.values())
        if views < SEASON_MIN:
            continue
        line = []
        for x in months:
            all_ = total.get(x["m"], 0)
            share = round(by.get(x["m"], 0) / float(all_), 3) if all_ >= SEASON_MONTH_MIN else None
            line.append({"m": x["m"], "views": by.get(x["m"], 0), "share": share})
        counted = [x for x in line if x["share"] is not None]
        peak = max(counted, key=lambda x: x["share"]) if counted else None
        out.append({"name": name, "views": views, "months": line, "peak": peak["m"] if peak and peak["share"] else None,
                    "monthsCounted": len(counted)})
    out.sort(key=lambda x: -x["views"])
    return out


def read_search(token, w):
    hist = _day(_date(w["end"]) - datetime.timedelta(days=HISTORY_DAYS))
    by_date = sw._sc(token, hist, w["end"], ["date"], 1000)
    devices = sw._sc(token, w["start"], w["end"], ["device"], 10)
    by_query = sw._sc(token, hist, w["end"], ["date", "query"], QUERY_ROWS)
    return search_part(by_date, devices, by_query, w)


# ---------------------------------------------------------------- Google Analytics

def _to_chicago(date_hour):
    """Google Analytics' "YYYYMMDDHH" (the property's own time zone, GA_TZ)
    as a Chicago (date, hour); None for anything else."""
    s = str(date_hour or "")
    if len(s) != 10 or not s.isdigit():
        return None
    try:
        t = datetime.datetime(int(s[:4]), int(s[4:6]), int(s[6:8]), int(s[8:10]))
    except ValueError:
        return None
    if GA_TZ is None:
        t += datetime.timedelta(hours=2)        # Pacific to Central: both keep summer time
        return t.date(), t.hour
    c = t.replace(tzinfo=GA_TZ).astimezone(dg.TZ)
    return c.date(), c.hour


def _device(name):
    n = str(name or "")
    return GA_DEVICES.get(n.lower(), n.title() or "Other")


def analytics_part(visits, acts, devices, acts_devices, months, w, acts_from):
    """visits: [(Chicago date, hour, sessions)]; acts: [(eventName, Chicago
    date, hour, deviceCategory, count)]; devices / acts_devices: Analytics
    rows by deviceCategory over the window / since acts_from; months: rows by
    yearMonth. Visits are judged day by day (ranks_test); forms and taps,
    which the site only counts from acts_from, against the days since then."""
    days = []
    d, last = _date(w["start"]), _date(w["end"])
    while d <= last:
        days.append(d)
        d += datetime.timedelta(days=1)
    per_day = {x: 0 for x in days}
    per_block = {x: [0] * len(HOURS) for x in days}
    for day, hour, n in visits:
        if day in per_day:
            per_day[day] += n
            per_block[day][block_of(hour)] += n
    week_groups = [[per_day[x] for x in days if sunday_first(x) == i] for i in range(7)]
    block_groups = [[per_block[x][b] for x in days] for b in range(len(HOURS))]
    visits_d = [sum(g) for g in week_groups]
    visits_h = [sum(g) for g in block_groups]
    n = weekday_counts(w["start"], w["end"])
    a_from = max(_date(acts_from), _date(w["start"]))
    acts_n = weekday_counts(_day(a_from), w["end"]) if a_from <= last else [0] * 7
    acts_d, acts_h = [0] * 7, [0] * len(HOURS)
    kinds = {k: 0 for k in sw.GA_EVENTS}
    dev = {}
    for r in devices:
        name = _device((r["d"] or [""])[0])
        dev.setdefault(name, {"name": name, "visits": 0, "acts": 0, "since": 0})["visits"] += r["m"][0] if r["m"] else 0
    for r in acts_devices:
        name = _device((r["d"] or [""])[0])
        dev.setdefault(name, {"name": name, "visits": 0, "acts": 0, "since": 0})["since"] += r["m"][0] if r["m"] else 0
    for name, day, hour, device, c in acts:
        if name not in kinds or not a_from <= day <= last:
            continue
        kinds[name] += c
        acts_d[sunday_first(day)] += c
        acts_h[block_of(hour)] += c
        dn = _device(device)
        dev.setdefault(dn, {"name": dn, "visits": 0, "acts": 0, "since": 0})["acts"] += c
    dev_list = sorted(dev.values(), key=lambda x: -x["visits"])
    phone = dev.get("Phone", {"since": 0, "acts": 0})
    comp = dev.get("Computer", {"since": 0, "acts": 0})
    month_list = []
    for r in months:
        m = str((r["d"] or [""])[0])
        if len(m) == 6 and m.isdigit():
            month_list.append({"m": m[:4] + "-" + m[4:], "visits": r["m"][0] if r["m"] else 0})
    month_list.sort(key=lambda x: x["m"])
    keyed = {x["m"]: x for x in month_list}
    for x in month_list:
        y = keyed.get(_month_add(x["m"], -12))
        x["lastYear"] = y["visits"] if y else None
    bh = block_hours()
    return {
        "week": [{"d": i, "n": n[i], "visits": visits_d[i], "acts": acts_d[i]} for i in range(7)],
        "dayVisits": ranks_test(week_groups), "dayActs": spread(acts_d, acts_n),
        "hours": [{"name": HOURS[i][0], "hours": bh[i], "visits": visits_h[i], "acts": acts_h[i]}
                  for i in range(len(HOURS))],
        "hourVisits": ranks_test(block_groups), "hourActs": spread(acts_h, bh),
        "devices": dev_list, "deviceActs": two_way(phone["acts"], phone["since"], comp["acts"], comp["since"]),
        "kinds": [{"event": k, "words": sw.GA_EVENTS[k], "count": kinds[k]} for k in sw.GA_EVENTS],
        "actsFrom": _day(a_from) if a_from <= last else None,
        "months": month_list,
    }


def read_analytics(token, prop, w):
    """Visits and the forms and taps by the hour, read in the property's own
    time zone and turned into Chicago's (from the day before the window, so
    the window's first Chicago hours are in it)."""
    sessions = [{"name": "sessions"}]
    before = _day(_date(w["start"]) - datetime.timedelta(days=1))
    a_from = max(ACTS_FROM, w["start"])
    a_before = _day(_date(a_from) - datetime.timedelta(days=1))

    def devices_since(start):
        return sw._ga(token, prop, {"dateRanges": [{"startDate": start, "endDate": w["end"]}],
                                    "dimensions": [{"name": "deviceCategory"}], "metrics": sessions, "limit": 20})
    hourly = sw._ga(token, prop, {"dateRanges": [{"startDate": before, "endDate": w["end"]}],
                                  "dimensions": [{"name": "dateHour"}], "metrics": sessions, "limit": 10000})
    acts = sw._ga(token, prop, {
        "dateRanges": [{"startDate": a_before, "endDate": w["end"]}], "metrics": [{"name": "eventCount"}],
        "dimensions": [{"name": "eventName"}, {"name": "dateHour"}, {"name": "deviceCategory"}],
        "dimensionFilter": {"filter": {"fieldName": "eventName", "inListFilter": {"values": list(sw.GA_EVENTS)}}},
        "limit": 10000})
    since = _month_add(w["end"][:7], -15) + "-01"
    months = sw._ga(token, prop, {"dateRanges": [{"startDate": since, "endDate": w["end"]}],
                                  "dimensions": [{"name": "yearMonth"}], "metrics": sessions, "limit": 40})
    visits = []
    for r in hourly:
        at = _to_chicago((r["d"] or [""])[0])
        if at:
            visits.append((at[0], at[1], r["m"][0] if r["m"] else 0))
    act_rows = []
    for r in acts:
        name, dh, device = (r["d"] + ["", "", ""])[:3]
        at = _to_chicago(dh)
        if at:
            act_rows.append((name, at[0], at[1], device, r["m"][0] if r["m"] else 0))
    return analytics_part(visits, act_rows, devices_since(w["start"]), devices_since(a_from), months, w, a_from)


# ---------------------------------------------------------------- requests for work

def _chicago(iso):
    try:
        t = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=datetime.timezone.utc)
    return t.astimezone(dg.TZ)


def _email_time(mid):
    """When an email was written (Gmail's own time on it), as an ISO stamp."""
    import receipts
    m = receipts._gmail("/messages/" + mid, {"format": "minimal"})
    ms = int(m.get("internalDate") or 0)
    if not ms:
        return None
    return datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def requests_part(times, w):
    """times: [(Chicago datetime, kind)] of each request in the window."""
    if not times:
        return {"total": 0, "from": None, "week": [], "hours": [], "day": spread([0] * 7, [1] * 7),
                "hour": spread([0] * len(HOURS), block_hours()), "kinds": {}}
    first = min(t for t, _ in times).date()
    start = max(_date(w["start"]), first)
    n = weekday_counts(_day(start), w["end"])
    d, h, kinds = [0] * 7, [0] * len(HOURS), {}
    for t, kind in times:
        d[sunday_first(t.date())] += 1
        h[block_of(t.hour)] += 1
        kinds[kind] = kinds.get(kind, 0) + 1
    bh = block_hours()
    return {"total": len(times), "from": _day(start),
            "week": [{"d": i, "n": n[i], "count": d[i]} for i in range(7)],
            "hours": [{"name": HOURS[i][0], "hours": bh[i], "count": h[i]} for i in range(len(HOURS))],
            "day": spread(d, n), "hour": spread(h, bh), "kinds": kinds}


def read_requests(db, w):
    """Website forms (siteForms: the moment it was sent) and Google Ads
    requests and emails asking for work (when the person wrote; the lead's
    own time is when Job Hub read it, hours later for a look-back). A lead
    made before the email's time was kept has it looked up once and written
    on the lead (fromEmail.sentAt), FILL_MAX at a time."""
    import time
    lo, hi = w["start"], w["end"]
    stop = time.monotonic() + REQUEST_BUDGET_S
    times = []
    for s in db.collection("siteForms").stream():
        t = _chicago((s.to_dict() or {}).get("at"))
        if t and lo <= _day(t.date()) <= hi:
            times.append((t, "form"))
    filled, unknown = 0, 0
    for source, kind in (("google", "google"), ("email", "email")):
        for s in db.collection("customers").where("source", "==", source).stream():
            c = s.to_dict() or {}
            if c.get("mergedInto"):
                continue
            fe = c.get("fromEmail") if isinstance(c.get("fromEmail"), dict) else {}
            if not fe:
                continue
            at = fe.get("sentAt")
            if not at:
                added = _chicago(c.get("addedAt"))
                if added and _day(added.date()) < lo:
                    continue                # read before the window: it can't have been written inside it
                if not fe.get("messageId") or filled >= FILL_MAX or time.monotonic() > stop:
                    unknown += 1
                    continue
                filled += 1
                try:
                    at = _email_time(fe["messageId"])
                except Exception as e:      # noqa: BLE001 -- left for the next month
                    print("seotrends: email time not read:", s.id, e)
                    at = None
                if not at:
                    unknown += 1
                    continue
                try:
                    s.reference.update({"fromEmail.sentAt": at})
                except Exception as e:      # noqa: BLE001 -- counted all the same
                    print("seotrends: email time not kept:", s.id, e)
            t = _chicago(at)
            if t and lo <= _day(t.date()) <= hi:
                times.append((t, kind))
    out = requests_part(times, w)
    out["unknown"] = unknown
    return out


# ---------------------------------------------------------------- the whole thing

def build(db, now=None):
    """Worked out and saved in settings/seoTrends. Raises when Search Console
    can't be read at all; Analytics or the requests failing leaves that part
    saying why."""
    now = now or dg._now()
    token = dg._gmail_access_token(sw.SC_SCOPE)
    end = sw.latest_day(token, now.date())
    w = window(end)
    ref = db.collection(STATE[0]).document(STATE[1])
    state = ref.get().to_dict() or {}
    rep = {"at": now.isoformat(), "month": now.strftime("%Y-%m"), "window": w, "error": None, "errorAt": None}
    if state.get("gaProperty"):
        rep["gaProperty"] = state["gaProperty"]       # a by-hand property survives each month's rewrite
    rep["search"] = read_search(token, w)
    weekly = db.collection(sw.STATE[0]).document(sw.STATE[1]).get().to_dict() or {}
    prop = str(weekly.get("gaProperty") or state.get("gaProperty") or sw.GA_PROPERTY)
    try:
        rep["analytics"] = read_analytics(dg._gmail_access_token(sw.GA_SCOPE), prop, w)
    except sw.NoAccess as e:
        rep["analytics"] = {"off": True, "error": str(e)[:300]}
    except Exception as e:      # noqa: BLE001 -- the rest still comes
        off = "unauthorized_client" in str(e) or "access_denied" in str(e)
        rep["analytics"] = {"off": off, "error": str(e)[:300]}
    try:
        rep["requests"] = read_requests(db, w)
    except Exception as e:      # noqa: BLE001
        print("seotrends: requests not counted:", e)
        rep["requests"] = {"error": str(e)[:200]}
    ref.set(rep)
    return rep


def run(db, now=None):
    """From the FROM_DAY of each month, 7 am to 9 pm, asked at most once an
    hour: the month's trends are worked out once. A failure is kept on the
    record (Media → Website says it) and tried again in an hour."""
    now = now or dg._now()
    if now.day < FROM_DAY or not FROM_HOUR <= now.hour < UNTIL_HOUR:
        return []
    ref = db.collection(STATE[0]).document(STATE[1])
    state = ref.get().to_dict() or {}
    if state.get("month") == now.strftime("%Y-%m"):
        return []           # this month's are in (a failed try keeps the last month's, so it is asked again)
    from google.cloud import firestore as fs
    claim = db.collection("reminderLog").document("seotrends_check")

    @fs.transactional
    def take(tx):
        snap = claim.get(transaction=tx)
        last = ((snap.to_dict() or {}) if snap.exists else {}).get("at")
        if last:
            try:
                if now - datetime.datetime.fromisoformat(last) < datetime.timedelta(minutes=TRY_AGAIN_MIN):
                    return False
            except ValueError:
                pass
        tx.set(claim, {"at": now.isoformat()})
        return True
    if not take(db.transaction()):
        return []
    try:
        build(db, now)
    except Exception as e:      # noqa: BLE001 -- told on the screen; tried again in an hour
        print("seotrends: failed:", e)
        ref.set({"error": str(e)[:300], "errorAt": now.isoformat()}, merge=True)
    return []

#!/usr/bin/env python3
"""
Local server for BOCPD Intraday Stock Predictor.
Serves static files and provides a same-origin /api/chart endpoint
that fetches real-time 5-minute intraday bars directly from Yahoo Finance
without relying on third-party CORS proxies.
"""

import datetime
import http.cookiejar
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8080"))
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
SYMBOL_RE = re.compile(r"^[A-Za-z0-9.\-^=]{1,15}$")

_CACHE_LOCK = threading.Lock()
_YF_SEMAPHORE = threading.Semaphore(1)
_LAST_YF_REQ_TS = {"ts": 0.0}
_YF_COOLDOWN_UNTIL = {"ts": 0.0}
_CHART_CACHE = {}  # (sym, rng, interval, prepost) -> { ts, body }
_EARNINGS_CAL_CACHE = {"ts": 0.0, "by_sym": {}}
_SPLITS_CAL_CACHE = {"ts": 0.0, "by_sym": {}}
_OPTIONS_CACHE = {}  # sym -> { ts, payload }
_OPTIONS_SURFACE_CACHE = {}  # sym -> { ts, payload }
_YF_SESSION = {"ts": 0.0, "crumb": None, "opener": None}


def _pace_yf_request():
    """Polite 150ms spacing between fresh outbound Yahoo requests to avoid 429 bursts."""
    with _CACHE_LOCK:
        now = time.time()
        wait = 0.15 - (now - _LAST_YF_REQ_TS["ts"])
        if wait > 0:
            time.sleep(wait)
        _LAST_YF_REQ_TS["ts"] = time.time()


def _fetch_nasdaq_chart_fallback(symbol: str, interval: str = "5m"):
    """Fallback live intraday bars from Nasdaq public chart API when Yahoo is 429-throttled."""
    if symbol.startswith("^"):
        return None
    encoded_sym = urllib.parse.quote(symbol, safe="")
    for asset_cls in ("stocks", "etf"):
        try:
            ndq = _fetch_json(
                f"https://api.nasdaq.com/api/quote/{encoded_sym}/chart?assetclass={asset_cls}",
                timeout=6.0,
            )
            data = (ndq or {}).get("data") or {}
            pts = data.get("chart") or []
            if len(pts) < 15:
                continue
            step_ms = 60_000 if interval == "1m" else 300_000
            buckets = {}
            for pt in pts:
                x = pt.get("x")
                y = pt.get("y")
                if not x or y is None:
                    continue
                px = float(y)
                b_ts = (int(x) // step_ms) * step_ms
                if b_ts not in buckets:
                    buckets[b_ts] = {"o": px, "h": px, "l": px, "c": px, "v": 1000}
                else:
                    b = buckets[b_ts]
                    b["h"] = max(b["h"], px)
                    b["l"] = min(b["l"], px)
                    b["c"] = px
                    b["v"] += 1000
            keys = sorted(buckets.keys())
            if len(keys) < 15:
                continue
            prev_close_str = str(data.get("previousClose") or "").replace("$", "").replace(",", "").strip()
            last_sale_str = str(data.get("lastSalePrice") or "").replace("$", "").replace(",", "").strip()
            prev_close = float(prev_close_str) if prev_close_str else buckets[keys[0]]["c"]
            last_sale = float(last_sale_str) if last_sale_str else buckets[keys[-1]]["c"]
            yahoo_shape = {
                "chart": {
                    "result": [{
                        "meta": {
                            "currency": "USD",
                            "symbol": symbol,
                            "regularMarketPrice": last_sale,
                            "regularMarketTime": keys[-1] // 1000,
                            "previousClose": prev_close,
                            "chartPreviousClose": prev_close,
                        },
                        "timestamp": [k // 1000 for k in keys],
                        "indicators": {
                            "quote": [{
                                "open": [buckets[k]["o"] for k in keys],
                                "high": [buckets[k]["h"] for k in keys],
                                "low": [buckets[k]["l"] for k in keys],
                                "close": [buckets[k]["c"] for k in keys],
                                "volume": [buckets[k]["v"] for k in keys],
                            }]
                        },
                    }],
                    "error": None,
                }
            }
            return json.dumps(yahoo_shape).encode("utf-8")
        except Exception:
            continue
    return None

BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
}


def _fetch_json(url: str, timeout: float = 6.0):
    headers = dict(BROWSER_HEADERS)
    if "api.nasdaq.com" in url:
        headers["Origin"] = "https://www.nasdaq.com"
        headers["Referer"] = "https://www.nasdaq.com/"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _get_yf_opener_and_crumb(force_refresh: bool = False):
    """OpenBB/yfinance-style cookie + crumb session for Yahoo quoteSummary (cached 30m)."""
    now = time.time()
    with _CACHE_LOCK:
        if (
            not force_refresh
            and _YF_SESSION["crumb"]
            and _YF_SESSION["opener"]
            and (now - _YF_SESSION["ts"] < 1800)
        ):
            return _YF_SESSION["opener"], _YF_SESSION["crumb"]

    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    opener.addheaders = [
        ("User-Agent", BROWSER_HEADERS["User-Agent"]),
        ("Accept", "*/*"),
    ]
    try:
        opener.open("https://fc.yahoo.com", timeout=5.0).read()
    except Exception:
        pass
    crumb = opener.open("https://query1.finance.yahoo.com/v1/test/getcrumb", timeout=5.0).read().decode("utf-8", errors="replace").strip()
    if not crumb or "<" in crumb:
        raise RuntimeError("Invalid Yahoo crumb")

    with _CACHE_LOCK:
        _YF_SESSION["ts"] = now
        _YF_SESSION["crumb"] = crumb
        _YF_SESSION["opener"] = opener
    return opener, crumb


def _fetch_yf_quote_summary(encoded_sym: str):
    """Fetch Yahoo quoteSummary modules (calendarEvents, earningsHistory, summaryDetail, upgradeDowngradeHistory)."""
    modules = "calendarEvents,earningsHistory,summaryDetail,upgradeDowngradeHistory"
    for attempt in range(2):
        try:
            opener, crumb = _get_yf_opener_and_crumb(force_refresh=(attempt == 1))
            url = (
                f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{encoded_sym}"
                f"?modules={modules}&crumb={urllib.parse.quote(crumb, safe='')}"
            )
            with opener.open(url, timeout=7.0) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            res = (data.get("quoteSummary") or {}).get("result") or []
            if res:
                return res[0]
        except Exception:
            if attempt == 1:
                return None
    return None


def _iso_to_nice_date(iso_str: str) -> str:
    try:
        dt = datetime.datetime.strptime(iso_str[:10], "%Y-%m-%d")
        return dt.strftime("%b %-d, %Y") if os.name != "nt" else dt.strftime("%b %d, %Y")
    except Exception:
        return iso_str


def _infer_timing_from_epoch(ts_sec) -> str:
    if not ts_sec:
        return ""
    try:
        et = datetime.datetime.fromtimestamp(int(ts_sec), tz=datetime.timezone.utc) - datetime.timedelta(hours=5)
        if et.hour >= 15:
            return "After Hours"
        if 4 <= et.hour < 10:
            return "Pre-Market"
    except Exception:
        pass
    return ""


def _format_timing(raw_time: str) -> str:
    t = (raw_time or "").lower()
    if "after" in t:
        return "After Hours"
    if "pre" in t or "before" in t:
        return "Pre-Market"
    return ""


def _get_upcoming_earnings_calendar() -> dict:
    """Fetch Nasdaq earnings calendar for yesterday through next 6 days (cached 15m)."""
    now = time.time()
    with _CACHE_LOCK:
        if now - _EARNINGS_CAL_CACHE["ts"] < 900 and _EARNINGS_CAL_CACHE["by_sym"]:
            return _EARNINGS_CAL_CACHE["by_sym"]

    # Build date list centered on US Eastern date (-1d to +6d)
    et_now = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=5)
    dates = [(et_now + datetime.timedelta(days=offset)).date() for offset in range(-1, 7)]

    def fetch_day(d: datetime.date):
        iso = d.isoformat()
        nice = d.strftime("%b %-d, %Y") if os.name != "nt" else d.strftime("%b %d, %Y")
        try:
            data = _fetch_json(f"https://api.nasdaq.com/api/calendar/earnings?date={iso}", timeout=5.0)
            rows = (data.get("data") or {}).get("rows") or []
            out = {}
            for r in rows:
                sym = (r.get("symbol") or "").strip().upper()
                if not sym:
                    continue
                out[sym] = {
                    "date": nice,
                    "isoDate": iso,
                    "timing": _format_timing(r.get("time")),
                    "epsForecast": r.get("epsForecast") or None,
                    "lastYearEps": r.get("lastYearEPS") or None,
                    "fiscalQuarter": r.get("fiscalQuarterEnding") or None,
                    "numEstimates": r.get("noOfEsts") or None,
                    "source": "Nasdaq Calendar",
                }
            return out
        except Exception:
            return {}

    merged = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for day_map in pool.map(fetch_day, dates):
            for sym, info in day_map.items():
                if sym not in merged:
                    merged[sym] = info

    with _CACHE_LOCK:
        _EARNINGS_CAL_CACHE["ts"] = now
        _EARNINGS_CAL_CACHE["by_sym"] = merged
    return merged


def _get_upcoming_splits_calendar() -> dict:
    """Fetch Nasdaq upcoming stock splits calendar (cached 30m)."""
    now = time.time()
    with _CACHE_LOCK:
        if now - _SPLITS_CAL_CACHE["ts"] < 1800 and _SPLITS_CAL_CACHE["by_sym"]:
            return _SPLITS_CAL_CACHE["by_sym"]

    out = {}
    try:
        data = _fetch_json("https://api.nasdaq.com/api/calendar/splits", timeout=5.0)
        rows = (data.get("data") or {}).get("rows") or []
        for r in rows:
            sym = (r.get("symbol") or "").strip().upper()
            if not sym:
                continue
            out.setdefault(sym, []).append({
                "ratio": (r.get("ratio") or "").replace(" ", ""),
                "executionDate": r.get("executionDate") or "",
                "payableDate": r.get("payableDate") or "",
            })
    except Exception:
        pass

    with _CACHE_LOCK:
        _SPLITS_CAL_CACHE["ts"] = now
        _SPLITS_CAL_CACHE["by_sym"] = out
    return out


class StockPredictorHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/favicon.ico":
            self.path = "/favicon.svg"
            super().do_GET()
            return
        if parsed.path == "/api/chart":
            self.handle_chart_proxy(parsed.query)
            return
        if parsed.path == "/api/events":
            self.handle_events_proxy(parsed.query)
            return
        if parsed.path == "/api/options":
            self.handle_options_proxy(parsed.query)
            return
        if parsed.path == "/api/options-surface":
            self.handle_options_surface_proxy(parsed.query)
            return
        super().do_GET()

    def handle_chart_proxy(self, query_string: str):
        params = urllib.parse.parse_qs(query_string)
        symbol = (params.get("symbol", [""])[0] or "").strip().upper()
        rng = params.get("range", ["5d"])[0]
        interval = params.get("interval", ["5m"])[0]
        include_pre_post = params.get("includePrePost", ["true"])[0]

        if not symbol or not SYMBOL_RE.match(symbol):
            self._send_json(400, {"error": "Invalid or missing ticker symbol"})
            return

        if rng not in {"1d", "5d", "1mo"}:
            rng = "5d"
        if interval not in {"1m", "2m", "5m", "15m", "30m", "60m"}:
            interval = "5m"
        include_pre_post = "true" if include_pre_post.lower() == "true" else "false"

        cache_key = (symbol, rng, interval, include_pre_post)
        ttl = 180 if (symbol.startswith("^") or symbol in {"QQQ", "SPY", "XLY", "XLC", "SMH", "IGV", "XLK", "XLF", "XLV", "XLE"}) else 50
        now = time.time()
        with _CACHE_LOCK:
            cached = _CHART_CACHE.get(cache_key)
            if cached and (now - cached["ts"] < ttl):
                body = cached["body"]
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

        encoded_sym = urllib.parse.quote(symbol, safe="")
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded_sym}?range={rng}&interval={interval}&includePrePost={include_pre_post}"

        last_err = None
        hit_429 = False
        if time.time() >= _YF_COOLDOWN_UNTIL["ts"]:
            with _YF_SEMAPHORE:
                if time.time() >= _YF_COOLDOWN_UNTIL["ts"]:
                    try:
                        _pace_yf_request()
                        req = urllib.request.Request(
                            url,
                            headers={
                                "User-Agent": BROWSER_HEADERS["User-Agent"],
                                "Accept": "application/json",
                            },
                        )
                        with urllib.request.urlopen(req, timeout=8) as resp:
                            body = resp.read()
                            with _CACHE_LOCK:
                                _CHART_CACHE[cache_key] = {"ts": time.time(), "body": body}
                            self.send_response(200)
                            self.send_header("Content-Type", "application/json; charset=utf-8")
                            self.send_header("Content-Length", str(len(body)))
                            self.end_headers()
                            self.wfile.write(body)
                            return
                    except urllib.error.HTTPError as exc:
                        last_err = str(exc)
                        if exc.code == 429:
                            hit_429 = True
                            _YF_COOLDOWN_UNTIL["ts"] = time.time() + 12.0
                    except (urllib.error.URLError, TimeoutError, OSError) as exc:
                        last_err = str(exc)
                else:
                    hit_429 = True
                    last_err = "Yahoo temporary rate-limit cooldown"
        else:
            hit_429 = True
            last_err = "Yahoo temporary rate-limit cooldown"

        # Stale-while-rate-limited fallback (up to 30 min)
        with _CACHE_LOCK:
            stale = _CHART_CACHE.get(cache_key)
            if stale and (time.time() - stale["ts"] < 1800):
                body = stale["body"]
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

        # Live Nasdaq Intraday Chart backup if Yahoo is rate-limited
        if hit_429:
            ndq_body = _fetch_nasdaq_chart_fallback(symbol, interval)
            if ndq_body:
                with _CACHE_LOCK:
                    _CHART_CACHE[cache_key] = {"ts": time.time(), "body": ndq_body}
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(ndq_body)))
                self.end_headers()
                self.wfile.write(ndq_body)
                return

        self._send_json(502, {"error": f"Failed to fetch Yahoo Finance data: {last_err}"})

    def handle_events_proxy(self, query_string: str):
        params = urllib.parse.parse_qs(query_string)
        symbol = (params.get("symbol", [""])[0] or "").strip().upper()
        if not symbol or not SYMBOL_RE.match(symbol):
            self._send_json(400, {"error": "Invalid or missing ticker symbol"})
            return

        encoded_sym = urllib.parse.quote(symbol, safe="")

        def fetch_news():
            items = []
            comp = symbol
            try:
                data = _fetch_json(
                    f"https://query1.finance.yahoo.com/v1/finance/search?q={encoded_sym}&newsCount=16&quotesCount=1",
                    timeout=6.0,
                )
                quotes = data.get("quotes") or []
                if quotes and quotes[0].get("shortname"):
                    comp = quotes[0]["shortname"]
                for n in data.get("news") or []:
                    pub_ts = n.get("providerPublishTime")
                    if not pub_ts or not n.get("title"):
                        continue
                    items.append({
                        "id": n.get("uuid") or f"{pub_ts}-{len(items)}",
                        "time": int(pub_ts) * 1000,
                        "title": n.get("title", ""),
                        "publisher": n.get("publisher", ""),
                        "link": n.get("link", ""),
                        "relatedTickers": n.get("relatedTickers") or [],
                    })
            except Exception:
                pass
            return comp, items

        def fetch_yahoo_corp_actions():
            actions = []
            meta_price = None
            div_list = []
            try:
                data = _fetch_json(
                    f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded_sym}?range=5y&interval=1mo&events=div,splits,capitalGain",
                    timeout=6.0,
                )
                res = (data.get("chart") or {}).get("result") or []
                if res:
                    r0 = res[0]
                    meta_price = (r0.get("meta") or {}).get("regularMarketPrice")
                    ev = r0.get("events") or {}
                    for d in (ev.get("dividends") or {}).values():
                        ts = d.get("date")
                        amt = d.get("amount")
                        if ts and amt is not None:
                            div_list.append({"time": int(ts) * 1000, "amount": float(amt)})
                            actions.append({
                                "id": f"div-{ts}",
                                "type": "DIVIDEND",
                                "time": int(ts) * 1000,
                                "amount": float(amt),
                                "title": f"Cash Dividend ${float(amt):.2f}/sh (Ex-Div)",
                            })
                    for sp in (ev.get("splits") or {}).values():
                        ts = sp.get("date")
                        ratio = sp.get("splitRatio") or f"{sp.get('numerator')}:{sp.get('denominator')}"
                        if ts:
                            actions.append({
                                "id": f"split-{ts}",
                                "type": "SPLIT",
                                "time": int(ts) * 1000,
                                "ratio": ratio,
                                "title": f"Stock Split ({ratio})",
                            })
                    for cg in (ev.get("capitalGains") or {}).values():
                        ts = cg.get("date")
                        amt = cg.get("amount")
                        if ts and amt is not None:
                            actions.append({
                                "id": f"capgain-{ts}",
                                "type": "CAPGAIN",
                                "time": int(ts) * 1000,
                                "amount": float(amt),
                                "title": f"Capital Gain Distribution ${float(amt):.2f}/sh",
                            })
            except Exception:
                pass
            div_list.sort(key=lambda x: x["time"])
            actions.sort(key=lambda x: x["time"], reverse=True)
            return actions, div_list, meta_price

        def fetch_analyst_earnings():
            try:
                edata = _fetch_json(f"https://api.nasdaq.com/api/analyst/{encoded_sym}/earnings-date", timeout=5.0)
                ann = (edata.get("data") or {}).get("announcement") or ""
                if ":" in ann:
                    date_part = ann.split(":", 1)[1].strip()
                    if date_part:
                        return {"date": date_part, "source": "Nasdaq Analyst"}
            except Exception:
                pass
            return None

        def fetch_nasdaq_summary():
            try:
                sdata = _fetch_json(f"https://api.nasdaq.com/api/quote/{encoded_sym}/summary?assetclass=stocks", timeout=5.0)
                sd = (sdata.get("data") or {}).get("summaryData") or {}
                def clean(key):
                    v = (sd.get(key) or {}).get("value")
                    return None if not v or v in ("N/A", "NA", "--") else v
                return {
                    "exDividendDate": clean("ExDividendDate"),
                    "annualized": clean("AnnualizedDividend"),
                    "yieldPct": clean("Yield"),
                    "paymentDate": clean("DividendPaymentDate"),
                }
            except Exception:
                return {}

        def fetch_nasdaq_surprises():
            out = []
            try:
                sdata = _fetch_json(f"https://api.nasdaq.com/api/company/{encoded_sym}/earnings-surprise", timeout=5.0)
                rows = ((sdata.get("data") or {}).get("earningsSurpriseTable") or {}).get("rows") or []
                for r in reversed(rows[:4]):
                    pct_str = str(r.get("percentageSurprise") or "").replace("%", "").strip()
                    try:
                        s_raw = float(pct_str) / 100.0
                    except Exception:
                        s_raw = None
                    e_act = r.get("eps")
                    e_est = r.get("consensusForecast")
                    if e_act is not None or s_raw is not None:
                        out.append({
                            "quarter": r.get("fiscalQtrEnd") or r.get("dateReported"),
                            "epsActual": f"${e_act}" if e_act is not None and not str(e_act).startswith("$") else str(e_act or ""),
                            "epsEstimate": f"${e_est}" if e_est is not None and not str(e_est).startswith("$") else str(e_est or ""),
                            "surprisePct": f"{pct_str}%" if pct_str else None,
                            "surpriseRaw": s_raw,
                        })
            except Exception:
                pass
            return out

        with ThreadPoolExecutor(max_workers=8) as pool:
            f_news = pool.submit(fetch_news)
            f_corp = pool.submit(fetch_yahoo_corp_actions)
            f_qsum = pool.submit(_fetch_yf_quote_summary, encoded_sym)
            f_cal_earn = pool.submit(_get_upcoming_earnings_calendar)
            f_ana_earn = pool.submit(fetch_analyst_earnings)
            f_nsum = pool.submit(fetch_nasdaq_summary)
            f_nsurp = pool.submit(fetch_nasdaq_surprises)
            f_splits = pool.submit(_get_upcoming_splits_calendar)

            company_name, news_items = f_news.result()
            corp_actions, div_list, meta_price = f_corp.result()
            qsum = f_qsum.result() or {}
            cal_earn_map = f_cal_earn.result()
            ana_earn = f_ana_earn.result()
            nsum = f_nsum.result()
            ndq_surprises = f_nsurp.result()
            upcoming_splits = f_splits.result().get(symbol) or []

        # Extract OpenBB/Yahoo quoteSummary earnings, surprises, dividends & analyst actions
        yf_cal = qsum.get("calendarEvents") or {}
        yf_earn = yf_cal.get("earnings") or {}
        yf_sd = qsum.get("summaryDetail") or {}
        yf_ehist = (qsum.get("earningsHistory") or {}).get("history") or []
        yf_upgrades = (qsum.get("upgradeDowngradeHistory") or {}).get("history") or []

        last_surprise = None
        surprise_history = []
        if yf_ehist:
            for q in yf_ehist[-4:]:
                s_raw = (q.get("surprisePercent") or {}).get("raw")
                s_fmt = (q.get("surprisePercent") or {}).get("fmt")
                e_act = (q.get("epsActual") or {}).get("fmt")
                e_est = (q.get("epsEstimate") or {}).get("fmt")
                q_end = (q.get("quarter") or {}).get("fmt")
                if s_raw is not None or s_fmt or e_act:
                    surprise_history.append({
                        "quarter": q_end,
                        "epsActual": f"${e_act}" if e_act and not str(e_act).startswith("$") else e_act,
                        "epsEstimate": f"${e_est}" if e_est and not str(e_est).startswith("$") else e_est,
                        "surprisePct": s_fmt,
                        "surpriseRaw": float(s_raw) if s_raw is not None else None,
                    })
            if surprise_history:
                last_surprise = surprise_history[-1]
        elif ndq_surprises:
            surprise_history = ndq_surprises[-4:]
            last_surprise = surprise_history[-1]

        # Build unified Earnings info: merge Nasdaq Calendar (exact same-day timing) + Yahoo quoteSummary (universal coverage + revenue/EPS consensus)
        cal_entry = cal_earn_map.get(symbol)
        yf_edates = yf_earn.get("earningsDate") or []
        yf_iso = yf_edates[0].get("fmt") if yf_edates else None
        yf_raw_ts = yf_edates[0].get("raw") if yf_edates else None
        yf_eps_avg = (yf_earn.get("earningsAverage") or {}).get("fmt")
        yf_rev_avg = (yf_earn.get("revenueAverage") or {}).get("fmt")
        yf_is_est = yf_earn.get("isEarningsDateEstimate")

        earnings_info = None
        if cal_entry or yf_iso or ana_earn or surprise_history:
            iso_date = (cal_entry or {}).get("isoDate") or yf_iso
            nice_date = (
                (cal_entry or {}).get("date")
                or (_iso_to_nice_date(yf_iso) if yf_iso else None)
                or (ana_earn or {}).get("date")
                or (f"Post-Earnings ({last_surprise.get('quarter')})" if last_surprise else None)
            )
            timing = (cal_entry or {}).get("timing") or _infer_timing_from_epoch(yf_raw_ts)
            eps_fc = None
            if yf_eps_avg:
                eps_fc = f"${yf_eps_avg}" if not str(yf_eps_avg).startswith("$") else str(yf_eps_avg)
            elif (cal_entry or {}).get("epsForecast"):
                eps_fc = cal_entry["epsForecast"]

            earnings_info = {
                "date": nice_date,
                "isoDate": iso_date,
                "timing": timing,
                "epsForecast": eps_fc,
                "revenueForecast": yf_rev_avg,
                "lastYearEps": (cal_entry or {}).get("lastYearEps"),
                "fiscalQuarter": (cal_entry or {}).get("fiscalQuarter"),
                "isEstimate": bool(yf_is_est) if (yf_is_est is not None and not cal_entry) else False,
                "lastSurprise": last_surprise,
                "surpriseHistory": surprise_history,
                "source": "Yahoo + Nasdaq" if (cal_entry and yf_iso) else ("Nasdaq Calendar" if cal_entry else ("Yahoo Finance" if yf_iso else "Nasdaq Earnings")),
            }

        earnings_date_str = earnings_info.get("date") if earnings_info else None

        # Merge recent Wall Street analyst upgrades/downgrades (last 45 days) as corporate catalyst items
        now_sec = time.time()
        for ug in yf_upgrades[:8]:
            ep = ug.get("epochGradeDate")
            firm = ug.get("firm") or ""
            to_g = ug.get("toGrade") or ""
            from_g = ug.get("fromGrade") or ""
            act = (ug.get("action") or "").lower()
            pt_act = ug.get("priceTargetAction") or ""
            cur_pt = ug.get("currentPriceTarget")
            pri_pt = ug.get("priorPriceTarget")
            if not ep or not firm:
                continue
            if now_sec - int(ep) > 90 * 86400:
                continue
            action_word = {
                "up": "Upgrades",
                "down": "Downgrades",
                "init": "Initiates",
                "reit": "Reiterates",
                "main": "Maintains",
            }.get(act, pt_act or "Rates")
            pt_part = ""
            if cur_pt and pri_pt and cur_pt != pri_pt:
                pt_part = f" · PT ${pri_pt:.0f}→${cur_pt:.0f}"
            elif cur_pt:
                pt_part = f" · PT ${cur_pt:.0f}"
            grade_part = f"{from_g}→{to_g}" if (from_g and to_g and from_g != to_g) else to_g
            sent = 0.0
            if act == "up" or (cur_pt and pri_pt and cur_pt > pri_pt):
                sent = 0.65 if act == "up" else 0.35
            elif act == "down" or (cur_pt and pri_pt and cur_pt < pri_pt):
                sent = -0.65 if act == "down" else -0.35
            corp_actions.append({
                "id": f"analyst-{ep}-{firm[:10]}",
                "type": "ANALYST",
                "time": int(ep) * 1000,
                "sentiment": sent,
                "title": f"{firm} {action_word} {grade_part}{pt_part}".strip(),
                "publisher": firm,
            })

        # Merge upcoming splits from Nasdaq calendar
        for usp in upcoming_splits:
            ex_str = usp.get("executionDate") or ""
            ratio = usp.get("ratio") or ""
            try:
                dt = datetime.datetime.strptime(ex_str, "%m/%d/%Y").replace(tzinfo=datetime.timezone.utc)
                ts_ms = int(dt.timestamp() * 1000)
            except Exception:
                ts_ms = int(time.time() * 1000)
            corp_actions.insert(0, {
                "id": f"usplit-{ex_str}-{ratio}",
                "type": "SPLIT",
                "upcoming": True,
                "time": ts_ms,
                "ratio": ratio,
                "title": f"Upcoming Stock Split ({ratio}) · Exec {ex_str}",
            })

        corp_actions.sort(key=lambda x: x["time"], reverse=True)

        # Build unified Dividend Summary (Yahoo quoteSummary + Nasdaq summary + Yahoo trailing 12m fallback)
        div_info = None
        last_div = div_list[-1] if div_list else None
        now_ms = int(time.time() * 1000)
        one_year_ms = 366 * 24 * 60 * 60 * 1000
        ttm_divs = [d for d in div_list if now_ms - d["time"] <= one_year_ms and d["time"] <= now_ms]
        ttm_sum = sum(d["amount"] for d in ttm_divs)

        yf_div_rate = (yf_sd.get("dividendRate") or {}).get("fmt")
        yf_div_yield = (yf_sd.get("dividendYield") or {}).get("fmt")
        yf_ex_div_iso = (yf_cal.get("exDividendDate") or {}).get("fmt")
        yf_pay_iso = (yf_cal.get("dividendDate") or {}).get("fmt")

        if yf_div_rate or yf_ex_div_iso or nsum.get("annualized") or nsum.get("exDividendDate") or last_div:
            ann_str = (
                (f"${yf_div_rate}" if yf_div_rate and not str(yf_div_rate).startswith("$") else yf_div_rate)
                or nsum.get("annualized")
                or (f"${ttm_sum:.2f}" if ttm_sum > 0 else None)
            )
            yld_str = yf_div_yield or nsum.get("yieldPct")
            if (not yld_str or yld_str == "0.00%") and ttm_sum > 0 and meta_price and meta_price > 0:
                yld_str = f"{(ttm_sum / meta_price) * 100:.2f}%"
            ex_div_str = (
                (_iso_to_nice_date(yf_ex_div_iso) if yf_ex_div_iso else None)
                or nsum.get("exDividendDate")
            )
            if not ex_div_str and last_div:
                dt_ex = datetime.datetime.fromtimestamp(last_div["time"] / 1000, tz=datetime.timezone.utc)
                ex_div_str = dt_ex.strftime("%b %-d, %Y") if os.name != "nt" else dt_ex.strftime("%b %d, %Y")
            pay_date_str = (
                (_iso_to_nice_date(yf_pay_iso) if yf_pay_iso else None)
                or nsum.get("paymentDate")
            )
            freq = None
            if len(ttm_divs) >= 10:
                freq = "Monthly"
            elif len(ttm_divs) >= 3:
                freq = "Quarterly"
            elif len(ttm_divs) == 2:
                freq = "Semi-Annual"
            elif len(ttm_divs) == 1:
                freq = "Annual"
            div_info = {
                "annualized": ann_str,
                "yieldPct": yld_str,
                "exDividendDate": ex_div_str,
                "exDividendIso": yf_ex_div_iso,
                "paymentDate": pay_date_str,
                "lastAmount": last_div["amount"] if last_div else None,
                "lastExTime": last_div["time"] if last_div else None,
                "frequency": freq,
            }

        self._send_json(200, {
            "symbol": symbol,
            "companyName": company_name,
            "earnings": earnings_info,
            "earningsDate": earnings_date_str,
            "dividendInfo": div_info,
            "corporateActions": corp_actions[:20],
            "news": news_items,
        })

    def handle_options_proxy(self, query_string: str):
        params = urllib.parse.parse_qs(query_string)
        symbol = (params.get("symbol", [""])[0] or "").strip().upper()
        if not symbol or not SYMBOL_RE.match(symbol):
            self._send_json(400, {"error": "Invalid or missing ticker symbol"})
            return

        now = time.time()
        with _CACHE_LOCK:
            cached = _OPTIONS_CACHE.get(symbol)
            if cached and (now - cached["ts"] < 300):
                self._send_json(200, cached["payload"])
                return

        def _parse_num(v):
            if v is None:
                return 0.0
            s = str(v).replace(",", "").replace("$", "").strip()
            if not s or s == "--":
                return 0.0
            try:
                return float(s)
            except Exception:
                return 0.0

        # 1. Primary: Nasdaq public option-chain API (fast, reliable, avoids Yahoo crumb 429s)
        encoded_sym = urllib.parse.quote(symbol, safe="")
        for asset_cls in ("stocks", "etf"):
            try:
                ndq = _fetch_json(
                    f"https://api.nasdaq.com/api/quote/{encoded_sym}/option-chain?assetclass={asset_cls}&limit=80&money=at",
                    timeout=6.0,
                )
                data = (ndq or {}).get("data") or {}
                rows = (data.get("table") or {}).get("rows") or []
                if not rows:
                    continue

                spot = None
                lt = str(data.get("lastTrade") or "")
                m_spot = re.search(r"\$([0-9,]+\.?\d*)", lt)
                if m_spot:
                    spot = _parse_num(m_spot.group(1))

                exp_ts = None
                calls = []
                puts = []
                started_exp = False
                for r in rows:
                    grp = (r.get("expirygroup") or "").strip()
                    if grp:
                        if started_exp and calls:
                            break  # keep nearest expiration group only
                        started_exp = True
                        try:
                            dt = datetime.datetime.strptime(grp, "%B %d, %Y").replace(
                                hour=21, tzinfo=datetime.timezone.utc
                            )
                            exp_ts = int(dt.timestamp())
                        except Exception:
                            exp_ts = int(now + 4 * 86400)
                        continue
                    strike = _parse_num(r.get("strike"))
                    if strike <= 0:
                        continue
                    calls.append({
                        "strike": strike,
                        "last": _parse_num(r.get("c_Last")),
                        "bid": _parse_num(r.get("c_Bid")),
                        "ask": _parse_num(r.get("c_Ask")),
                        "vol": int(_parse_num(r.get("c_Volume"))),
                        "oi": int(_parse_num(r.get("c_Openinterest"))),
                        "iv": 0,
                    })
                    puts.append({
                        "strike": strike,
                        "last": _parse_num(r.get("p_Last")),
                        "bid": _parse_num(r.get("p_Bid")),
                        "ask": _parse_num(r.get("p_Ask")),
                        "vol": int(_parse_num(r.get("p_Volume"))),
                        "oi": int(_parse_num(r.get("p_Openinterest"))),
                        "iv": 0,
                    })

                if calls and puts:
                    payload = {
                        "symbol": symbol,
                        "available": True,
                        "source": "Nasdaq Options",
                        "spot": spot,
                        "expirationDate": exp_ts or int(now + 4 * 86400),
                        "calls": calls,
                        "puts": puts,
                        "fetchedAt": int(now * 1000),
                    }
                    with _CACHE_LOCK:
                        _OPTIONS_CACHE[symbol] = {"ts": now, "payload": payload}
                    self._send_json(200, payload)
                    return
            except Exception:
                continue

        # 2. Fallback: Yahoo v7 options chain via cookie+crumb
        raw = None
        with _YF_SEMAPHORE:
            for attempt in range(2):
                try:
                    _pace_yf_request()
                    opener, crumb = _get_yf_opener_and_crumb(force_refresh=(attempt == 1))
                    url = (
                        f"https://query2.finance.yahoo.com/v7/finance/options/{encoded_sym}"
                        f"?crumb={urllib.parse.quote(crumb, safe='')}"
                    )
                    with opener.open(url, timeout=7.0) as resp:
                        raw = json.loads(resp.read().decode("utf-8", errors="replace"))
                    break
                except Exception:
                    if attempt == 1:
                        raw = None

        chain_res = ((raw or {}).get("optionChain") or {}).get("result") or []
        if not chain_res:
            self._send_json(200, {"symbol": symbol, "available": False, "calls": [], "puts": []})
            return

        r0 = chain_res[0]
        quote = r0.get("quote") or {}
        spot = quote.get("regularMarketPrice") or quote.get("postMarketPrice") or quote.get("preMarketPrice")
        opts = (r0.get("options") or [{}])[0]
        exp_ts = opts.get("expirationDate") or ((r0.get("expirationDates") or [None])[0])

        def compact_legs(legs):
            out = []
            for c in legs or []:
                strike = c.get("strike")
                if strike is None:
                    continue
                if spot and spot > 0 and (strike < spot * 0.72 or strike > spot * 1.28):
                    continue
                out.append({
                    "strike": strike,
                    "last": c.get("lastPrice"),
                    "bid": c.get("bid"),
                    "ask": c.get("ask"),
                    "vol": c.get("volume") or 0,
                    "oi": c.get("openInterest") or 0,
                    "iv": c.get("impliedVolatility") or 0,
                })
            return out

        payload = {
            "symbol": symbol,
            "available": True,
            "spot": spot,
            "expirationDate": exp_ts,
            "calls": compact_legs(opts.get("calls")),
            "puts": compact_legs(opts.get("puts")),
            "fetchedAt": int(now * 1000),
        }
        with _CACHE_LOCK:
            _OPTIONS_CACHE[symbol] = {"ts": now, "payload": payload}
        self._send_json(200, payload)

    def handle_options_surface_proxy(self, query_string: str):
        """Fetch multi-expiration options chain surface (up to ~12 expiries) for the Calm Options Surface."""
        params = urllib.parse.parse_qs(query_string)
        symbol = (params.get("symbol", [""])[0] or "").strip().upper()
        if not symbol or not SYMBOL_RE.match(symbol):
            self._send_json(400, {"error": "Invalid or missing ticker symbol"})
            return

        now = time.time()
        with _CACHE_LOCK:
            cached = _OPTIONS_SURFACE_CACHE.get(symbol)
            if cached and (now - cached["ts"] < 300):
                self._send_json(200, cached["payload"])
                return

        def _parse_num(v):
            if v is None:
                return 0.0
            s = str(v).replace(",", "").replace("$", "").strip()
            if not s or s == "--":
                return 0.0
            try:
                return float(s)
            except Exception:
                return 0.0

        def _parse_signed(v):
            if v is None:
                return None
            s = str(v).replace(",", "").replace("$", "").strip()
            if not s or s == "--":
                return None
            try:
                return float(s)
            except Exception:
                return None

        encoded_sym = urllib.parse.quote(symbol, safe="")

        def _group_rows_by_exp(rows, spot_hint):
            groups = {}
            cur_label = None
            cur_ts = None
            for r in rows or []:
                grp = (r.get("expirygroup") or "").strip()
                if grp:
                    cur_label = grp
                    try:
                        dt = datetime.datetime.strptime(grp, "%B %d, %Y").replace(
                            hour=21, tzinfo=datetime.timezone.utc
                        )
                        cur_ts = int(dt.timestamp())
                    except Exception:
                        cur_ts = None
                    if cur_ts and cur_ts not in groups:
                        groups[cur_ts] = {"expirationDate": cur_ts, "label": cur_label, "calls": [], "puts": []}
                    continue
                if not cur_ts:
                    continue
                strike = _parse_num(r.get("strike"))
                if strike <= 0:
                    continue
                if spot_hint and spot_hint > 0 and (strike < spot_hint * 0.62 or strike > spot_hint * 1.42):
                    continue
                g = groups[cur_ts]
                g["calls"].append({
                    "strike": strike,
                    "last": _parse_num(r.get("c_Last")),
                    "bid": _parse_num(r.get("c_Bid")),
                    "ask": _parse_num(r.get("c_Ask")),
                    "change": _parse_signed(r.get("c_Change")),
                    "vol": int(_parse_num(r.get("c_Volume"))),
                    "oi": int(_parse_num(r.get("c_Openinterest"))),
                })
                g["puts"].append({
                    "strike": strike,
                    "last": _parse_num(r.get("p_Last")),
                    "bid": _parse_num(r.get("p_Bid")),
                    "ask": _parse_num(r.get("p_Ask")),
                    "change": _parse_signed(r.get("p_Change")),
                    "vol": int(_parse_num(r.get("p_Volume"))),
                    "oi": int(_parse_num(r.get("p_Openinterest"))),
                })
            return groups

        # 1. Primary: Nasdaq option-chain across monthly date ranges in parallel
        for asset_cls in ("stocks", "etf"):
            try:
                first = _fetch_json(
                    f"https://api.nasdaq.com/api/quote/{encoded_sym}/option-chain?assetclass={asset_cls}&limit=250&money=at",
                    timeout=6.0,
                )
                data0 = (first or {}).get("data") or {}
                rows0 = (data0.get("table") or {}).get("rows") or []
                if not rows0:
                    continue

                spot = None
                lt = str(data0.get("lastTrade") or "")
                m_spot = re.search(r"\$([0-9,]+\.?\d*)", lt)
                if m_spot:
                    spot = _parse_num(m_spot.group(1))

                filters = ((data0.get("filterlist") or {}).get("fromdate") or {}).get("filter") or []
                # Pick up to 8 month buckets spread across near-term weeklies to ~1y LEAPs
                month_ranges = []
                for f in filters:
                    val = str(f.get("value") or "")
                    if "|" in val:
                        parts = val.split("|", 1)
                        if len(parts) == 2 and parts[0] and parts[1]:
                            month_ranges.append((parts[0], parts[1]))

                selected_ranges = []
                if len(month_ranges) <= 8:
                    selected_ranges = month_ranges
                else:
                    # Keep first 4 near-term months + 4 evenly spaced longer-dated months
                    selected_ranges = list(month_ranges[:4])
                    rest = month_ranges[4:]
                    idxs = sorted({int(round(i * (len(rest) - 1) / 3)) for i in range(4)})
                    for idx in idxs:
                        selected_ranges.append(rest[idx])

                def fetch_range(rng_pair):
                    f_d, t_d = rng_pair
                    try:
                        # Single-expiry month vs multi-expiry month
                        lim = 500 if f_d != t_d else 200
                        d = _fetch_json(
                            f"https://api.nasdaq.com/api/quote/{encoded_sym}/option-chain"
                            f"?assetclass={asset_cls}&limit={lim}&fromdate={f_d}&todate={t_d}",
                            timeout=6.0,
                        )
                        return (((d or {}).get("data") or {}).get("table") or {}).get("rows") or []
                    except Exception:
                        return []

                merged_groups = _group_rows_by_exp(rows0, spot)
                if selected_ranges:
                    with ThreadPoolExecutor(max_workers=3) as pool:
                        for rows_batch in pool.map(fetch_range, selected_ranges):
                            batch_groups = _group_rows_by_exp(rows_batch, spot)
                            for ts_k, g in batch_groups.items():
                                # Prefer the wider strike coverage from unfiltered range fetch
                                prev = merged_groups.get(ts_k)
                                if not prev or len(g["calls"]) > len(prev["calls"]):
                                    merged_groups[ts_k] = g

                # Sort expirations chronologically and pick up to 12 well-spaced expiries
                valid_exps = [
                    g for g in merged_groups.values()
                    if g["expirationDate"] >= int(now) - 43200 and len(g["calls"]) >= 5
                ]
                valid_exps.sort(key=lambda g: g["expirationDate"])

                if len(valid_exps) > 12:
                    # Keep up to 5 near-term expirations + 7 evenly spaced further-out expirations
                    chosen = valid_exps[:5]
                    tail = valid_exps[5:]
                    tail_idxs = sorted({int(round(i * (len(tail) - 1) / 6)) for i in range(7)})
                    for idx in tail_idxs:
                        chosen.append(tail[idx])
                    valid_exps = chosen

                if valid_exps:
                    payload = {
                        "symbol": symbol,
                        "available": True,
                        "source": "Nasdaq Options Surface",
                        "spot": spot,
                        "expirations": valid_exps,
                        "fetchedAt": int(now * 1000),
                    }
                    with _CACHE_LOCK:
                        _OPTIONS_SURFACE_CACHE[symbol] = {"ts": now, "payload": payload}
                    self._send_json(200, payload)
                    return
            except Exception:
                continue

        # 2. Fallback: Yahoo v7 multi-expiration options chain via cookie+crumb
        try:
            with _YF_SEMAPHORE:
                _pace_yf_request()
                opener, crumb = _get_yf_opener_and_crumb(force_refresh=False)
                q_crumb = urllib.parse.quote(crumb, safe="")
                base_url = f"https://query2.finance.yahoo.com/v7/finance/options/{encoded_sym}?crumb={q_crumb}"
                with opener.open(base_url, timeout=7.0) as resp:
                    raw0 = json.loads(resp.read().decode("utf-8", errors="replace"))
            chain0 = ((raw0 or {}).get("optionChain") or {}).get("result") or []
            if chain0:
                r0 = chain0[0]
                quote = r0.get("quote") or {}
                spot = quote.get("regularMarketPrice") or quote.get("postMarketPrice") or quote.get("preMarketPrice")
                all_dates = [d for d in (r0.get("expirationDates") or []) if d >= int(now) - 43200]
                if len(all_dates) > 10:
                    chosen_dates = all_dates[:4]
                    tail = all_dates[4:]
                    idxs = sorted({int(round(i * (len(tail) - 1) / 5)) for i in range(6)})
                    for idx in idxs:
                        chosen_dates.append(tail[idx])
                else:
                    chosen_dates = all_dates

                def _compact_yf(legs):
                    out = []
                    for c in legs or []:
                        k = c.get("strike")
                        if k is None:
                            continue
                        if spot and spot > 0 and (k < spot * 0.65 or k > spot * 1.38):
                            continue
                        out.append({
                            "strike": k,
                            "last": c.get("lastPrice") or 0,
                            "bid": c.get("bid") or 0,
                            "ask": c.get("ask") or 0,
                            "change": c.get("change"),
                            "vol": c.get("volume") or 0,
                            "oi": c.get("openInterest") or 0,
                        })
                    return out

                exps_out = []
                first_opt = (r0.get("options") or [{}])[0]
                first_exp = first_opt.get("expirationDate")
                if first_exp:
                    dt0 = datetime.datetime.fromtimestamp(int(first_exp), tz=datetime.timezone.utc)
                    exps_out.append({
                        "expirationDate": int(first_exp),
                        "label": dt0.strftime("%B %d, %Y"),
                        "calls": _compact_yf(first_opt.get("calls")),
                        "puts": _compact_yf(first_opt.get("puts")),
                    })

                for d_ts in chosen_dates:
                    if first_exp and int(d_ts) == int(first_exp):
                        continue
                    try:
                        with _YF_SEMAPHORE:
                            _pace_yf_request()
                            u_d = f"https://query2.finance.yahoo.com/v7/finance/options/{encoded_sym}?date={int(d_ts)}&crumb={q_crumb}"
                            with opener.open(u_d, timeout=6.0) as resp:
                                rd = json.loads(resp.read().decode("utf-8", errors="replace"))
                        res_d = ((rd or {}).get("optionChain") or {}).get("result") or []
                        if not res_d:
                            continue
                        opt_d = (res_d[0].get("options") or [{}])[0]
                        dt_d = datetime.datetime.fromtimestamp(int(d_ts), tz=datetime.timezone.utc)
                        exps_out.append({
                            "expirationDate": int(d_ts),
                            "label": dt_d.strftime("%B %d, %Y"),
                            "calls": _compact_yf(opt_d.get("calls")),
                            "puts": _compact_yf(opt_d.get("puts")),
                        })
                    except Exception:
                        continue

                exps_out.sort(key=lambda g: g["expirationDate"])
                if exps_out:
                    payload = {
                        "symbol": symbol,
                        "available": True,
                        "source": "Yahoo Options Surface",
                        "spot": spot,
                        "expirations": exps_out,
                        "fetchedAt": int(now * 1000),
                    }
                    with _CACHE_LOCK:
                        _OPTIONS_SURFACE_CACHE[symbol] = {"ts": now, "payload": payload}
                    self._send_json(200, payload)
                    return
        except Exception:
            pass

        self._send_json(200, {"symbol": symbol, "available": False, "expirations": []})

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        sys.stderr.write(f"[server] {self.address_string()} - {format % args}\n")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), StockPredictorHandler)
    print(f"Serving BOCPD Stock Predictor at http://localhost:{PORT} (with /api/chart live Yahoo proxy)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

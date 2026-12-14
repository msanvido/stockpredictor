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
_EARNINGS_CAL_CACHE = {"ts": 0.0, "by_sym": {}}
_SPLITS_CAL_CACHE = {"ts": 0.0, "by_sym": {}}
_YF_SESSION = {"ts": 0.0, "crumb": None, "opener": None}

BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept": "application/json",
}


def _fetch_json(url: str, timeout: float = 6.0):
    req = urllib.request.Request(url, headers=BROWSER_HEADERS)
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
        if parsed.path == "/api/chart":
            self.handle_chart_proxy(parsed.query)
            return
        if parsed.path == "/api/events":
            self.handle_events_proxy(parsed.query)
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

        encoded_sym = urllib.parse.quote(symbol, safe="")
        urls = [
            f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded_sym}?range={rng}&interval={interval}&includePrePost={include_pre_post}",
            f"https://query2.finance.yahoo.com/v8/finance/chart/{encoded_sym}?range={rng}&interval={interval}&includePrePost={include_pre_post}",
        ]

        last_err = None
        for url in urls:
            try:
                req = urllib.request.Request(
                    url,
                    headers={
                        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
                        "Accept": "application/json",
                    },
                )
                with urllib.request.urlopen(req, timeout=8) as resp:
                    body = resp.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                last_err = str(exc)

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

        with ThreadPoolExecutor(max_workers=7) as pool:
            f_news = pool.submit(fetch_news)
            f_corp = pool.submit(fetch_yahoo_corp_actions)
            f_qsum = pool.submit(_fetch_yf_quote_summary, encoded_sym)
            f_cal_earn = pool.submit(_get_upcoming_earnings_calendar)
            f_ana_earn = pool.submit(fetch_analyst_earnings)
            f_nsum = pool.submit(fetch_nasdaq_summary)
            f_splits = pool.submit(_get_upcoming_splits_calendar)

            company_name, news_items = f_news.result()
            corp_actions, div_list, meta_price = f_corp.result()
            qsum = f_qsum.result() or {}
            cal_earn_map = f_cal_earn.result()
            ana_earn = f_ana_earn.result()
            nsum = f_nsum.result()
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

        # Build unified Earnings info: merge Nasdaq Calendar (exact same-day timing) + Yahoo quoteSummary (universal coverage + revenue/EPS consensus)
        cal_entry = cal_earn_map.get(symbol)
        yf_edates = yf_earn.get("earningsDate") or []
        yf_iso = yf_edates[0].get("fmt") if yf_edates else None
        yf_raw_ts = yf_edates[0].get("raw") if yf_edates else None
        yf_eps_avg = (yf_earn.get("earningsAverage") or {}).get("fmt")
        yf_rev_avg = (yf_earn.get("revenueAverage") or {}).get("fmt")
        yf_is_est = yf_earn.get("isEarningsDateEstimate")

        earnings_info = None
        if cal_entry or yf_iso or ana_earn:
            iso_date = (cal_entry or {}).get("isoDate") or yf_iso
            nice_date = (
                (cal_entry or {}).get("date")
                or (_iso_to_nice_date(yf_iso) if yf_iso else None)
                or (ana_earn or {}).get("date")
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
                "source": "Yahoo + Nasdaq" if (cal_entry and yf_iso) else ("Nasdaq Calendar" if cal_entry else ("Yahoo Finance" if yf_iso else "Nasdaq Analyst")),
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

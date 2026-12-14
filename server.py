#!/usr/bin/env python3
"""
Local server for BOCPD Intraday Stock Predictor.
Serves static files and provides a same-origin /api/chart endpoint
that fetches real-time 5-minute intraday bars directly from Yahoo Finance
without relying on third-party CORS proxies.
"""

import datetime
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

BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept": "application/json",
}


def _fetch_json(url: str, timeout: float = 6.0):
    req = urllib.request.Request(url, headers=BROWSER_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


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
                    self.send_header("Cache-Control", "no-store")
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

        with ThreadPoolExecutor(max_workers=6) as pool:
            f_news = pool.submit(fetch_news)
            f_corp = pool.submit(fetch_yahoo_corp_actions)
            f_cal_earn = pool.submit(_get_upcoming_earnings_calendar)
            f_ana_earn = pool.submit(fetch_analyst_earnings)
            f_nsum = pool.submit(fetch_nasdaq_summary)
            f_splits = pool.submit(_get_upcoming_splits_calendar)

            company_name, news_items = f_news.result()
            corp_actions, div_list, meta_price = f_corp.result()
            cal_earn_map = f_cal_earn.result()
            ana_earn = f_ana_earn.result()
            nsum = f_nsum.result()
            upcoming_splits = f_splits.result().get(symbol) or []

        # Prefer Nasdaq Earnings Calendar (has exact timing + EPS forecast, works on earnings day!)
        earnings_info = cal_earn_map.get(symbol) or ana_earn
        earnings_date_str = earnings_info.get("date") if earnings_info else None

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

        # Build unified Dividend Summary (Nasdaq summary + Yahoo trailing 12m fallback)
        div_info = None
        last_div = div_list[-1] if div_list else None
        now_ms = int(time.time() * 1000)
        one_year_ms = 366 * 24 * 60 * 60 * 1000
        ttm_divs = [d for d in div_list if now_ms - d["time"] <= one_year_ms and d["time"] <= now_ms]
        ttm_sum = sum(d["amount"] for d in ttm_divs)

        if nsum.get("annualized") or nsum.get("exDividendDate") or last_div:
            ann_str = nsum.get("annualized")
            if not ann_str and ttm_sum > 0:
                ann_str = f"${ttm_sum:.2f}"
            yld_str = nsum.get("yieldPct")
            if not yld_str and ttm_sum > 0 and meta_price and meta_price > 0:
                yld_str = f"{(ttm_sum / meta_price) * 100:.2f}%"
            ex_div_str = nsum.get("exDividendDate")
            if not ex_div_str and last_div:
                dt_ex = datetime.datetime.fromtimestamp(last_div["time"] / 1000, tz=datetime.timezone.utc)
                ex_div_str = dt_ex.strftime("%b %-d, %Y") if os.name != "nt" else dt_ex.strftime("%b %d, %Y")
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
                "paymentDate": nsum.get("paymentDate"),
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
            "corporateActions": corp_actions[:16],
            "news": news_items,
        })

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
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

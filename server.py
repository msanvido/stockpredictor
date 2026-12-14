#!/usr/bin/env python3
"""
Local server for BOCPD Intraday Stock Predictor.
Serves static files and provides a same-origin /api/chart endpoint
that fetches real-time 5-minute intraday bars directly from Yahoo Finance
without relying on third-party CORS proxies.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8080"))
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
SYMBOL_RE = re.compile(r"^[A-Za-z0-9.\-^=]{1,15}$")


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
        headers = {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
            "Accept": "application/json",
        }

        news_items = []
        company_name = symbol
        try:
            url = f"https://query1.finance.yahoo.com/v1/finance/search?q={encoded_sym}&newsCount=16&quotesCount=1"
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                quotes = data.get("quotes") or []
                if quotes and quotes[0].get("shortname"):
                    company_name = quotes[0]["shortname"]
                for n in data.get("news") or []:
                    pub_ts = n.get("providerPublishTime")
                    if not pub_ts or not n.get("title"):
                        continue
                    news_items.append({
                        "id": n.get("uuid") or f"{pub_ts}-{len(news_items)}",
                        "time": int(pub_ts) * 1000,
                        "title": n.get("title", ""),
                        "publisher": n.get("publisher", ""),
                        "link": n.get("link", ""),
                        "relatedTickers": n.get("relatedTickers") or [],
                    })
        except Exception:
            pass

        earnings_date_str = None
        try:
            e_url = f"https://api.nasdaq.com/api/analyst/{encoded_sym}/earnings-date"
            req = urllib.request.Request(e_url, headers=headers)
            with urllib.request.urlopen(req, timeout=5) as resp:
                edata = json.loads(resp.read().decode("utf-8", errors="replace"))
                ann = (edata.get("data") or {}).get("announcement") or ""
                # Format: "Earnings announcement* for META: Jan 27, 2027"
                if ":" in ann:
                    date_part = ann.split(":", 1)[1].strip()
                    if date_part:
                        earnings_date_str = date_part
        except Exception:
            pass

        self._send_json(200, {
            "symbol": symbol,
            "companyName": company_name,
            "earningsDate": earnings_date_str,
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

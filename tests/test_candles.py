"""Verify provisional D and W candle aggregation in /api/candles."""
import importlib.util
from pathlib import Path
import unittest

import httpx
from fastapi.testclient import TestClient

spec = importlib.util.spec_from_file_location("graph", Path(__file__).parents[1] / "backend/app/main.py")
graph = importlib.util.module_from_spec(spec)
spec.loader.exec_module(graph)


class CandlesProvisionalTest(unittest.TestCase):
    def test_premarket_price_creates_provisional_candle_with_phase_label(self):
        row = graph.build_provisional_daily(None, [], {
            "current_price": 113, "live_open": 110, "price_source": "live",
            "price_session_date": "2026-11-30", "price_phase": "pre_market",
        })
        self.assertEqual(row, (["2026-11-30", 110.0, 113.0, 110.0, 113.0], "Pre-market"))

    def test_premarket_price_falls_back_to_exchange_date_from_price_as_of(self):
        from datetime import date

        row = graph.build_provisional_daily(date(2026, 12, 7), [], {
            "current_price": 10.30, "price_source": "live",
            "price_session_date": "2026-12-07", "live_session": "pre_market",
            "price_as_of": "2026-12-08T13:36:00Z", "exchangeTimezoneName": "America/New_York",
        })
        self.assertEqual(row, (["2026-12-08", 10.3, 10.3, 10.3, 10.3], "Pre-market"))

    def test_merge_provisional_hours_aligns_latest_bar_with_live_quote_in_same_hour(self):
        bars = [["2026-12-08 13:30:00", 175.0, 178.0, 174.0, 177.5]]
        snapshots = [{"datetime": "2026-12-08 14:30:00", "open": 177.73, "high": 184.41, "low": 177.73, "close": 183.49}]
        provisional = graph.merge_provisional_hours(bars, snapshots, {
            "current_price": 182.78, "price_source": "live", "price_as_of": "2026-12-08T15:29:27Z",
        })
        self.assertEqual(bars[-1], ["2026-12-08 14:30:00", 177.73, 184.41, 177.73, 182.78])
        self.assertEqual(provisional, [{"datetime": "2026-12-08 14:30:00", "source": "IBKR 5 min+live"}])

    def test_merge_provisional_hours_ignores_live_quote_from_next_hour(self):
        bars = []
        snapshots = [{"datetime": "2026-12-08 14:30:00", "open": 177.73, "high": 184.41, "low": 177.73, "close": 183.49}]
        provisional = graph.merge_provisional_hours(bars, snapshots, {
            "current_price": 181.0, "price_source": "live", "price_as_of": "2026-12-08T15:31:00Z",
        })
        self.assertEqual(bars[-1], ["2026-12-08 14:30:00", 177.73, 184.41, 177.73, 183.49])
        self.assertEqual(provisional, [{"datetime": "2026-12-08 14:30:00", "source": "IBKR 5 min"}])

    def test_aggregate_hourly_to_4h_groups_by_utc_4h_buckets(self):
        rows = [
            {"datetime": "2026-12-08 08:00:00", "open": 10.0, "high": 11.0, "low": 9.5, "close": 10.5},
            {"datetime": "2026-12-08 11:00:00", "open": 10.5, "high": 12.0, "low": 10.2, "close": 11.8},
            {"datetime": "2026-12-08 12:00:00", "open": 11.8, "high": 12.5, "low": 11.5, "close": 12.1},
        ]
        self.assertEqual(graph.aggregate_hourly_to_4h(rows), [
            ["2026-12-08 08:00:00", 10.0, 12.0, 9.5, 11.8],
            ["2026-12-08 12:00:00", 11.8, 12.5, 11.5, 12.1],
        ])

    def test_homonyms_skip_the_symbol_only_provisional_cache(self):
        for venue in ("MIL", "NYSE"):
            def handler(request):
                if request.url.path == "/tickers/batch":
                    return httpx.Response(200, json={"all_listings": True, "rows": [
                        {"ticker": "DAN", "exchange": "MIL"}, {"ticker": "DAN", "exchange": "NYSE"},
                    ]})
                if request.url.path == "/market-data/prices/history":
                    self.assertEqual(request.url.params["exchange"], venue)
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-07-10 14:30:00", "open": 10, "high": 12, "low": 9, "close": 11},
                    ]})
                if request.url.path == "/live-prices/resolved-summary":
                    self.assertIn(f'"exchange":"{venue}"', request.content.decode())
                    return httpx.Response(200, json={"rows": []})
                self.fail(f"Unexpected call to shared provisional cache: {request.url.path}")

            payload = self.get_candles(handler, ticker="DAN", timeframe="H", exchange=venue).json()
            self.assertEqual(payload["candles"], [["2026-07-10 14:30:00", 10, 12, 9, 11]])
            self.assertEqual(payload["provisional_hours"], [])

    def get_candles(self, handler, **params):
        query = {"ticker": "AAPL", "timeframe": "D", **params}
        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                return client.get("/api/candles", params=query)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

    def test_optional_history_preserves_exchange_limits_and_tolerates_outage(self):
        for timeframe, limit in [("W", "7"), ("M", "35")]:
            calls = []

            def handler(request):
                params = request.url.params
                if request.url.path == "/market-data/prices/history":
                    if params["timeframe"] == timeframe:
                        return httpx.Response(200, json={"rows": []})
                    calls.append((params["timeframe"], params["limit"], params["exchange"], params["sort_dir"]))
                return httpx.Response(503)

            response = self.get_candles(handler, timeframe=timeframe, exchange="NMS")
            self.assertEqual(response.status_code, 200)
            self.assertCountEqual(calls, [("H", "48", "NASDAQ", "desc"), ("D", limit, "NASDAQ", "desc")])

    def test_daily_provisional_aggregates_exchange_session_hours_and_live(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "D":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    # 2026-11-27 20:00 UTC is 15:00 NY (prev session); 2026-11-30 14:30/15:30 UTC is NY morning.
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-30 15:30:00", "open": 107, "high": 110, "low": 106, "close": 108},
                        {"datetime": "2026-11-30 14:30:00", "open": 105, "high": 108, "low": 104.5, "close": 107},
                        {"datetime": "2026-11-27 20:00:00", "open": 103, "high": 105, "low": 102, "close": 104},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 111.5,
                    "price_source": "live",
                    "price_session_date": "2026-11-30",
                    "market_state": "open",
                    "exchangeTimezoneName": "America/New_York",
                    "live_open": 105,
                }]})
            return httpx.Response(404)

        response = self.get_candles(handler)
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["provisional"], {"datetime": "2026-11-30", "source": "H+live"})
        self.assertEqual(len(data["candles"]), 2)
        self.assertEqual(data["candles"][-1], ["2026-11-30", 105.0, 111.5, 104.5, 111.5])

    def test_ibkr_session_extremes_build_daily_and_weekly_candles(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                rows = {
                    "D": [{"datetime": "2026-11-30", "open": 98, "high": 104, "low": 96, "close": 103}],
                    "H": [{"datetime": "2026-12-01 15:30:00", "open": 104, "high": 109, "low": 103, "close": 106}],
                    "W": [],
                }
                return httpx.Response(200, json={"rows": rows[request.url.params["timeframe"]]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL", "current_price": 107, "price_source": "live",
                    "price_session_date": "2026-12-01", "exchangeTimezoneName": "America/New_York",
                    "ibkr": {"open": 102, "high": 112, "low": 99},
                }]})
            return httpx.Response(404)

        daily = self.get_candles(handler).json()
        self.assertEqual(daily["candles"][-1], ["2026-12-01", 102, 112, 99, 107])
        self.assertEqual(daily["provisional"]["source"], "IBKR")
        weekly = self.get_candles(handler, timeframe="W").json()
        self.assertEqual(weekly["candles"][-1], ["2026-12-04", 98, 112, 96, 107])
        self.assertEqual(weekly["provisional"]["source"], "D+IBKR")

    def test_hourly_keeps_missing_hours_provisional_and_prefers_definitive_labels(self):
        requests = []

        def handler(request):
            requests.append(request.url.path)
            if request.url.path == "/market-data/prices/history":
                return httpx.Response(200, json={"rows": [
                    {"datetime": "2026-07-10T14:30:00", "open": 102, "high": 105, "low": 100, "close": 104},
                    {"datetime": "2026-07-10 13:30:00", "open": 100, "high": 103, "low": 99, "close": 102},
                ]})
            if request.url.path == "/market-data/providers/ibkr/provisional-hour":
                self.assertEqual(request.method, "POST")
                self.assertEqual(request.url.params["ticker"], "AAPL")
                return httpx.Response(200, json={"eligible": True, "rows": [
                    {"datetime": label, "open": 101, "high": 109, "low": 98, "close": 107}
                    for label in ("2026-07-09 19:30:00", "2026-07-10 14:30:00", "2026-07-10 15:30:00")
                ]})
            return httpx.Response(404)

        payload = self.get_candles(handler, timeframe="H").json()
        self.assertTrue(payload["hourly_ibkr"])
        self.assertEqual(payload["candles"][-2:], [
            ["2026-07-10T14:30:00", 102, 105, 100, 104],
            ["2026-07-10 15:30:00", 101, 109, 98, 107],
        ])
        self.assertEqual(payload["provisional_hours"], [
            {"datetime": "2026-07-10 15:30:00", "source": "IBKR 5 min"},
        ])
        requests.clear()
        paged = self.get_candles(handler, timeframe="H", before="2026-07-10 14:30:00").json()
        self.assertEqual(requests, ["/market-data/prices/history"])
        self.assertNotIn("provisional_hours", paged)

        requests.clear()
        history = self.get_candles(handler, timeframe="H", include_provisional=False).json()
        self.assertEqual(requests, ["/market-data/prices/history"])
        self.assertNotIn("provisional_hours", history)

    def test_no_provisional_when_daily_already_covers_session(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "D":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-30", "open": 105, "high": 112, "low": 104, "close": 111},
                    ]})
                if tf == "H":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-30 15:30:00", "open": 107, "high": 110, "low": 106, "close": 108},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 111,
                    "price_source": "daily_close",
                    "price_session_date": "2026-11-30",
                    "market_state": "closed",
                    "exchangeTimezoneName": "America/New_York",
                }]})
            return httpx.Response(404)

        data = self.get_candles(handler).json()
        self.assertIsNone(data["provisional"])
        self.assertEqual(len(data["candles"]), 1)

    def test_daily_provisional_from_hourly_only_when_live_unavailable(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "D":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-30 10:00:00", "open": 106, "high": 109, "low": 105.5, "close": 108},
                        {"datetime": "2026-11-30 09:00:00", "open": 104.5, "high": 106.5, "low": 104, "close": 106},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(503)
            return httpx.Response(404)

        data = self.get_candles(handler).json()
        self.assertEqual(data["provisional"], {"datetime": "2026-11-30", "source": "H"})
        self.assertEqual(data["candles"][-1], ["2026-11-30", 104.5, 109.0, 104.0, 108.0])

    def test_daily_provisional_from_live_only_before_first_hourly_bar(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "D":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    return httpx.Response(200, json={"rows": []})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 106.5,
                    "price_source": "live",
                    "price_session_date": "2026-11-30",
                    "market_state": "open",
                    "exchangeTimezoneName": "America/New_York",
                    "live_open": 105.0,
                }]})
            return httpx.Response(404)

        data = self.get_candles(handler).json()
        self.assertEqual(data["provisional"], {"datetime": "2026-11-30", "source": "live"})
        self.assertEqual(data["candles"][-1], ["2026-11-30", 105.0, 106.5, 105.0, 106.5])

    def test_closed_market_weekend_produces_no_provisional(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "D":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27 20:00:00", "open": 103, "high": 105, "low": 102, "close": 104},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 104,
                    "price_source": "daily_close",
                    "price_session_date": "2026-11-27",
                    "market_state": "closed",
                    "exchangeTimezoneName": "America/New_York",
                }]})
            return httpx.Response(404)

        data = self.get_candles(handler).json()
        self.assertIsNone(data["provisional"])
        self.assertEqual(len(data["candles"]), 1)

    def test_weekly_provisional_aggregates_current_week_daily_and_intraday(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "W":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-27", "open": 95, "high": 105, "low": 94, "close": 104},
                    ]})
                if tf == "D":
                    # Monday and Tuesday of the new week (Friday is 2026-12-04)
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-12-01", "open": 107, "high": 112, "low": 106, "close": 110},
                        {"datetime": "2026-11-30", "open": 105, "high": 108, "low": 103, "close": 107},
                        {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    # Wednesday intraday
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-12-02 15:00:00", "open": 110, "high": 114, "low": 109, "close": 113},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 115.0,
                    "price_source": "live",
                    "price_session_date": "2026-12-02",
                    "market_state": "open",
                    "exchangeTimezoneName": "America/New_York",
                    "live_open": 110.0,
                }]})
            return httpx.Response(404)

        data = self.get_candles(handler, timeframe="W").json()
        self.assertEqual(data["provisional"], {"datetime": "2026-12-04", "source": "D+H+live"})
        self.assertEqual(len(data["candles"]), 2)
        self.assertEqual(data["candles"][-1], ["2026-12-04", 105.0, 115.0, 103.0, 115.0])

    def test_monthly_provisional_aggregates_current_month_daily_and_intraday(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history":
                tf = request.url.params.get("timeframe")
                if tf == "M":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-11-30", "open": 90, "high": 106, "low": 88, "close": 104},
                    ]})
                if tf == "D":
                    self.assertEqual(request.url.params.get("limit"), "35")
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-12-02", "open": 108, "high": 112, "low": 107, "close": 111},
                        {"datetime": "2026-12-01", "open": 105, "high": 109, "low": 104, "close": 108},
                        {"datetime": "2026-11-30", "open": 100, "high": 105, "low": 99, "close": 104},
                    ]})
                if tf == "H":
                    return httpx.Response(200, json={"rows": [
                        {"datetime": "2026-12-03 15:00:00", "open": 111, "high": 116, "low": 110, "close": 115},
                    ]})
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{
                    "ticker": "AAPL",
                    "current_price": 118.0,
                    "price_source": "live",
                    "price_session_date": "2026-12-03",
                    "market_state": "open",
                    "exchangeTimezoneName": "America/New_York",
                    "live_open": 111.0,
                }]})
            return httpx.Response(404)

        data = self.get_candles(handler, timeframe="M").json()
        self.assertEqual(data["provisional"], {"datetime": "2026-12-31", "source": "D+H+live"})
        self.assertEqual(len(data["candles"]), 2)
        self.assertEqual(data["candles"][-1], ["2026-12-31", 105.0, 118.0, 104.0, 118.0])

    def test_upstream_failures_do_not_break_historical_candles(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history" and request.url.params.get("timeframe") == "D":
                return httpx.Response(200, json={"rows": [
                    {"datetime": "2026-11-27", "open": 100, "high": 105, "low": 99, "close": 104},
                ]})
            return httpx.Response(503)

        response = self.get_candles(handler)
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIsNone(data["provisional"])
        self.assertEqual(len(data["candles"]), 1)

    def test_pagination_before_never_appends_provisional(self):
        def handler(request):
            if request.url.path == "/market-data/prices/history" and request.url.params.get("timeframe") == "D":
                return httpx.Response(200, json={"rows": [
                    {"datetime": "2026-11-26", "open": 98, "high": 101, "low": 97, "close": 100},
                ]})
            raise AssertionError(f"Unexpected upstream call on paginated request: {request.url}")

        data = self.get_candles(handler, before="2026-11-27").json()
        self.assertIsNone(data["provisional"])
        self.assertEqual(len(data["candles"]), 1)


if __name__ == "__main__":
    unittest.main()

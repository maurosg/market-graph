"""Verify Graph integration through real ASGI requests and isolated upstream mocks."""
import importlib.util
import json
from pathlib import Path
import unittest

import httpx
from fastapi.testclient import TestClient

spec = importlib.util.spec_from_file_location("graph", Path(__file__).parents[1] / "backend/app/main.py")
graph = importlib.util.module_from_spec(spec)
spec.loader.exec_module(graph)


class GraphTestCase(unittest.TestCase):
    def test_static_compression_and_revalidation(self):
        with TestClient(graph.app) as client:
            plain = client.get("/chart.js", headers={"Accept-Encoding": "identity"})
            zipped = client.get("/chart.js", headers={"Accept-Encoding": "gzip"})
            self.assertEqual(zipped.status_code, 200)
            self.assertEqual(plain.content, zipped.content)
            self.assertNotIn("content-encoding", plain.headers)
            self.assertEqual(zipped.headers["content-encoding"], "gzip")
            self.assertIn("Accept-Encoding", zipped.headers["vary"])
            cached = client.get("/chart.js", headers={"If-None-Match": zipped.headers["etag"]})
            self.assertEqual(cached.status_code, 304)
            self.assertNotIn("content-encoding", client.get("/health").headers)

    def request(self, handler, ticker="A", batch=None):
        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                if batch is not None:
                    return client.post("/api/ticker-prices", json={"tickers": batch})
                return client.get("/api/levels", params={"ticker": ticker})
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)


class LevelsTest(GraphTestCase):
    def test_watchlist_prices_keep_homonyms_separate(self):
        listings = [{"ticker": "DAN", "exchange": "MIL"}, {"ticker": "DAN", "exchange": "NYSE"}]

        def handler(request):
            self.assertEqual(json.loads(request.content), {"items": listings})
            return httpx.Response(200, json={"rows": [
                {**listings[1], "market_state": "open", "price_source": "live",
                 "current_price": 105, "previous_close": 100},
                {**listings[0], "market_state": "open", "price_source": "live",
                 "current_price": 110, "previous_close": 100},
            ]})

        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                response = client.post("/api/ticker-prices", json={"listings": listings})
                self.assertEqual(response.status_code, 200)
                rows = response.json()["rows"]
                self.assertEqual([row["exchange"] for row in rows], ["MIL", "NYSE"])
                self.assertAlmostEqual(rows[0]["change_pct"], 10)
                self.assertAlmostEqual(rows[1]["change_pct"], 5)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

    def test_market_position_detail_orders_and_sells(self):
        def handler(request):
            if request.method == "POST":
                return httpx.Response(200, json={"rows": [{"ticker": "A", "current_price": 42}]})
            if request.url.path == "/internal/positions/detail":
                self.assertEqual(request.url.params["symbol"], "A")
                return httpx.Response(200, json={
                    "position": {"symbol": "A", "exchange": "NYSE", "currency": "USD",
                                 "average_cost": "41.25", "quantity": "10", "latest_purchase_date": "2026-10-12"},
                    "active_orders": [{"id": "1", "side": "BUY", "type": "LMT", "price": "38", "remaining": "5"}],
                    "executed_sells": [{"id": "s1", "date": "2026-10-15", "price": "45", "quantity": "2"}],
                })
            return httpx.Response(503)
        response = self.request(handler)
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["position"]["average_cost"], "41.25")
        self.assertEqual(data["position"]["latest_purchase_date"], "2026-10-12")
        self.assertEqual(len(data["active_orders"]), 1)
        self.assertEqual(len(data["executed_sells"]), 1)
        self.assertEqual(data["quote"]["current_price"], 42)

    def test_selected_quote_exposes_ibkr_details(self):
        snapshot = {"open": 40, "high": 45, "low": 39, "book": {"bid": 42, "ask": 43}}

        def handler(request):
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [
                    {"ticker": "A", "current_price": 42, "ibkr": snapshot, "exchangeTimezoneName": "America/New_York"},
                    {"ticker": "EURUSD=X", "current_price": 1.16},
                ]})
            return httpx.Response(503)

        data = self.request(handler).json()
        self.assertEqual(data["quote"]["ibkr"], snapshot)
        self.assertEqual(data["quote"]["exchangeTimezoneName"], "America/New_York")
        self.assertNotIn("ibkr", data["fx"])

    def test_plan_outage_does_not_hide_quote(self):
        def handler(request):
            return httpx.Response(503) if request.method == "GET" else httpx.Response(200, json={
                "rows": [{"ticker": "A", "current_price": 42}]})
        data = self.request(handler).json()
        self.assertEqual(data["position_status"], "unavailable")
        self.assertEqual(data["quote"]["current_price"], 42)
        self.assertEqual(data["note_alerts_status"], "unavailable")

    def test_price_outage_does_not_hide_plan(self):
        def handler(request):
            if request.url.path == "/internal/positions/detail":
                return httpx.Response(200, json={
                    "position": {"symbol": "A", "currency": "USD", "average_cost": "10", "latest_purchase_date": None},
                    "active_orders": [], "executed_sells": [],
                })
            return httpx.Response(503)
        data = self.request(handler).json()
        self.assertEqual(data["prices_status"], "unavailable")
        self.assertEqual(data["position"]["average_cost"], "10")
        self.assertIsNone(data["position"]["latest_purchase_date"])

    def test_no_exact_position_is_distinct_from_an_error(self):
        def handler(request):
            if request.url.path == "/internal/positions/detail":
                return httpx.Response(200, json={"position": None, "active_orders": [], "executed_sells": []})
            return httpx.Response(200, json={"rows": [], "total": 0})
        data = self.request(handler).json()
        self.assertEqual(data["position_status"], "ok")
        self.assertIsNone(data["position"])

    def test_note_alerts_are_exact_and_independent_from_other_levels(self):
        def handler(request):
            if request.url.path == "/notes/alerts":
                self.assertEqual(request.url.params["ticker"], "A")
                return httpx.Response(200, json={
                    "alert_levels": {"date": "2026-10-16", "alert_breakout": 42.0},
                })
            return httpx.Response(503)

        data = self.request(handler, ticker=" a ").json()
        self.assertEqual(data["note_alerts_status"], "ok")
        self.assertEqual(data["note_alert_levels"], {"date": "2026-10-16", "alert_breakout": 42.0})
        self.assertEqual(data["position_status"], "unavailable")
        self.assertEqual(data["prices_status"], "unavailable")

    def test_invalid_query(self):
        with TestClient(graph.app) as client:
            self.assertEqual(client.get("/api/levels?ticker=").status_code, 422)

    def test_fx_falls_back_to_live_summary_then_daily_close(self):
        def live_summary_handler(request):
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [
                    {"ticker": "A", "current_price": 42, "price_source": "live"},
                    {"ticker": "EURUSD=X", "current_price": None},
                ]})
            if request.url.path == "/live-prices/summary":
                return httpx.Response(200, json={"rows": [
                    {"ticker": "EURUSD=X", "live_price": 1.16, "live_market_updated_at": "2026-11-30T12:00:00Z"},
                ]})
            return httpx.Response(200, json={"rows": [], "total": 0})

        data = self.request(live_summary_handler).json()
        self.assertEqual(data["fx"]["current_price"], 1.16)
        self.assertEqual(data["fx"]["price_source"], "last_known_quote")
        self.assertEqual(data["fx"]["price_as_of"], "2026-11-30T12:00:00Z")

        def hourly_close_handler(request):
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{"ticker": "A", "current_price": 42}]})
            if request.url.path == "/live-prices/summary":
                return httpx.Response(200, json={"rows": []})
            if request.url.path == "/market-data/prices/history" and request.url.params.get("timeframe") == "H":
                return httpx.Response(200, json={"rows": [{"datetime": "2026-11-30 13:00:00", "close": 1.0897}]})
            return httpx.Response(200, json={"rows": [], "total": 0})

        data = self.request(hourly_close_handler).json()
        self.assertEqual(data["fx"]["current_price"], 1.0897)
        self.assertEqual(data["fx"]["price_source"], "last_known_quote")
        self.assertEqual(data["fx"]["price_as_of"], "2026-11-30T13:00:00Z")

        def daily_close_handler(request):
            if request.url.path == "/live-prices/resolved-summary":
                return httpx.Response(200, json={"rows": [{"ticker": "A", "current_price": 42}]})
            if request.url.path == "/live-prices/summary":
                return httpx.Response(200, json={"rows": []})
            if request.url.path == "/market-data/prices/history":
                if request.url.params.get("timeframe") == "H":
                    return httpx.Response(200, json={"rows": []})
                return httpx.Response(200, json={"rows": [{"datetime": "2026-11-28 00:00:00", "close": 1.15}]})
            return httpx.Response(200, json={"rows": [], "total": 0})

        data = self.request(daily_close_handler).json()
        self.assertEqual(data["fx"]["current_price"], 1.15)
        self.assertEqual(data["fx"]["price_source"], "daily_close")
        self.assertEqual(data["fx"]["price_as_of"], "2026-11-28")


class WatchlistTest(GraphTestCase):
    def test_only_verified_open_live_prices_produce_percentages(self):
        row = dict(market_state='open', price_source='live', current_price=105, previous_close=100)
        self.assertAlmostEqual(graph.open_session_change(row), 5)
        self.assertAlmostEqual(graph.open_session_change({**row, 'current_price': 95}), -5)
        self.assertEqual(graph.open_session_change({**row, 'current_price': 100}), 0)
        for changes in [dict(market_state='closed'), dict(market_state='unknown'),
                        dict(price_source='last_known_quote'), dict(price_source='daily_close'),
                        dict(previous_close=None), dict(previous_close=0),
                        dict(current_price=float('nan')), dict(current_price=float('inf'))]:
            self.assertIsNone(graph.open_session_change({**row, **changes}))

    def test_batch_contract_normalizes_deduplicates_and_keeps_missing_closed_empty(self):
        def handler(request):
            import json
            self.assertEqual(json.loads(request.content)['tickers'], ['A', 'B', 'C'])
            return httpx.Response(200, json={'rows': [
                dict(ticker='A', market_state='open', price_source='live', current_price=102, previous_close=100),
                dict(ticker='B', market_state='closed', price_source='live', current_price=102, previous_close=100)]})
        response = self.request(handler, batch=[' a ', 'A', 'B', 'C'])
        self.assertEqual(response.status_code, 200)
        rows = response.json()['rows']
        self.assertAlmostEqual(rows[0]['change_pct'], 2)
        self.assertIsNone(rows[1]['change_pct'])
        self.assertIsNone(rows[2]['change_pct'])

    def test_batch_failure_is_explicit_and_inputs_are_bounded(self):
        self.assertEqual(self.request(lambda _: httpx.Response(503), batch=['A']).status_code, 502)
        with TestClient(graph.app) as client:
            self.assertEqual(client.post('/api/ticker-prices', json={'tickers': ['A'] * 251}).status_code, 422)
            self.assertEqual(client.get('/api/levels', params={'ticker': '   '}).status_code, 422)

    def test_home_icons_and_manifest_are_served(self):
        import struct
        with TestClient(graph.app) as client:
            self.assertEqual(client.get('/manifest.webmanifest').json()['display'], 'standalone')
            for name, size in [('favicon-32.png', 32), ('apple-touch-icon.png', 180),
                               ('icon-192.png', 192), ('icon-512.png', 512)]:
                response = client.get('/' + name)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content[:8], b'\x89PNG\r\n\x1a\n')
                self.assertEqual(struct.unpack('>II', response.content[16:24]), (size, size))

    def test_tickers_do_not_request_broker_holdings(self):
        def handler(request):
            if request.url.path == '/tickers':
                return httpx.Response(200, json={
                    'total': 3,
                    'rows': [
                        {'ticker': 'AAPL', 'exchange': 'NMS', 'shortName': 'Apple', 'status': 'Acquistato', 'currency': 'USD', 'market': 'USA'},
                        {'ticker': 'ENI', 'exchange': 'MIL', 'shortName': 'Eni', 'status': 'Acquistato', 'currency': 'EUR', 'market': 'EU'},
                        {'ticker': 'SAP', 'exchange': 'GER', 'shortName': 'SAP', 'status': 'Acquistato', 'currency': 'EUR', 'market': 'EU'},
                    ],
                })
            if request.url.path == '/config/note':
                return httpx.Response(200, json={'payload': {'note_statuses': {
                    'Acquistato': {'order': 1, 'in_portfolio': False},
                    'Attenzione': {'order': 2, 'alerts_enabled': True},
                    'Da vendere': {'order': 3, 'in_portfolio': True},
                    'In osservazione': {'order': 4, 'in_portfolio': True},
                }}})
            self.assertNotEqual(request.url.path, '/internal/positions/symbols')
            return httpx.Response(404)

        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                response = client.get('/api/tickers')
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload['alert_statuses'], ['Attenzione'])
        self.assertNotIn('portfolio_statuses', payload)
        by_ticker = {row['ticker']: row for row in payload['tickers']}
        self.assertEqual(by_ticker['AAPL']['exchange'], 'NMS')
        self.assertNotIn('brokers', by_ticker['AAPL'])
        self.assertNotIn('broker_markets', by_ticker['AAPL'])
        self.assertEqual(by_ticker['SAP']['market'], 'EU')

    def test_ticker_alert_filter_only_returns_requested_journal_matches(self):
        def handler(request):
            import json
            self.assertEqual(request.url.path, "/notes/alert-filter")
            payload = json.loads(request.content)
            if payload["mode"] == "configured":
                return httpx.Response(503)
            self.assertEqual(payload, {
                "tickers": ["A", "B"], "mode": "active", "status": "Attenzione",
            })
            return httpx.Response(200, json={"tickers": ["A", "OTHER"]})

        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                payload = {"tickers": [" a ", "B", "A"], "mode": "active", "status": "Attenzione"}
                self.assertEqual(client.post("/api/ticker-alerts", json=payload).json(), {"tickers": ["A"]})
                too_many = {**payload, "tickers": ["A"] * 251}
                self.assertEqual(client.post("/api/ticker-alerts", json=too_many).status_code, 422)
                too_long = {**payload, "tickers": ["A" * 121]}
                self.assertEqual(client.post("/api/ticker-alerts", json=too_long).status_code, 422)
                configured = {**payload, "mode": "configured"}
                self.assertEqual(client.post("/api/ticker-alerts", json=configured).status_code, 502)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

    def test_chart_config_defaults_and_persistence_preserve_drawings(self):
        with TestClient(graph.app) as client:
            initial = client.get('/api/chart-config', params={'ticker': 'aapl', 'exchange': 'NASDAQ'})
            self.assertEqual(initial.status_code, 200)
            self.assertEqual(initial.json()['ticker'], 'AAPL')
            self.assertEqual(initial.json()['options'], {'poc_all': False, 'poc_high': False, 'poc_custom': False})
            self.assertEqual(initial.json()['drawings'], [])

            saved = client.put('/api/chart-config', params={'ticker': 'AAPL', 'exchange': 'NASDAQ'}, json={
                'schema_version': 1,
                'options': {'poc_all': True, 'poc_high': False},
                'drawings': [{'id': 'd1', 'type': 'line', 'y': 150}],
            })
            self.assertEqual(saved.status_code, 200)
            self.assertTrue(saved.json()['options']['poc_all'])
            self.assertEqual(saved.json()['drawings'], [{'id': 'd1', 'type': 'line', 'y': 150}])

            reloaded = client.get('/api/chart-config', params={'ticker': 'AAPL', 'exchange': 'NASDAQ'})
            self.assertEqual(reloaded.status_code, 200)
            self.assertTrue(reloaded.json()['options']['poc_all'])
            self.assertFalse(reloaded.json()['options']['poc_high'])
            self.assertEqual(reloaded.json()['drawings'], [{'id': 'd1', 'type': 'line', 'y': 150}])

    def test_volume_profile_proxies_market_data_with_config_distribution(self):
        def handler(request):
            if request.url.path == '/config/market':
                return httpx.Response(200, json={'payload': {'volume_profile_distribution': 'open-close'}})
            if request.url.path == '/market-data/weekly-volume-profile':
                self.assertEqual(request.url.params['ticker'], 'AAPL')
                self.assertEqual(request.url.params['volume_distribution'], 'open-close')
                self.assertEqual(request.url.params['tick_size'], '0.05')
                return httpx.Response(200, json={
                    'ticker': 'AAPL',
                    'volume_profile': [[100.0, 500.0]],
                    'volume_high_profile': [[110.0, 200.0]],
                    'poc_price': 100.0,
                    'poch_price': 110.0,
                    'poch_peak_date': '2026-10-12',
                })
            return httpx.Response(404)

        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                response = client.get('/api/volume-profile', params={'ticker': 'aapl', 'tick_size': '0.05'})
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body['poc_price'], 100.0)
        self.assertEqual(body['poch_price'], 110.0)
        self.assertEqual(body['poch_peak_date'], '2026-10-12')

    def test_global_config_persists_validated_line_styles(self):
        with TestClient(graph.app) as client:
            initial = client.get('/api/global-config')
            self.assertEqual(initial.status_code, 200)
            self.assertEqual(initial.json()['line_styles'], {})

            saved = client.put('/api/global-config', json={
                'schema_version': 1,
                'line_styles': {
                    'stop': {'color': '#ff0000', 'width': 2.5, 'dash': 'solid'},
                    'poc_all': {'color': '#112233', 'width': 2.0, 'dash': 'solid'},
                    'alert_pull_back': {'color': '#dd2020', 'width': 1.5, 'dash': 'dashed'},
                    'alert_breakout': {'color': '#bf1212', 'width': 2.0, 'dash': 'dashdot'},
                    'unknown_key': {'color': '#000000', 'width': 1.0, 'dash': 'solid'},
                },
            })
            self.assertEqual(saved.status_code, 200)
            styles = saved.json()['line_styles']
            self.assertEqual(styles['stop'], {'color': '#ff0000', 'width': 2.5, 'dash': 'solid'})
            self.assertEqual(styles['poc_all'], {'color': '#112233', 'width': 2.0, 'dash': 'solid'})
            self.assertNotIn('unknown_key', styles)

            reloaded = client.get('/api/global-config')
            self.assertEqual(reloaded.status_code, 200)
            self.assertEqual(reloaded.json()['line_styles']['stop']['color'], '#ff0000')
            self.assertEqual(reloaded.json()['line_styles']['alert_pull_back']['dash'], 'dashed')
            self.assertEqual(reloaded.json()['line_styles']['alert_breakout']['dash'], 'dashdot')


def test_unconfirmed_config_cannot_generate_a_candle_signal(monkeypatch):
    from types import SimpleNamespace
    import asyncio

    async def run():
        for settings, expected in ((None, False), ({"full_candle_threshold_pct": 80,
                                                   "full_candle_atr_multiplier": 0}, True)):
            def handler(request):
                if request.url.path == "/tickers":
                    return httpx.Response(200, json={"total": 1, "rows": [{"ticker": "ABC", "exchange": "MIL"}]})
                if request.url.path == "/config/note":
                    return httpx.Response(200, json={"payload": {}})
                if request.url.path == "/config/market":
                    return httpx.Response(503) if settings is None else httpx.Response(200, json={"payload": settings})
                if request.url.path == "/notes/summary/by-ticker":
                    return httpx.Response(200, json={"items": {"ABC@MIL": {"alert_full_candle": "D"}}})
                if request.url.path.endswith("/prices/summary"):
                    assert expected
                    return httpx.Response(200, json={"rows": [{"ticker": "ABC", "bullish_body_pct": 94}]})
                return httpx.Response(404)

            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(client=client)))
                result = await graph.tickers(request)
            assert result["full_candle_config_available"] is expected
            assert result["tickers"][0]["daily_full_candle_available"] is expected
            assert result["tickers"][0]["daily_close_position_pct"] == (94 if expected else None)

    asyncio.run(run())


def test_explicit_missing_change_is_not_recomputed():
    row = dict(current_price=105, previous_close=100, market_state="open", price_source="live")
    assert graph.watchlist_price_row("ABC", dict(row, regular_change_pct=None))["change_pct"] is None
    assert graph.watchlist_price_row("ABC", dict(row, live_session="after_hours"))["change_pct"] is None
    assert graph.watchlist_price_row("ABC", dict(row, current_price=-1, last_close=100))["price"] == 100


def test_ambiguous_notes_and_wrong_venue_metrics():
    import asyncio
    from types import SimpleNamespace

    def handler(request):
        if request.url.path == "/tickers":
            return httpx.Response(200, json={"total": 2, "rows": [
                {"ticker": "ABC", "exchange": venue} for venue in ("MIL", "LSE")]})
        if request.url.path == "/notes/summary/by-ticker":
            return httpx.Response(200, json={"items": {"ABC": {"alert_breakout": 50},
                                                       "ABC@MIL": {"alert_breakout": 10}}})
        if request.url.path.endswith("/prices/summary"):
            return httpx.Response(200, json={"rows": [{"ticker": "ABC", "exchange": "LSE"}]})
        return httpx.Response(200, json={"payload": {}})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(client=client)))
            result = await graph.tickers(request)
            assert {r["exchange"]: r["latest_note_breakout"] for r in result["tickers"]} == {"MIL": 10, "LSE": None}
            assert await graph.fetch_candle_full_metrics(request, [("ABC", "MIL")], "D") == {}

    asyncio.run(run())

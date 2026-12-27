import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

spec = importlib.util.spec_from_file_location("graph", Path(__file__).parents[1] / "backend/app/main.py")
graph = importlib.util.module_from_spec(spec)
spec.loader.exec_module(graph)


class CustomPocTest(unittest.TestCase):
    def test_graph_objects_patch_independently_and_validate_geometry(self):
        points = [{"time": 1760000000000, "price": 23.45}, {"time": 1760100000000, "price": 24.5}]
        poc = {"id": str(uuid4()), "timeframe": "D", "start": "2026-10-12", "end": "2026-10-14"}
        shapes = [
            {"id": str(uuid4()), "type": kind, "color": "#123456", "points": points[:count]}
            for kind, count in (("measure", 2), ("segment", 2), ("horizontal", 1), ("rectangle", 2), ("text", 1))
        ]
        shapes[3].update(points=points[::-1], extend_right=True, fill_opacity=30)
        shapes[4]["text"] = " Nota "
        with patch.dict("os.environ", {"GRAPH_DATABASE_URL": ""}), TestClient(graph.app) as client:
            path = "/api/chart-config?ticker=ABC&exchange=NYSE"
            client.patch(path, json={"custom_poc": poc, "poc_high": True}).raise_for_status()
            for shape in shapes:
                client.patch(path, json={"drawing": shape}).raise_for_status()
            saved = client.get(path).json()
            self.assertTrue(saved["options"]["poc_high"])
            self.assertEqual([item["type"] for item in saved["drawings"]], ["custom_poc", "measure", "segment", "horizontal", "rectangle", "text"])
            self.assertFalse(saved["drawings"][1]["show_price_delta"])
            self.assertTrue(saved["drawings"][4]["extend_right"])
            self.assertEqual(saved["drawings"][4]["points"], points)
            self.assertEqual(saved["drawings"][5]["text"], "Nota")
            self.assertEqual(client.get("/api/chart-config?ticker=DEF&exchange=NYSE").json()["drawings"], [])
            self.assertEqual(client.patch(path, json={"drawing": {**shapes[0], "points": points[:1]}}).status_code, 422)
            self.assertEqual(client.patch(path, json={"drawing": {**shapes[4], "text": " "}}).status_code, 422)
            self.assertEqual(client.patch(path, json={"remove_custom_poc": shapes[0]["id"]}).status_code, 409)
            client.patch(path, json={"drawing": {**shapes[0], "show_price_delta": True}}).raise_for_status()
            client.patch(path, json={"drawing": {**shapes[2], "points": [points[1]]}}).raise_for_status()
            updated = client.get(path).json()
            self.assertEqual(len(updated["drawings"]), 6)
            self.assertTrue(updated["drawings"][1]["show_price_delta"])
            result = client.patch(path, json={"remove_drawing": shapes[0]["id"]}).raise_for_status().json()
            self.assertEqual(len(result["drawings"]), 5)
            self.assertNotIn("measure", [item["type"] for item in result["drawings"]])
            self.assertEqual(result["drawings"][2]["points"], [points[1]])
            self.assertEqual(result["drawings"][0], saved["drawings"][0])

    def test_edit_and_remove_one_poc_preserves_ticker_options_and_other_drawings(self):
        first = {"id": str(uuid4()), "timeframe": "D", "start": "2026-10-12", "end": "2026-10-14"}
        second = {**first, "id": str(uuid4()), "start": "2026-10-13"}
        with patch.dict("os.environ", {"GRAPH_DATABASE_URL": ""}), TestClient(graph.app) as client:
            path = "/api/chart-config?ticker=ABC&exchange=NYSE"
            self.assertEqual(client.put(path, json={"drawings": [
                {"type": "another-tool"}, {"type": "custom_poc", **second, "progressive": True},
            ]}).status_code, 200)
            created = client.patch(path, json={"custom_poc": first}).raise_for_status().json()
            self.assertTrue(created["drawings"][-1]["show_volume_profile_outline"])
            self.assertFalse(created["drawings"][-1]["extend_to_latest"])
            self.assertEqual(created["drawings"][-1]["volume_profile_fill_opacity"], 20)
            client.patch(path, json={"poc_all": True}).raise_for_status()
            client.patch(path, json={"custom_poc": {
                **first, "color": "#123456", "progressive": False, "fixed": True, "visible": False,
                "show_volume_profile": True, "volume_profile_side": "right",
                "show_volume_profile_outline": False, "volume_profile_fill_opacity": 0,
                "extend_to_latest": True,
            }}).raise_for_status()
            config = client.get(path).json()
            other, unchanged, edited = config["drawings"]
            self.assertTrue(config["options"]["poc_all"])
            self.assertEqual(other, {"type": "another-tool"})
            self.assertEqual((edited["color"], edited["progressive"], edited["fixed"], edited["visible"]),
                             ("#123456", False, True, False))
            self.assertEqual(unchanged["id"], second["id"])
            self.assertTrue(unchanged["progressive"])
            self.assertNotIn("show_volume_profile", unchanged)
            self.assertTrue(edited["show_volume_profile"])
            self.assertFalse(edited["show_volume_profile_outline"])
            self.assertEqual(edited["volume_profile_fill_opacity"], 0)
            self.assertEqual(edited["volume_profile_side"], "right")
            self.assertTrue(edited["extend_to_latest"])
            self.assertEqual(client.get("/api/chart-config?ticker=DEF&exchange=NYSE").json()["drawings"], [])
            remaining = client.patch(path, json={"remove_custom_poc": first["id"]}).json()["drawings"]
            self.assertEqual(remaining, [other, unchanged])

    def test_global_custom_defaults_are_additive_and_legacy_updates_preserve_them(self):
        with patch.dict("os.environ", {"GRAPH_DATABASE_URL": ""}), TestClient(graph.app) as client:
            path = "/api/global-config"
            original = client.get(path).json()["custom_poc_defaults"]
            self.assertEqual(original, {
                "color": "#7c3aed", "progressive": True, "fixed": False, "visible": True,
                "show_volume_profile": False, "volume_profile_side": "left",
                "show_volume_profile_outline": True, "volume_profile_fill_opacity": 20,
            })
            legacy = client.put(path, json={"custom_poc_defaults": {"show_volume_profile": True}}).raise_for_status().json()
            self.assertTrue(legacy["custom_poc_defaults"]["show_volume_profile_outline"])
            self.assertEqual(legacy["custom_poc_defaults"]["volume_profile_fill_opacity"], 20)
            defaults = {
                "color": "#123456", "progressive": False, "fixed": True, "visible": False,
                "show_volume_profile": True, "volume_profile_side": "right",
                "show_volume_profile_outline": False, "volume_profile_fill_opacity": 100,
            }
            client.put(path, json={"custom_poc_defaults": defaults}).raise_for_status()
            client.put(path, json={"line_styles": {"stop": {"color": "#123456"}}}).raise_for_status()
            saved = client.get(path).json()
            self.assertEqual(saved["custom_poc_defaults"], defaults)
            self.assertEqual(saved["line_styles"]["stop"]["color"], "#123456")
            self.assertEqual(client.put(path, json={"custom_poc_defaults": {"volume_profile_side": "center"}}).status_code, 422)
            for opacity in (-1, 101, 42.5):
                result = client.put(path, json={"custom_poc_defaults": {"volume_profile_fill_opacity": opacity}})
                self.assertEqual(result.status_code, 422)

    def test_proxy_expands_week_and_passes_configured_volume_distribution(self):
        def handler(request):
            if request.url.path == "/config/market":
                return httpx.Response(200, json={"payload": {"volume_profile_distribution": "close"}})
            self.assertEqual(request.url.path, "/market-data/custom-poc")
            params = dict(request.url.params)
            include_profile = params.pop("include_volume_profile", None) == "true"
            self.assertEqual(params, {
                "ticker": "ABC", "start": "2026-10-12T00:00:00", "stop": "2026-10-19T00:00:00",
                "timeframe": "D", "progressive": "false", "volume_distribution": "close", "tick_size": "0.01",
            })
            data = {"points": [], "fixed_price": 123.4}
            if include_profile:
                data["volume_profile"] = [[123.4, 100]]
            return httpx.Response(200, json=data)

        payload = {"timeframe": "W", "start": "2026-10-16", "end": "2026-10-16",
                   "display_timeframe": "D", "progressive": False, "tick_size": .01}
        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                path = "/api/custom-poc?ticker=abc"
                response = client.post(path, json=payload)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {
                    "start": "2026-10-12", "end": "2026-10-18", "fixed_price": 123.4, "points": [],
                })
                with_profile = client.post(path, json={**payload, "include_volume_profile": True}).json()
                self.assertEqual(with_profile["volume_profile"], [[123.4, 100]])
                self.assertEqual(client.post(path, json={**payload, "end": "2026-10-09"}).status_code, 422)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

    def test_monthly_poc_range_converts_month_bounds_and_validates_month_end(self):
        def handler(request):
            if request.url.path == "/config/market":
                return httpx.Response(200, json={"payload": {"volume_profile_distribution": "min-max"}})
            self.assertEqual(request.url.path, "/market-data/custom-poc")
            params = dict(request.url.params)
            self.assertEqual(params, {
                "ticker": "ABC", "start": "2026-10-01T00:00:00", "stop": "2026-12-01T00:00:00",
                "timeframe": "M", "progressive": "true", "volume_distribution": "min-max",
            })
            return httpx.Response(200, json={"points": [["2026-10-31", 10.0], ["2026-11-30", 12.0]], "fixed_price": 12.0})

        payload = {"timeframe": "M", "start": "2026-10-31", "end": "2026-11-30",
                   "display_timeframe": "M", "progressive": True}
        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                response = client.post("/api/custom-poc?ticker=abc", json=payload)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["start"], "2026-10-31")
                self.assertEqual(response.json()["end"], "2026-11-30")
                # Non-month-end date is rejected with 422
                self.assertEqual(client.post("/api/custom-poc?ticker=abc", json={**payload, "start": "2026-10-15"}).status_code, 422)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

    def test_native_pocc_updates_ticker_recalculates_and_clears(self):
        calls = []

        def handler(request):
            calls.append((request.method, request.url.path, dict(request.url.params), request.content.decode()))
            if request.url.path == "/config/market":
                return httpx.Response(200, json={"payload": {"volume_profile_distribution": "min-max"}})
            if request.method == "PUT" and request.url.path == "/tickers/ABC":
                return httpx.Response(200, json={"ticker": "ABC", "exchange": "NASDAQ"})
            if request.method == "GET" and request.url.path == "/market-data/weekly-volume-profile":
                custom_date = request.url.params.get("custom_poc_date", "")
                return httpx.Response(200, json={
                    "ticker": "ABC",
                    "volume_profile": [[10.0, 100.0]],
                    "volume_high_profile": [[11.0, 80.0]],
                    "custom_volume_profile": [[12.0, 60.0]] if custom_date else [],
                    "poc_price": 10.0,
                    "poch_price": 11.0,
                    "poch_peak_date": "2026-01-05",
                    "custom_poc_price": 12.0 if custom_date else None,
                    "custom_poc_date": custom_date,
                })
            if request.method == "PATCH" and request.url.path == "/tickers/ABC/poc-levels":
                return httpx.Response(200, json={"ticker": "ABC", "exchange": "NASDAQ"})
            return httpx.Response(404)

        with TestClient(graph.app) as client:
            original = graph.app.state.client
            mock = httpx.AsyncClient(transport=httpx.MockTransport(handler))
            graph.app.state.client = mock
            try:
                # Set POCC date
                resp = client.put("/api/pocc", json={
                    "ticker": "abc", "exchange": "NASDAQ", "custom_poc_date": "2026-06-01", "tick_size": 0.01,
                })
                self.assertEqual(resp.status_code, 200)
                body = resp.json()
                self.assertEqual(body["custom_poc_date"], "2026-06-01")
                self.assertEqual(body["profile"]["custom_poc_price"], 12.0)
                self.assertEqual(body["profile"]["custom_volume_profile"], [[12.0, 60.0]])

                # Verify poc-levels sync happened with POCC=12.0
                patch_calls = [c for c in calls if c[0] == "PATCH" and c[1] == "/tickers/ABC/poc-levels"]
                self.assertEqual(len(patch_calls), 1)
                self.assertEqual(json.loads(patch_calls[0][3])["POCC"], 12.0)

                # Clear POCC date
                clear = client.put("/api/pocc", json={
                    "ticker": "abc", "exchange": "NASDAQ", "custom_poc_date": "",
                })
                self.assertEqual(clear.status_code, 200)
                self.assertEqual(clear.json()["custom_poc_date"], "")
                self.assertIsNone(clear.json()["profile"]["custom_poc_price"])
                patch_calls = [c for c in calls if c[0] == "PATCH" and c[1] == "/tickers/ABC/poc-levels"]
                self.assertEqual(len(patch_calls), 2)
                self.assertIsNone(json.loads(patch_calls[1][3])["POCC"])

                # Invalid date rejected
                invalid = client.put("/api/pocc", json={
                    "ticker": "abc", "exchange": "NASDAQ", "custom_poc_date": "2026-99-99",
                })
                self.assertEqual(invalid.status_code, 422)

                # poc_custom option persists in chart-config and line style is allowed
                cfg = client.patch("/api/chart-config?ticker=ABC&exchange=NASDAQ", json={"poc_custom": True})
                self.assertEqual(cfg.status_code, 200)
                self.assertTrue(cfg.json()["options"]["poc_custom"])
                style = client.put("/api/global-config", json={
                    "line_styles": {"poc_custom": {"color": "#7e22ce", "width": 2.0, "dash": "dashed"}},
                })
                self.assertEqual(style.status_code, 200)
                self.assertEqual(style.json()["line_styles"]["poc_custom"]["color"], "#7e22ce")
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

import importlib.util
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
    def test_edit_and_remove_one_poc_preserves_ticker_options_and_other_drawings(self):
        first = {"id": str(uuid4()), "timeframe": "D", "start": "2026-10-12", "end": "2026-10-14"}
        second = {**first, "id": str(uuid4()), "start": "2026-10-13"}
        with patch.dict("os.environ", {"GRAPH_DATABASE_URL": ""}), TestClient(graph.app) as client:
            path = "/api/chart-config?ticker=ABC"
            self.assertEqual(client.put(path, json={"drawings": [{"type": "another-tool"}]}).status_code, 200)
            for record in (first, second):
                self.assertEqual(client.patch(path, json={"custom_poc": record}).status_code, 200)
            client.patch(path, json={"poc_all": True}).raise_for_status()
            client.patch(path, json={"custom_poc": {
                **first, "color": "#123456", "progressive": False, "fixed": True, "visible": False,
            }}).raise_for_status()
            config = client.get(path).json()
            other, edited, unchanged = config["drawings"]
            self.assertTrue(config["options"]["poc_all"])
            self.assertEqual(other, {"type": "another-tool"})
            self.assertEqual((edited["color"], edited["progressive"], edited["fixed"], edited["visible"]),
                             ("#123456", False, True, False))
            self.assertEqual(unchanged["id"], second["id"])
            self.assertTrue(unchanged["progressive"])
            self.assertEqual(client.get("/api/chart-config?ticker=DEF").json()["drawings"], [])
            remaining = client.patch(path, json={"remove_custom_poc": first["id"]}).json()["drawings"]
            self.assertEqual(remaining, [other, unchanged])

    def test_proxy_expands_week_and_passes_configured_volume_distribution(self):
        def handler(request):
            if request.url.path == "/config/market":
                return httpx.Response(200, json={"payload": {"volume_profile_distribution": "close"}})
            self.assertEqual(request.url.path, "/market-data/custom-poc")
            self.assertEqual(dict(request.url.params), {
                "ticker": "ABC", "start": "2026-10-12T00:00:00", "stop": "2026-10-19T00:00:00",
                "timeframe": "D", "progressive": "false", "volume_distribution": "close", "tick_size": "0.01",
            })
            return httpx.Response(200, json={"points": [], "fixed_price": 123.4})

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
                self.assertEqual(client.post(path, json={**payload, "end": "2026-10-09"}).status_code, 422)
            finally:
                graph.app.state.client = original
                client.portal.call(mock.aclose)

import asyncio
import importlib.util
import os
from math import isfinite
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

try:
    from app.storage import ChartConfigStore
except ImportError:
    _storage_spec = importlib.util.spec_from_file_location(
        "market_graph_storage", Path(__file__).resolve().with_name("storage.py")
    )
    _storage_mod = importlib.util.module_from_spec(_storage_spec)
    _storage_spec.loader.exec_module(_storage_mod)
    ChartConfigStore = _storage_mod.ChartConfigStore


SERVICE = "market-graph"
TICKER_URL = os.getenv("TICKER_SERVICE_URL", "http://ticker-router:8002").rstrip("/")
CONFIG_URL = os.getenv("CONFIG_SERVICE_URL", "http://config-router:8001").rstrip("/")
LONG_POSITION_URL = os.getenv("LONG_POSITION_SERVICE_URL", "http://market-long-position-engine:8015").rstrip("/")
LIVE_PRICING_URL = os.getenv("LIVE_PRICING_SERVICE_URL", "http://live-pricing-service:8008").rstrip("/")
MARKET_DATA_URL = os.getenv("MARKET_DATA_SERVICE_URL", "http://market-data-router:8003").rstrip("/")
GRAPH_DATABASE_URL = os.getenv("GRAPH_DATABASE_URL", "")
FRONTEND = Path(__file__).resolve().parents[2] / "frontend"
PAGE_SIZE = 1000


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.config_store = ChartConfigStore(os.getenv("GRAPH_DATABASE_URL", GRAPH_DATABASE_URL))
    async with httpx.AsyncClient(timeout=8, trust_env=False) as client:
        app.state.client = client
        yield


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
access_mode = os.getenv("ACCESS_MODE", "local")
if access_mode != "local":
    from app.access import AccessMiddleware

    app.add_middleware(
        AccessMiddleware,
        mode=access_mode,
        team_domain=os.getenv("CF_ACCESS_TEAM_DOMAIN", ""),
        audience=os.getenv("CF_ACCESS_AUD", ""),
    )


async def upstream(request: Request, url: str, **params):
    try:
        response = await request.app.state.client.get(url, params=params)
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "Servizio Market temporaneamente non disponibile.") from exc


@app.get("/health")
def health():
    return {"status": "ok", "service": SERVICE}


@app.get("/version")
def version():
    return {"service": SERVICE, "release": os.getenv("RELEASE_ID", "local")}


async def active_brokers_by_ticker(request: Request) -> dict[str, list[str]]:
    """Read active Long Position brokers per ticker; never fail /api/tickers on outage."""
    brokers: dict[str, set[str]] = {}
    offset = 0
    try:
        while offset < 10000:
            payload = await upstream(
                request,
                f"{LONG_POSITION_URL}/long-positions",
                active="true",
                limit=1000,
                offset=offset,
            )
            for row in payload.get("rows", []):
                if not row.get("active"):
                    continue
                symbol = str(row.get("ticker") or "").strip().upper()
                raw_broker = str(row.get("broker") or "")
                if not symbol or not raw_broker:
                    continue
                for part in raw_broker.split(","):
                    name = part.strip()
                    if name:
                        brokers.setdefault(symbol, set()).add(name)
            offset += 1000
            if offset >= int(payload.get("total") or 0):
                break
    except (HTTPException, ValueError, TypeError, KeyError):
        return {}
    return {symbol: sorted(values, key=str.casefold) for symbol, values in brokers.items()}


@app.get("/api/tickers")
async def tickers(request: Request):
    first, config, brokers = await asyncio.gather(
        upstream(request, f"{TICKER_URL}/tickers", page=1, page_size=PAGE_SIZE),
        upstream(request, f"{CONFIG_URL}/config/note"),
        active_brokers_by_ticker(request),
    )
    definitions = config["payload"].get("note_statuses", {})
    states = sorted(definitions, key=lambda name: (definitions[name].get("order", 0), name.casefold()))
    canonical = {name.casefold(): name for name in states}
    rows = list(first["rows"])
    last_page = (first["total"] + PAGE_SIZE - 1) // PAGE_SIZE
    for page in range(2, last_page + 1):
        result = await upstream(request, f"{TICKER_URL}/tickers", page=page, page_size=PAGE_SIZE)
        rows.extend(result["rows"])

    items = []
    extra_states = set()
    for row in rows:
        status = (row.get("status") or "").strip()
        key = status.casefold()
        if status and key not in canonical:
            extra_states.add(status)
            canonical[key] = status
        symbol = row["ticker"]
        items.append({
            "ticker": symbol,
            "name": row.get("shortName") or "",
            "status": canonical.get(key, status),
            "currency": row.get("currency") or "",
            "tick_size": row.get("tick_size"),
            "brokers": brokers.get(symbol.strip().upper(), []),
        })
    return {"statuses": states + sorted(extra_states, key=str.casefold), "tickers": items}


@app.get("/api/candles")
async def candles(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    timeframe: Literal["H", "D", "W"] = "D",
    limit: Annotated[int, Query(ge=1, le=3000)] = 480,
    before: Annotated[str | None, Query(pattern=r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}:\d{2})?$")] = None,
):
    # The upstream end is inclusive. Discard the boundary bar, if still present.
    boundary = (before or "").replace("T", " ")
    history = await upstream(
        request, f"{MARKET_DATA_URL}/market-data/prices/history",
        ticker=ticker, timeframe=timeframe, end=boundary,
        limit=limit + 1 + bool(boundary), sort_dir="desc",
    )
    rows = history["rows"]
    if boundary:
        rows = [row for row in rows if row["datetime"].replace("T", " ") < boundary]
    has_more = len(rows) > limit
    selected = rows[:limit]
    return {
        "candles": [
            [row["datetime"], row["open"], row["high"], row["low"], row["close"]]
            for row in reversed(selected)
        ],
        "before": selected[-1]["datetime"] if has_more else None,
    }


def positive_float(value: object) -> float | None:
    try:
        number = float(value) if not isinstance(value, bool) else 0.0
        return number if isfinite(number) and number > 0 else None
    except (TypeError, ValueError, OverflowError):
        return None


@app.get("/api/levels")
async def levels(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
):
    """Read a ticker's active plan and effective price/FX snapshots independently.

    Exact identity is checked after the upstream substring search. Pagination is
    bounded and ambiguity never silently chooses a different position. No writes
    or provider downloads occur; source timestamps retain their original meaning.
    """
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")

    async def position():
        offset = 0
        while offset < 10000:
            payload = await upstream(request, f"{LONG_POSITION_URL}/long-positions",
                                     ticker=symbol, active="true", limit=1000, offset=offset)
            for row in payload["rows"]:
                if row["ticker"].upper() == symbol and row["active"]:
                    fields = ["currency", "entry_price", "entry_quantity", "stop_price",
                              "stop_quantity", "stop_reached", "updated_at"]
                    fields += [f"profit_{n}_{field}" for n in (1, 2, 3)
                               for field in ("price", "quantity", "reached")]
                    return {field: row.get(field) for field in fields}
            offset += 1000
            if offset >= payload["total"]:
                return None
        raise HTTPException(502, "Ricerca posizione troppo ampia.")

    async def prices():
        response = await request.app.state.client.post(
            f"{LIVE_PRICING_URL}/live-prices/resolved-summary",
            json={"tickers": list(dict.fromkeys([symbol, "EURUSD=X"]))},
        )
        response.raise_for_status()
        rows = response.json()["rows"]
        fields = ("current_price", "price_source", "price_as_of", "data_status")
        return {row["ticker"]: {field: row.get(field) for field in fields} for row in rows}

    async def fallback_fx(use_live_summary: bool) -> dict | None:
        if use_live_summary:
            try:
                response = await request.app.state.client.post(
                    f"{LIVE_PRICING_URL}/live-prices/summary",
                    json={"tickers": ["EURUSD=X"]},
                )
                response.raise_for_status()
                for row in response.json().get("rows", []):
                    if (row.get("ticker") or "").strip().upper() == "EURUSD=X":
                        price = positive_float(row.get("live_price"))
                        if price is not None:
                            return {
                                "current_price": price,
                                "price_source": "last_known_quote",
                                "price_as_of": row.get("regularMarketTime") or row.get("live_market_updated_at"),
                                "data_status": "ok",
                            }
            except (httpx.HTTPError, ValueError, KeyError, TypeError):
                pass
        for timeframe, source in (("H", "last_known_quote"), ("D", "daily_close")):
            try:
                response = await request.app.state.client.get(
                    f"{MARKET_DATA_URL}/market-data/prices/history",
                    params={"ticker": "EURUSD=X", "timeframe": timeframe, "limit": 1, "sort_dir": "desc"},
                )
                response.raise_for_status()
                rows = response.json().get("rows", [])
                if rows:
                    price = positive_float(rows[0].get("close"))
                    if price is not None:
                        raw_dt = str(rows[0].get("datetime") or "").strip()
                        if timeframe == "H" and len(raw_dt) >= 19:
                            as_of = raw_dt[:19].replace(" ", "T") + "Z"
                        else:
                            as_of = raw_dt[:10] or None
                        return {
                            "current_price": price,
                            "price_source": source,
                            "price_as_of": as_of,
                            "data_status": "ok",
                        }
            except (httpx.HTTPError, ValueError, KeyError, TypeError):
                pass
        return None

    plan, quotes = await asyncio.gather(position(), prices(), return_exceptions=True)
    plan_failed = isinstance(plan, Exception)
    prices_failed = isinstance(quotes, Exception)
    quotes = {} if prices_failed else quotes
    fx = quotes.get("EURUSD=X")
    if positive_float((fx or {}).get("current_price")) is None:
        fx = await fallback_fx(use_live_summary=not prices_failed)
    return {
        "position": None if plan_failed else plan,
        "position_status": "unavailable" if plan_failed else "ok",
        "quote": quotes.get(symbol),
        "fx": fx,
        "prices_status": "unavailable" if prices_failed else "ok",
    }


class TickerPricesRequest(BaseModel):
    """Bound one read-only price batch and each requested ticker identifier."""

    tickers: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(max_length=250)


def open_session_change(row: dict) -> float | None:
    """Compare verified live prices with the preceding exchange-session close.

    Live Pricing owns calendar/session resolution. Closed/unknown sessions, fallback
    quotes and missing/non-positive facts cannot produce an intraday percentage.
    """
    if row.get("market_state") != "open" or row.get("price_source") != "live":
        return None
    try:
        price = float(row.get("current_price"))
        close = float(row.get("previous_close"))
        if not all(isfinite(value) and value > 0 for value in (price, close)):
            return None
        change = (price / close - 1) * 100
        return change if isfinite(change) else None
    except (TypeError, ValueError, OverflowError):
        return None


@app.post("/api/ticker-prices")
async def ticker_prices(request: Request, payload: TickerPricesRequest):
    """Return only intraday percentage changes for at most 250 ticker identities.

    The endpoint reads cached/resolved service snapshots and never fetches provider
    quotes or writes data. Upstream failure is explicit; closed markets return null.
    """
    symbols = list(dict.fromkeys(t.strip().upper() for t in payload.tickers if t.strip()))
    if not symbols:
        return {"rows": []}
    try:
        response = await request.app.state.client.post(
            f"{LIVE_PRICING_URL}/live-prices/resolved-summary", json={"tickers": symbols},
        )
        response.raise_for_status()
        rows = {row["ticker"]: row for row in response.json()["rows"]}
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(502, "Variazioni live temporaneamente non disponibili.") from exc
    return {"rows": [{"ticker": symbol, "change_pct": open_session_change(rows.get(symbol, {}))}
                     for symbol in symbols]}


class ChartOptionsPayload(BaseModel):
    model_config = ConfigDict(extra="allow")

    poc_all: bool = False
    poc_high: bool = False


class ChartConfigPayload(BaseModel):
    schema_version: Annotated[int, Field(ge=1, le=100)] = 1
    options: ChartOptionsPayload = Field(default_factory=ChartOptionsPayload)
    drawings: list[dict[str, Any]] = Field(default_factory=list, max_length=500)


class LineStylePayload(BaseModel):
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
    width: Annotated[float, Field(ge=0.5, le=5.0)] = 1.5
    dash: Literal["solid", "dashed", "dotted", "dashdot"] = "solid"


ALLOWED_LINE_KEYS = {"entry", "stop", "target", "reached", "live", "poc_all", "poc_high"}


class GlobalConfigPayload(BaseModel):
    schema_version: Annotated[int, Field(ge=1, le=100)] = 1
    line_styles: dict[str, LineStylePayload] = Field(default_factory=dict)


@app.get("/api/volume-profile")
async def volume_profile(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    tick_size: Annotated[float | None, Query(gt=0)] = None,
):
    """Read server-calculated all-horizon (POC) and from-max (POCH) volume profiles."""
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    distribution = "min-max"
    try:
        market_cfg = await upstream(request, f"{CONFIG_URL}/config/market")
        configured = (market_cfg.get("payload") or {}).get("volume_profile_distribution")
        if configured in ("min-max", "open-close", "close"):
            distribution = configured
    except HTTPException:
        pass
    params: dict[str, Any] = {"ticker": symbol, "volume_distribution": distribution}
    if tick_size is not None and isfinite(tick_size) and tick_size > 0:
        params["tick_size"] = tick_size
    try:
        response = await request.app.state.client.get(
            f"{MARKET_DATA_URL}/market-data/weekly-volume-profile", params=params
        )
        if response.status_code == 404:
            return {
                "ticker": symbol,
                "volume_profile": [],
                "volume_high_profile": [],
                "poc_price": None,
                "poch_price": None,
            }
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "Volume profile temporaneamente non disponibile.") from exc
    return {
        "ticker": symbol,
        "volume_profile": payload.get("volume_profile") or [],
        "volume_high_profile": payload.get("volume_high_profile") or [],
        "poc_price": payload.get("poc_price"),
        "poch_price": payload.get("poch_price"),
    }


@app.get("/api/chart-config")
async def get_chart_config(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
):
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    try:
        return await request.app.state.config_store.get(symbol)
    except Exception as exc:
        raise HTTPException(503, "Archivio configurazioni grafico temporaneamente non disponibile.") from exc


@app.put("/api/chart-config")
async def put_chart_config(
    request: Request,
    payload: ChartConfigPayload,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
):
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    try:
        return await request.app.state.config_store.save(
            symbol,
            payload.schema_version,
            payload.options.model_dump(),
            payload.drawings,
        )
    except Exception as exc:
        raise HTTPException(503, "Impossibile salvare la configurazione del grafico.") from exc


@app.get("/api/global-config")
async def get_global_config(request: Request):
    try:
        return await request.app.state.config_store.get_global()
    except Exception as exc:
        raise HTTPException(503, "Configurazione globale temporaneamente non disponibile.") from exc


@app.put("/api/global-config")
async def put_global_config(request: Request, payload: GlobalConfigPayload):
    filtered = {
        key: style.model_dump()
        for key, style in payload.line_styles.items()
        if key in ALLOWED_LINE_KEYS
    }
    try:
        return await request.app.state.config_store.save_global(payload.schema_version, filtered)
    except Exception as exc:
        raise HTTPException(503, "Impossibile salvare la configurazione globale.") from exc


app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")

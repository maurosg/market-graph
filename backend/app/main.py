import asyncio
import importlib.util
import os
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from math import isfinite
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import quote
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from market_instruments import listing_pair, normalize_exchange
from market_periods import monthly_business_date, weekly_business_date
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, model_validator

try:
    from app.storage import ChartConfigStore, DRAWING_TYPES
except ImportError:
    _storage_spec = importlib.util.spec_from_file_location(
        "market_graph_storage", Path(__file__).resolve().with_name("storage.py")
    )
    _storage_mod = importlib.util.module_from_spec(_storage_spec)
    _storage_spec.loader.exec_module(_storage_mod)
    ChartConfigStore = _storage_mod.ChartConfigStore
    DRAWING_TYPES = _storage_mod.DRAWING_TYPES


SERVICE = "market-graph"
TICKER_URL = os.getenv("TICKER_SERVICE_URL", "http://ticker-router:8002").rstrip("/")
CONFIG_URL = os.getenv("CONFIG_SERVICE_URL", "http://config-router:8001").rstrip("/")
MARKET_POSITION_URL = os.getenv("MARKET_POSITION_SERVICE_URL", "http://market-position:8025").rstrip("/")
MARKET_POSITION_READ_TOKEN = os.getenv("MARKET_POSITION_READ_TOKEN", "")
LIVE_PRICING_URL = os.getenv("LIVE_PRICING_SERVICE_URL", "http://live-pricing-service:8008").rstrip("/")
MARKET_DATA_URL = os.getenv("MARKET_DATA_SERVICE_URL", "http://market-data-router:8003").rstrip("/")
NOTES_URL = os.getenv("NOTES_SERVICE_URL", "http://notes-router:8005").rstrip("/")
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
    from market_access import AccessMiddleware

    app.add_middleware(
        AccessMiddleware,
        mode=access_mode,
        team_domain=os.getenv("CF_ACCESS_TEAM_DOMAIN", ""),
        audience=os.getenv("CF_ACCESS_AUD", ""),
        browser_origin="https://market-graph.zsolver.it",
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


def market_position_headers() -> dict[str, str]:
    """Attach the internal bearer credential when configured for Market Position reads."""
    return {"Authorization": f"Bearer {MARKET_POSITION_READ_TOKEN}"} if MARKET_POSITION_READ_TOKEN else {}


DEFAULT_FULL_CANDLE_THRESHOLD_PCT = 80.0
DEFAULT_FULL_CANDLE_ATR_MULTIPLIER = 1.0


async def latest_notes_summary(request: Request) -> dict[str, dict[str, Any]]:
    """Read latest-note status and alert selectors per listing from Notes Service."""
    try:
        response = await request.app.state.client.get(f"{NOTES_URL}/notes/summary/by-ticker")
        response.raise_for_status()
        payload = response.json()
        items = payload.get("items") if isinstance(payload, dict) else None
        return items if isinstance(items, dict) else {}
    except (httpx.HTTPError, ValueError, TypeError):
        return {}


async def fetch_full_candle_config(request: Request) -> tuple[float, float] | None:
    """Only evaluate alerts when both thresholds are available."""
    try:
        response = await request.app.state.client.get(f"{CONFIG_URL}/config/market", timeout=3)
        response.raise_for_status()
        payload = response.json().get("payload") or {}
        threshold = payload.get("full_candle_threshold_pct")
        multiplier = payload.get("full_candle_atr_multiplier")
        if (type(threshold) in (int, float) and 1 <= threshold <= 100
                and type(multiplier) in (int, float) and 0 <= multiplier <= 10):
            return threshold, multiplier
    except (httpx.HTTPError, ValueError, TypeError, AttributeError):
        pass
    return None


def evaluate_full_candle(
    row: dict[str, Any] | None,
    threshold_pct: float,
    atr_multiplier: float,
) -> dict[str, Any]:
    """Evaluate centralized Market Data metrics against configured full-candle thresholds.

    Returns ``value`` in [threshold_pct, 100.0] only when both bullish body % and
    ATR(14) expansion pass; ``None`` otherwise. ``available`` distinguishes missing
    candle/ATR history from an evaluated candle that did not qualify.
    """
    if not row:
        return {"value": None, "available": False, "bullish_body_pct": None, "body_atr_ratio": None}
    body_pct = finite_number(row.get("bullish_body_pct"))
    body_atr_ratio = finite_number(row.get("body_atr_ratio"))
    if body_pct is None or (atr_multiplier > 0 and body_atr_ratio is None):
        return {
            "value": None,
            "available": False,
            "bullish_body_pct": body_pct,
            "body_atr_ratio": body_atr_ratio,
        }
    qualifies = body_pct >= threshold_pct and (atr_multiplier <= 0 or body_atr_ratio >= atr_multiplier)
    return {
        "value": body_pct if qualifies else None,
        "available": True,
        "bullish_body_pct": body_pct,
        "body_atr_ratio": body_atr_ratio,
    }


async def fetch_candle_full_metrics(
    request: Request,
    listings: list[tuple[str, str]],
    timeframe: Literal["D", "W"],
) -> dict[tuple[str, str], dict[str, Any]]:
    """Read D or W centralized full-candle metrics in bounded batches from Market Data Service."""
    if not listings:
        return {}
    batches: list[dict[str, str]] = []
    for symbol, exch in dict.fromkeys(listings):
        for batch in batches:
            if len(batch) < 250 and symbol not in batch:
                batch[symbol] = exch
                break
        else:
            batches.append({symbol: exch})

    results: dict[tuple[str, str], dict[str, Any]] = {}
    for batch in batches:
        body: dict[str, Any] = {"tickers": list(batch), "timeframe": timeframe}
        exchanges = {sym: exch for sym, exch in batch.items() if exch}
        if exchanges:
            body["exchanges"] = exchanges
        try:
            response = await request.app.state.client.post(
                f"{MARKET_DATA_URL}/market-data/prices/summary",
                json=body,
            )
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError, TypeError):
            continue
        rows = payload.get("rows") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            sym = str(row.get("ticker") or "").strip().upper()
            venue = normalize_exchange(row.get("exchange"))
            if sym not in batch or (venue and batch[sym] and venue != batch[sym]):
                continue
            results[(sym, batch[sym])] = row
    return results


def format_utc_hhmm(value: object) -> str:
    """Format an ISO/UTC timestamp as 'HH:MM' in UTC, or '' when unavailable."""
    dt = parse_utc_datetime(value)
    return dt.strftime("%H:%M") if dt is not None else ""


async def fetch_exchange_open_utc(request: Request, exchanges: set[str]) -> dict[str, str]:
    """Resolve the ordinary UTC opening time ('HH:MM') per exchange from Market Data calendars."""
    codes = sorted({code.strip().upper() for code in exchanges if code and code.strip()})
    if not codes:
        return {}
    result: dict[str, str] = {}
    fallback_codes: list[str] = []
    client = request.app.state.client
    for offset in range(0, len(codes), 100):
        batch = codes[offset:offset + 100]
        try:
            response = await client.post(
                f"{MARKET_DATA_URL}/market-data/calendars/status",
                json={"exchanges": batch},
            )
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError, TypeError):
            continue
        for row in payload.get("rows") or []:
            code = str(row.get("exchange") or "").strip().upper()
            if not code:
                continue
            hhmm = (
                format_utc_hhmm(row.get("session_opens_at"))
                or format_utc_hhmm(row.get("next_day_session_opens_at"))
                or format_utc_hhmm(row.get("opens_at"))
            )
            if hhmm:
                result[code] = hhmm
            elif row.get("reason") != "calendar_unavailable":
                fallback_codes.append(code)

    if fallback_codes:
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=10)).isoformat()
        end = (today + timedelta(days=10)).isoformat()

        async def read_fallback(code: str) -> tuple[str, str]:
            try:
                resp = await client.get(
                    f"{MARKET_DATA_URL}/market-data/calendars",
                    params={"exchange": code, "start": start, "end": end, "limit": 1},
                )
                resp.raise_for_status()
                rows = resp.json().get("rows") or []
                if rows:
                    return code, format_utc_hhmm(rows[0].get("opens_at"))
            except (httpx.HTTPError, ValueError, TypeError):
                pass
            return code, ""

        for code, hhmm in await asyncio.gather(*(read_fallback(code) for code in fallback_codes)):
            if hhmm:
                result[code] = hhmm
    return result


@app.get("/api/tickers")
async def tickers(request: Request):
    first, config, full_candle_cfg, notes_summary = await asyncio.gather(
        upstream(request, f"{TICKER_URL}/tickers", page=1, page_size=PAGE_SIZE),
        upstream(request, f"{CONFIG_URL}/config/note"),
        fetch_full_candle_config(request),
        latest_notes_summary(request),
    )
    full_candle_threshold, full_candle_atr_multiplier = full_candle_cfg or (
        DEFAULT_FULL_CANDLE_THRESHOLD_PCT, DEFAULT_FULL_CANDLE_ATR_MULTIPLIER,
    )
    definitions = config["payload"].get("note_statuses", {})
    states = sorted(definitions, key=lambda name: (definitions[name].get("order", 0), name.casefold()))
    canonical = {name.casefold(): name for name in states}
    rows = list(first["rows"])
    last_page = (first["total"] + PAGE_SIZE - 1) // PAGE_SIZE
    for page in range(2, last_page + 1):
        result = await upstream(request, f"{TICKER_URL}/tickers", page=page, page_size=PAGE_SIZE)
        rows.extend(result["rows"])

    daily_listings: list[tuple[str, str]] = []
    weekly_listings: list[tuple[str, str]] = []
    distinct_exchanges: set[str] = set()
    symbol_counts = Counter(row["ticker"].strip().upper() for row in rows)
    resolved_notes: list[dict[str, Any]] = []
    for row in rows:
        normalized_symbol = row["ticker"].strip().upper()
        norm_exchange = normalize_exchange((row.get("exchange") or "").strip())
        if norm_exchange:
            distinct_exchanges.add(norm_exchange)
        note_key = f"{normalized_symbol}@{norm_exchange}" if norm_exchange else normalized_symbol
        note_info = notes_summary.get(note_key) if norm_exchange else None
        if note_info is None and symbol_counts[normalized_symbol] == 1:
            note_info = notes_summary.get(normalized_symbol)
        note_info = note_info or {}
        resolved_notes.append(note_info)
        full_candle = str(note_info.get("alert_full_candle") or "").strip().upper()
        if not full_candle_cfg or not norm_exchange:
            continue
        if full_candle == "D":
            daily_listings.append((normalized_symbol, norm_exchange))
        elif full_candle == "W":
            weekly_listings.append((normalized_symbol, norm_exchange))

    daily_metrics, weekly_metrics, open_utc_by_exchange = await asyncio.gather(
        fetch_candle_full_metrics(request, daily_listings, "D"),
        fetch_candle_full_metrics(request, weekly_listings, "W"),
        fetch_exchange_open_utc(request, distinct_exchanges),
    )

    items = []
    extra_states = set()
    for row, note_info in zip(rows, resolved_notes):
        status = (row.get("status") or "").strip()
        key = status.casefold()
        if status and key not in canonical:
            extra_states.add(status)
            canonical[key] = status
        symbol = row["ticker"]
        normalized_symbol = symbol.strip().upper()
        exchange = (row.get("exchange") or "").strip()
        norm_exchange = normalize_exchange(exchange)
        market = row.get("market") or "Altro"
        full_candle = str(note_info.get("alert_full_candle") or "").strip().upper()
        if full_candle not in ("D", "W"):
            full_candle = ""
        daily_eval = evaluate_full_candle(
            daily_metrics.get((normalized_symbol, norm_exchange)),
            full_candle_threshold,
            full_candle_atr_multiplier,
        )
        weekly_eval = evaluate_full_candle(
            weekly_metrics.get((normalized_symbol, norm_exchange)),
            full_candle_threshold,
            full_candle_atr_multiplier,
        )
        items.append({
            "ticker": symbol,
            "exchange": exchange,
            "name": row.get("shortName") or "",
            "status": canonical.get(key, status),
            "currency": row.get("currency") or "",
            "market": market,
            "open_utc": open_utc_by_exchange.get(norm_exchange, ""),
            "tick_size": row.get("tick_size"),
            "custom_poc_date": str(row.get("custom_poc_date") or "").strip(),
            "poc": finite_number(row.get("POC")),
            "pocc": finite_number(row.get("POCC")),
            "poch": finite_number(row.get("POCH")),
            "latest_note_status": str(note_info.get("status") or "").strip(),
            "latest_note_poc_level": str(note_info.get("alert_poc_level") or "").strip().upper(),
            "latest_note_full_candle": full_candle,
            "latest_note_breakout": finite_number(note_info.get("alert_breakout")),
            "latest_note_pull_back": finite_number(note_info.get("alert_pull_back")),
            "latest_note_pull_back_hit": bool(note_info.get("alert_pull_back_hit")),
            "daily_close_position_pct": daily_eval["value"],
            "daily_full_candle_available": daily_eval["available"],
            "daily_bullish_body_pct": daily_eval["bullish_body_pct"],
            "daily_body_atr_ratio": daily_eval["body_atr_ratio"],
            "weekly_close_position_pct": weekly_eval["value"],
            "weekly_full_candle_available": weekly_eval["available"],
            "weekly_bullish_body_pct": weekly_eval["bullish_body_pct"],
            "weekly_body_atr_ratio": weekly_eval["body_atr_ratio"],
        })
    return {
        "statuses": states + sorted(extra_states, key=str.casefold),
        "alert_statuses": [state for state in states if definitions[state].get("alerts_enabled") is True],
        "full_candle_config_available": full_candle_cfg is not None,
        "full_candle_threshold_pct": full_candle_threshold,
        "full_candle_atr_multiplier": full_candle_atr_multiplier,
        "tickers": items,
    }


def parse_iso_date(value: object) -> date | None:
    raw = str(value or "").strip()[:10]
    if len(raw) != 10:
        return None
    try:
        return date.fromisoformat(raw)
    except ValueError:
        return None


def parse_utc_datetime(value: object) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    normalized = raw.replace(" ", "T")
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def resolve_zone(name: object) -> timezone | ZoneInfo:
    raw = str(name or "").strip()
    if raw:
        try:
            return ZoneInfo(raw)
        except (ZoneInfoNotFoundError, KeyError, ValueError):
            pass
    return timezone.utc


def valid_ohlc(row: dict[str, Any]) -> tuple[float, float, float, float] | None:
    vals = [positive_float(row.get(key)) for key in ("open", "high", "low", "close")]
    if any(value is None for value in vals):
        return None
    o, h, l, c = vals
    return o, max(o, h, l, c), min(o, h, l, c), c


PRE_MARKET_PHASES = {"pre_market", "early", "overnight"}
PHASE_LABELS = {
    "pre_market": "Pre-market",
    "after_hours": "After-hours",
    "overnight": "Overnight",
    "early": "EARLY",
}


def resolve_quote_session_date(
    quote: dict[str, Any] | None,
    zone: timezone | ZoneInfo,
    last_daily_date: date | None,
) -> date | None:
    """Resolve the session date for a live quote, falling back to price_as_of in pre-market."""
    if not quote:
        return None
    quote_day = parse_iso_date(quote.get("price_session_date"))
    phase = str(quote.get("live_session") or quote.get("price_phase") or "").strip().lower()
    if quote_day is None or (
        phase in PRE_MARKET_PHASES
        and last_daily_date is not None
        and quote_day <= last_daily_date
    ):
        as_of = parse_utc_datetime(quote.get("price_as_of"))
        if as_of is not None:
            as_of_day = as_of.astimezone(zone).date()
            if quote_day is None or as_of_day > quote_day:
                return as_of_day
    return quote_day


def build_provisional_daily(
    last_daily_date: date | None,
    hourly_rows: list[dict[str, Any]],
    quote: dict[str, Any] | None,
) -> tuple[list[Any], str] | None:
    """Synthesize today's provisional daily bar from session H candles and/or live quote."""
    zone = resolve_zone((quote or {}).get("exchangeTimezoneName"))
    hourly_by_day: dict[date, list[tuple[datetime, tuple[float, float, float, float]]]] = {}
    for row in hourly_rows:
        dt = parse_utc_datetime(row.get("datetime"))
        ohlc = valid_ohlc(row)
        if dt is None or ohlc is None:
            continue
        session_day = dt.astimezone(zone).date()
        if last_daily_date is not None and session_day <= last_daily_date:
            continue
        hourly_by_day.setdefault(session_day, []).append((dt, ohlc))

    quote_price = positive_float((quote or {}).get("current_price"))
    quote_source = (quote or {}).get("price_source")
    quote_phase = str((quote or {}).get("live_session") or (quote or {}).get("price_phase") or "").strip().lower()
    quote_day = resolve_quote_session_date(quote, zone, last_daily_date)
    quote_usable = (
        quote_price is not None
        and quote_source in ("live", "last_known_quote")
        and quote_day is not None
        and (last_daily_date is None or quote_day > last_daily_date)
    )

    latest_hourly_day = max(hourly_by_day) if hourly_by_day else None
    if latest_hourly_day and quote_usable:
        target_day = max(latest_hourly_day, quote_day)
    elif latest_hourly_day:
        target_day = latest_hourly_day
    elif quote_usable:
        target_day = quote_day
    else:
        return None

    day_hours = sorted(hourly_by_day.get(target_day, []), key=lambda item: item[0])
    use_quote = quote_usable and quote_day == target_day
    quote_label = PHASE_LABELS.get(quote_phase, "live")

    ibkr = quote.get("ibkr") if use_quote else None
    if isinstance(ibkr, dict):
        o = positive_float(ibkr.get("open")) or (day_hours[0][1][0] if day_hours else quote_price)
        h = positive_float(ibkr.get("high"))
        l = positive_float(ibkr.get("low"))
        if h is None and day_hours:
            h = max(ohlc[1] for _, ohlc in day_hours)
        if l is None and day_hours:
            l = min(ohlc[2] for _, ohlc in day_hours)
        source = f"IBKR+{quote_label}" if quote_phase in PHASE_LABELS else "IBKR"
        return [target_day.isoformat(), o, max(o, h or o, quote_price), min(o, l or o, quote_price), quote_price], source

    if day_hours:
        o = day_hours[0][1][0]
        h = max(ohlc[1] for _, ohlc in day_hours)
        l = min(ohlc[2] for _, ohlc in day_hours)
        c = day_hours[-1][1][3]
        source = "H"
        if use_quote:
            h = max(h, quote_price)
            l = min(l, quote_price)
            c = quote_price
            source = f"H+{quote_label}"
        return [target_day.isoformat(), o, h, l, c], source

    if use_quote:
        open_price = positive_float((quote or {}).get("live_open")) or quote_price
        return [
            target_day.isoformat(),
            open_price,
            max(open_price, quote_price),
            min(open_price, quote_price),
            quote_price,
        ], quote_label

    return None


def _build_provisional_period(
    last_period_date: date | None,
    daily_rows: list[dict[str, Any]],
    hourly_rows: list[dict[str, Any]],
    quote: dict[str, Any] | None,
    bucket_fn,
) -> tuple[list[Any], str] | None:
    """Synthesize the current W or M provisional bar from D candles + provisional D."""
    daily_entries: list[tuple[date, tuple[float, float, float, float], bool]] = []
    latest_daily_date: date | None = None
    for row in daily_rows:
        day = parse_iso_date(row.get("datetime"))
        ohlc = valid_ohlc(row)
        if day is None or ohlc is None:
            continue
        if latest_daily_date is None or day > latest_daily_date:
            latest_daily_date = day
        daily_entries.append((day, ohlc, False))

    provisional_daily = build_provisional_daily(latest_daily_date, hourly_rows, quote)
    prov_daily_source: str | None = None
    if provisional_daily is not None:
        bar, prov_daily_source = provisional_daily
        prov_day = parse_iso_date(bar[0])
        if prov_day is not None:
            daily_entries.append((prov_day, (bar[1], bar[2], bar[3], bar[4]), True))

    periods: dict[date, list[tuple[date, tuple[float, float, float, float], bool]]] = {}
    for entry in daily_entries:
        period_end = bucket_fn(entry[0])
        if last_period_date is not None and period_end <= last_period_date:
            continue
        periods.setdefault(period_end, []).append(entry)

    if not periods:
        return None

    target_end = max(periods)
    entries = sorted(periods[target_end], key=lambda item: item[0])
    o = entries[0][1][0]
    h = max(item[1][1] for item in entries)
    l = min(item[1][2] for item in entries)
    c = entries[-1][1][3]

    has_completed_d = any(not item[2] for item in entries)
    has_prov_d = any(item[2] for item in entries)
    if has_completed_d and has_prov_d and prov_daily_source:
        source = f"D+{prov_daily_source}"
    elif has_prov_d and prov_daily_source:
        source = prov_daily_source
    else:
        source = "D"

    return [target_end.isoformat(), o, h, l, c], source


def build_provisional_weekly(
    last_weekly_date: date | None,
    daily_rows: list[dict[str, Any]],
    hourly_rows: list[dict[str, Any]],
    quote: dict[str, Any] | None,
) -> tuple[list[Any], str] | None:
    """Synthesize the current week's provisional bar from D candles + provisional D."""
    return _build_provisional_period(last_weekly_date, daily_rows, hourly_rows, quote, weekly_business_date)


def build_provisional_monthly(
    last_monthly_date: date | None,
    daily_rows: list[dict[str, Any]],
    hourly_rows: list[dict[str, Any]],
    quote: dict[str, Any] | None,
) -> tuple[list[Any], str] | None:
    """Synthesize the current month's provisional bar from D candles + provisional D."""
    return _build_provisional_period(last_monthly_date, daily_rows, hourly_rows, quote, monthly_business_date)


async def fetch_optional_history(
    request: Request, ticker: str, timeframe: Literal["H", "D"], *, limit: int, exchange: str = "",
) -> list[dict[str, Any]]:
    """Read supporting bars without blocking a chart on a failed optional request."""
    try:
        params: dict[str, Any] = {"ticker": ticker, "timeframe": timeframe, "limit": limit, "sort_dir": "desc"}
        if exchange:
            params["exchange"] = exchange
        response = await request.app.state.client.get(
            f"{MARKET_DATA_URL}/market-data/prices/history",
            params=params,
        )
        response.raise_for_status()
        return list(response.json().get("rows") or [])
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return []


async def fetch_optional_quote(request: Request, ticker: str, exchange: str = "") -> dict[str, Any] | None:
    symbol = ticker.strip().upper()
    if not symbol:
        return None
    try:
        body = {"items": [{"ticker": symbol, "exchange": exchange}]} if exchange else {"tickers": [symbol]}
        response = await request.app.state.client.post(
            f"{LIVE_PRICING_URL}/live-prices/resolved-summary",
            json=body,
        )
        response.raise_for_status()
        for row in response.json().get("rows") or []:
            if (row.get("ticker") or "").strip().upper() == symbol and (
                not exchange or normalize_exchange(row.get("exchange")) == exchange
            ):
                return row
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return None
    return None


async def fetch_provisional_intraday(request: Request, ticker: str, exchange: str, timeframe: str) -> dict:
    """Use Core's current symbol-only provisional cache only for unique Registry listings."""
    client = request.app.state.client
    try:
        if exchange:
            response = await client.post(f"{TICKER_URL}/tickers/batch",
                                         json={"tickers": [ticker], "all_listings": True})
            response.raise_for_status()
            registry = response.json()
            venues = {normalize_exchange(row.get("exchange")) for row in registry["rows"]
                      if row.get("ticker") == ticker}
            if not registry.get("all_listings") or venues != {exchange}:
                return {}
        endpoint = "provisional-4h" if timeframe == "4H" else "provisional-hour"
        response = await client.post(f"{MARKET_DATA_URL}/market-data/providers/ibkr/{endpoint}",
                                     params={"ticker": ticker, "exchange": exchange})
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return {}


def aggregate_hourly_to_4h(rows: list[dict[str, Any]]) -> list[list[Any]]:
    """Aggregate hourly bars into fixed 4-hour UTC buckets (00/04/08/12/16/20) for non-IBKR tickers."""
    buckets: dict[str, list[Any]] = {}
    for row in rows:
        dt = parse_utc_datetime(row.get("datetime"))
        ohlc = valid_ohlc(row)
        if dt is None or ohlc is None:
            continue
        bucket = dt.replace(hour=(dt.hour // 4) * 4, minute=0, second=0, microsecond=0)
        label = bucket.strftime("%Y-%m-%d %H:%M:%S")
        o, h, l, c = ohlc
        existing = buckets.get(label)
        if existing is None:
            buckets[label] = [label, o, h, l, c]
        else:
            existing[2] = max(existing[2], h)
            existing[3] = min(existing[3], l)
            existing[4] = c
    return [buckets[key] for key in sorted(buckets)]


def merge_provisional_hours(
    bars: list[list],
    snapshots: list[dict],
    quote: dict[str, Any] | None = None,
    *,
    window_hours: int = 1,
    default_source: str = "IBKR 5 min",
) -> list[dict]:
    """Merge temporary intraday bars into the newest page, preferring imported bars at each UTC label."""
    definitive = {parse_utc_datetime(bar[0]) for bar in bars}
    earliest = parse_utc_datetime(bars[0][0]) if bars else None
    provisional = []
    for row in snapshots:
        instant = parse_utc_datetime(row.get("datetime"))
        ohlc = valid_ohlc(row)
        if instant is None or ohlc is None or instant in definitive or (earliest and instant < earliest):
            continue
        label = instant.strftime("%Y-%m-%d %H:%M:%S")
        bars.append([label, *ohlc])
        provisional.append({"datetime": label, "source": default_source})
    if provisional:
        bars.sort(key=lambda bar: parse_utc_datetime(bar[0]))
        price = positive_float((quote or {}).get("current_price"))
        source = (quote or {}).get("price_source")
        as_of = parse_utc_datetime((quote or {}).get("price_as_of"))
        if price is not None and source in ("live", "last_known_quote") and as_of is not None:
            last_bar = bars[-1]
            prov_entry = next((item for item in provisional if item["datetime"] == last_bar[0]), None)
            bar_start = parse_utc_datetime(last_bar[0]) if prov_entry else None
            if prov_entry and bar_start is not None and bar_start <= as_of < bar_start + timedelta(hours=window_hours):
                last_bar[2] = max(last_bar[2], price)
                last_bar[3] = min(last_bar[3], price)
                last_bar[4] = price
                phase = str((quote or {}).get("live_session") or (quote or {}).get("price_phase") or "").strip().lower()
                quote_label = PHASE_LABELS.get(phase, "live")
                prov_entry["source"] = f'{prov_entry["source"]}+{quote_label}'
    return provisional


@app.get("/api/candles")
async def candles(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    timeframe: Literal["H", "4H", "D", "W", "M"] = "D",
    limit: Annotated[int, Query(ge=1, le=3000)] = 480,
    before: Annotated[str | None, Query(pattern=r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}:\d{2})?$")] = None,
    include_provisional: bool = True,
    exchange: Annotated[str, Query(max_length=40)] = "",
):
    # The upstream end is inclusive. Discard the boundary bar, if still present.
    boundary = (before or "").replace("T", " ")
    norm_exchange = normalize_exchange(exchange)
    history_params: dict[str, Any] = {
        "ticker": ticker, "timeframe": timeframe, "end": boundary,
        "limit": limit + 1 + bool(boundary), "sort_dir": "desc",
    }
    if norm_exchange:
        history_params["exchange"] = norm_exchange
    history_task = upstream(request, f"{MARKET_DATA_URL}/market-data/prices/history", **history_params)
    hourly = {}
    provisional_hourly = not boundary and timeframe in ("H", "4H") and include_provisional
    if provisional_hourly:
        prov_task = fetch_provisional_intraday(request, ticker.strip().upper(), norm_exchange, timeframe)
        history, hourly, quote = await asyncio.gather(
            history_task,
            prov_task,
            fetch_optional_quote(request, ticker, norm_exchange),
        )
        hourly_rows, daily_rows = [], []
    elif not boundary and include_provisional and timeframe in ("D", "W", "M"):
        extra_tasks = [
            fetch_optional_history(request, ticker, "H", limit=48, exchange=norm_exchange),
            fetch_optional_quote(request, ticker, norm_exchange),
        ]
        if timeframe == "W":
            extra_tasks.append(fetch_optional_history(request, ticker, "D", limit=7, exchange=norm_exchange))
        elif timeframe == "M":
            extra_tasks.append(fetch_optional_history(request, ticker, "D", limit=35, exchange=norm_exchange))
        results = await asyncio.gather(history_task, *extra_tasks)
        history = results[0]
        hourly_rows = results[1]
        quote = results[2]
        daily_rows = results[3] if timeframe in ("W", "M") else []
    else:
        history = await history_task
        hourly_rows, quote, daily_rows = [], None, []

    rows = history["rows"]
    if boundary:
        rows = [row for row in rows if row["datetime"].replace("T", " ") < boundary]
    has_more = len(rows) > limit
    selected = rows[:limit]
    bars = [
        [row["datetime"], row["open"], row["high"], row["low"], row["close"]]
        for row in reversed(selected)
    ]

    # Fallback for non-IBKR tickers (Yahoo / EU) without persisted 4H rows: aggregate from H on the fly.
    fallback_4h = False
    if timeframe == "4H" and not bars:
        h_limit = min(limit * 4 + 4, 3000)
        h_params: dict[str, Any] = {
            "ticker": ticker, "timeframe": "H", "end": boundary,
            "limit": h_limit + 1 + bool(boundary), "sort_dir": "desc",
        }
        if norm_exchange:
            h_params["exchange"] = norm_exchange
        h_history = await upstream(request, f"{MARKET_DATA_URL}/market-data/prices/history", **h_params)
        h_rows = h_history["rows"]
        if boundary:
            h_rows = [row for row in h_rows if row["datetime"].replace("T", " ") < boundary]
        h_has_more = len(h_rows) > h_limit
        aggregated = aggregate_hourly_to_4h(list(reversed(h_rows[:h_limit])))
        if len(aggregated) > limit:
            has_more = True
            bars = aggregated[-limit:]
        else:
            has_more = h_has_more
            bars = aggregated
        fallback_4h = True

    provisional: dict[str, str] | None = None
    if not boundary and include_provisional and timeframe in ("D", "W", "M"):
        last_date = parse_iso_date(bars[-1][0]) if bars else None
        if timeframe == "D":
            built = build_provisional_daily(last_date, hourly_rows, quote)
        elif timeframe == "W":
            built = build_provisional_weekly(last_date, daily_rows, hourly_rows, quote)
        else:
            built = build_provisional_monthly(last_date, daily_rows, hourly_rows, quote)
        if built is not None:
            bar, source = built
            bars.append(bar)
            provisional = {"datetime": bar[0], "source": source}

    before_label = (bars[0][0] if bars else None) if fallback_4h else (selected[-1]["datetime"] if has_more else None)
    result = {
        "candles": bars,
        "before": before_label if has_more else None,
        "provisional": provisional,
    }
    if provisional_hourly:
        result["hourly_ibkr"] = hourly.get("eligible")
        result["provisional_hours"] = merge_provisional_hours(
            bars,
            hourly.get("rows", []),
            quote,
            window_hours=4 if timeframe == "4H" else 1,
            default_source="IBKR 4H" if timeframe == "4H" else "IBKR 5 min",
        )
    return result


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
    exchange: Annotated[str, Query(max_length=40)] = "",
):
    """Read a ticker's active IBKR position, orders, post-purchase sells, Journal alerts and quotes.

    Matches Market Position by symbol and exchange. No writes or provider downloads occur;
    source timestamps retain their original meaning.
    """
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    clean_exchange = normalize_exchange(exchange)

    async def position():
        response = await request.app.state.client.get(
            f"{MARKET_POSITION_URL}/internal/positions/detail",
            params={"symbol": symbol, "exchange": clean_exchange},
            headers=market_position_headers(),
        )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError("Invalid Market Position payload")
        return {
            "position": payload.get("position"),
            "active_orders": payload.get("active_orders") or [],
            "executed_sells": payload.get("executed_sells") or [],
        }

    async def prices():
        if clean_exchange:
            listings = dict.fromkeys([(symbol, clean_exchange), ("EURUSD=X", "CCY")])
            body = {"items": [{"ticker": ticker, "exchange": venue} for ticker, venue in listings]}
        else:
            body = {"tickers": list(dict.fromkeys([symbol, "EURUSD=X"]))}
        response = await request.app.state.client.post(
            f"{LIVE_PRICING_URL}/live-prices/resolved-summary", json=body,
        )
        response.raise_for_status()
        rows = [row for row in response.json()["rows"] if not clean_exchange or
                (row["ticker"], normalize_exchange(row.get("exchange"))) in listings]
        fields = (
            "current_price", "price_source", "price_as_of", "data_status",
            "price_session_date", "market_state", "live_open", "exchangeTimezoneName",
            "live_session", "live_venue", "price_phase",
            "bid", "ask", "bid_size", "ask_size", "last_size", "bid_received_at", "ask_received_at",
        )
        result = {row["ticker"]: {field: row.get(field) for field in fields} for row in rows}
        for row in rows:
            if row["ticker"] == symbol and isinstance(row.get("ibkr"), dict):
                result[symbol]["ibkr"] = row["ibkr"]
        return result

    async def fallback_fx(use_live_summary: bool) -> dict | None:
        if use_live_summary:
            try:
                response = await request.app.state.client.post(
                    f"{LIVE_PRICING_URL}/live-prices/summary",
                    json={"items": [{"ticker": "EURUSD=X", "exchange": "CCY"}]},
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
                    params={"ticker": "EURUSD=X", "exchange": "CCY", "timeframe": timeframe, "limit": 1, "sort_dir": "desc"},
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

    async def note_alerts():
        alert_params: dict[str, Any] = {"ticker": symbol}
        norm_exch = normalize_exchange(clean_exchange)
        if norm_exch:
            alert_params["exchange"] = norm_exch
        payload = await upstream(request, f"{NOTES_URL}/notes/alerts", **alert_params)
        return payload["alert_levels"]

    plan, quotes, alerts = await asyncio.gather(position(), prices(), note_alerts(), return_exceptions=True)
    alerts_failed = isinstance(alerts, Exception)
    plan_failed = isinstance(plan, Exception)
    prices_failed = isinstance(quotes, Exception)
    quotes = {} if prices_failed else quotes
    fx = quotes.get("EURUSD=X")
    if positive_float((fx or {}).get("current_price")) is None:
        fx = await fallback_fx(use_live_summary=not prices_failed)
    return {
        "position": None if plan_failed else plan["position"],
        "active_orders": [] if plan_failed else plan["active_orders"],
        "executed_sells": [] if plan_failed else plan["executed_sells"],
        "position_status": "unavailable" if plan_failed else "ok",
        "note_alert_levels": None if alerts_failed else alerts,
        "note_alerts_status": "unavailable" if alerts_failed else "ok",
        "quote": quotes.get(symbol),
        "fx": fx,
        "prices_status": "unavailable" if prices_failed else "ok",
    }


class TickerAlertListing(BaseModel):
    ticker: str = Field(min_length=1, max_length=120)
    exchange: str = Field(min_length=1, max_length=40)


class TickerAlertFilterRequest(BaseModel):
    """Bound the Graph watchlist request and validate its alert mode."""

    tickers: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(default_factory=list, max_length=250)
    listings: list[TickerAlertListing] = Field(default_factory=list, max_length=250)
    status: str = Field(min_length=1, max_length=128)
    mode: Literal["configured", "active"]


@app.post("/api/ticker-alerts")
async def ticker_alerts(request: Request, payload: TickerAlertFilterRequest) -> dict[str, Any]:
    """Read qualified matches from Journal without deriving hits in Graph."""
    symbols = list(dict.fromkeys(ticker.strip().upper() for ticker in payload.tickers if ticker.strip()))
    listings = {listing_pair(item.ticker, item.exchange) for item in payload.listings}
    body = {"tickers": symbols, "status": payload.status, "mode": payload.mode}
    if listings:
        body["listings"] = [dict(ticker=ticker, exchange=exchange) for ticker, exchange in sorted(listings)]
    try:
        response = await request.app.state.client.post(f"{NOTES_URL}/notes/alert-filter", json=body)
        response.raise_for_status()
        data = response.json()
        matches = data.get("tickers")
        if not isinstance(matches, list) or not all(isinstance(ticker, str) for ticker in matches):
            raise ValueError("Invalid Journal alert matches")
        returned = {"tickers": [ticker for ticker in symbols if ticker in set(matches)]}
        if listings:
            matches_by_listing = {(row["ticker"], row["exchange"]) for row in data["listings"]}
            returned["listings"] = [dict(ticker=ticker, exchange=exchange)
                                    for ticker, exchange in sorted(listings & matches_by_listing)]
        return returned
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise HTTPException(502, "Allarmi del diario non disponibili.") from exc


@app.get("/api/latest-note")
async def latest_note(
    request: Request,
    ticker: str = Query(min_length=1, max_length=120),
    exchange: str = Query(default="", max_length=40),
) -> dict[str, Any]:
    """Return the latest read-only Journal entry and its status color for one listing."""
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(400, "Ticker non valido.")
    params: dict[str, Any] = {"ticker": symbol, "limit": 1, "offset": 0}
    norm_exch = normalize_exchange(exchange)
    if norm_exch:
        params["exchange"] = norm_exch

    async def read_note() -> dict[str, Any] | None:
        response = await request.app.state.client.get(f"{NOTES_URL}/journal", params=params)
        response.raise_for_status()
        payload = response.json()
        rows = payload.get("rows")
        if not isinstance(rows, list):
            raise ValueError("Invalid Journal rows payload")
        return rows[0] if rows and isinstance(rows[0], dict) else None

    async def read_status_colors() -> dict[str, str]:
        try:
            response = await request.app.state.client.get(f"{CONFIG_URL}/config/note")
            response.raise_for_status()
            statuses = (response.json().get("payload") or {}).get("note_statuses") or {}
            if not isinstance(statuses, dict):
                return {}
            return {
                str(name): str(cfg.get("color") or "")
                for name, cfg in statuses.items()
                if isinstance(cfg, dict) and isinstance(cfg.get("color"), str)
            }
        except (httpx.HTTPError, ValueError, TypeError, AttributeError):
            return {}

    try:
        note_row, colors = await asyncio.gather(read_note(), read_status_colors())
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise HTTPException(502, "Ultima nota non disponibile.") from exc

    status_color = colors.get(str(note_row.get("status") or "")) if note_row else None
    return {"note": note_row, "status_color": status_color or None}


@app.get("/api/notes/{note_id}/image")
async def latest_note_image(request: Request, note_id: str) -> Response:
    """Proxy a read-only Journal attachment so Graph can open it in its image dialog."""
    clean_id = note_id.strip()
    if not clean_id or clean_id in {".", ".."} or "/" in clean_id or len(clean_id) > 128:
        raise HTTPException(404, "Immagine non trovata.")
    try:
        response = await request.app.state.client.get(
            f"{NOTES_URL}/journal/{quote(clean_id, safe='')}/image"
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Immagine della nota non disponibile.") from exc
    if response.status_code == 404:
        raise HTTPException(404, "Immagine non trovata.")
    if response.status_code >= 400:
        raise HTTPException(502, "Immagine della nota non disponibile.")
    media_type = response.headers.get("content-type", "application/octet-stream").split(";", 1)[0].strip()
    return Response(
        content=response.content,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=300"},
    )


class TickerPricesRequest(BaseModel):
    """Bound one read-only price batch and each requested ticker identifier."""

    tickers: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(default_factory=list, max_length=250)
    listings: list[TickerAlertListing] = Field(default_factory=list, max_length=250)
    exchanges: dict[str, str] = Field(default_factory=dict)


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


def finite_number(value: object) -> float | None:
    try:
        if value is None or isinstance(value, bool):
            return None
        parsed = float(value)
        return parsed if isfinite(parsed) else None
    except (TypeError, ValueError, OverflowError):
        return None


def watchlist_price_row(symbol: str, row: dict) -> dict:
    """Return regular (live or last-close) and optional extended-hours percentage changes."""
    regular = finite_number(row.get("regular_change_pct"))
    extended = finite_number(row.get("extended_change_pct"))
    live_session = row.get("live_session")
    if not live_session and "regular_change_pct" not in row and "extended_change_pct" not in row:
        # Backward-compatible fallback if live-pricing-service has not been upgraded yet.
        regular = open_session_change(row)
    is_regular_live = (
        row.get("market_state") == "open"
        and not live_session
        and row.get("price_source") == "live"
    )
    change_mode = "live" if (regular is not None and is_regular_live) else ("close" if regular is not None else None)
    best_price = positive_float(row.get("current_price"))
    if best_price is None:
        best_price = positive_float(row.get("last_close"))
    return {
        "ticker": symbol,
        "price": best_price,
        "change_pct": regular,
        "change_mode": change_mode,
        "ext_change_pct": extended,
        "ext_session": live_session if extended is not None else None,
    }


@app.post("/api/ticker-prices")
async def ticker_prices(request: Request, payload: TickerPricesRequest):
    """Return regular (live or last-close) and extended-hours percentage changes for up to 250 tickers.

    The endpoint reads cached/resolved service snapshots and never fetches provider
    quotes or writes data. Upstream failure is explicit.
    """
    listings = dict.fromkeys(
        listing_pair(item.ticker, item.exchange) for item in payload.listings
    )
    if any(not ticker or not exchange for ticker, exchange in listings):
        raise HTTPException(422, "Indica ticker e borsa.")
    for raw in payload.tickers:
        if symbol := raw.strip().upper():
            listings.setdefault((symbol, normalize_exchange(payload.exchanges.get(symbol, ""))))
    if not listings:
        return {"rows": []}
    try:
        # Keep symbol-only requests from older clients separate from qualified responses.
        by_listing = {}
        for qualified in (True, False):
            batch = [(ticker, exchange) for ticker, exchange in listings if bool(exchange) == qualified]
            if not batch:
                continue
            body = ({"items": [{"ticker": ticker, "exchange": exchange} for ticker, exchange in batch]}
                    if qualified else {"tickers": [ticker for ticker, _ in batch]})
            response = await request.app.state.client.post(
                f"{LIVE_PRICING_URL}/live-prices/resolved-summary", json=body,
            )
            response.raise_for_status()
            for row in response.json()["rows"]:
                key = (row["ticker"], normalize_exchange(row.get("exchange"))) if qualified else (row["ticker"], "")
                by_listing[key] = row
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(502, "Variazioni live temporaneamente non disponibili.") from exc
    rows = []
    for ticker, exchange in listings:
        row = watchlist_price_row(ticker, by_listing.get((ticker, exchange), {}))
        if exchange:
            row["exchange"] = exchange
        rows.append(row)
    return {"rows": rows}


class ChartOptionsPayload(BaseModel):
    model_config = ConfigDict(extra="allow")

    poc_all: bool = False
    poc_high: bool = False
    poc_custom: bool = False


class ChartConfigPayload(BaseModel):
    schema_version: Annotated[int, Field(ge=1, le=100)] = 1
    options: ChartOptionsPayload = Field(default_factory=ChartOptionsPayload)
    drawings: list[dict[str, Any]] = Field(default_factory=list, max_length=500)


class PocRange(BaseModel):
    timeframe: Literal["H", "4H", "D", "W", "M"]
    start: Annotated[str, Field(min_length=10, max_length=19)]
    end: Annotated[str, Field(min_length=10, max_length=19)]

    def bounds(self) -> tuple[datetime, datetime]:
        if self.timeframe in ("H", "4H"):
            first, last = (datetime.strptime(value, "%Y-%m-%d %H:%M:%S") for value in (self.start, self.end))
            if (first.isoformat(" "), last.isoformat(" ")) != (self.start, self.end):
                raise ValueError("Orario non valido.")
            return first, last + timedelta(seconds=1)
        first, last = (date.fromisoformat(value) for value in (self.start, self.end))
        if (first.isoformat(), last.isoformat()) != (self.start, self.end):
            raise ValueError("Data non valida.")
        if self.timeframe == "W":
            if first.weekday() != 4 or last.weekday() != 4:
                raise ValueError("Data settimanale non valida.")
            first -= timedelta(days=4)
            last += timedelta(days=2)
        elif self.timeframe == "M":
            if first != monthly_business_date(first) or last != monthly_business_date(last):
                raise ValueError("Data mensile non valida.")
            first = first.replace(day=1)
        return datetime.combine(first, datetime.min.time()), datetime.combine(last + timedelta(days=1), datetime.min.time())

    @model_validator(mode="after")
    def validate_bounds(self):
        try:
            if self.start > self.end:
                raise ValueError("L'inizio deve precedere la fine.")
            self.bounds()
        except OverflowError as exc:
            raise ValueError("Intervallo non valido.") from exc
        return self


PocId = Annotated[str, Field(pattern=r"^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$")]


class CustomPocOptions(BaseModel):
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] = "#7c3aed"
    progressive: bool = True
    fixed: bool = False
    visible: bool = True
    show_volume_profile: bool = False
    show_volume_profile_outline: bool = True
    volume_profile_fill_opacity: Annotated[int, Field(ge=0, le=100)] = 20
    volume_profile_side: Literal["left", "right"] = "left"


class CustomPoc(PocRange, CustomPocOptions):
    type: Literal["custom_poc"] = "custom_poc"
    id: PocId
    extend_to_latest: bool = False


class CustomPocQuery(PocRange):
    display_timeframe: Literal["H", "4H", "D", "W", "M"]
    tick_size: Annotated[float | None, Field(gt=0, allow_inf_nan=False)] = None
    progressive: bool = True
    points_from: date | None = None
    points_until: date | None = None
    include_volume_profile: bool = False


class LineStylePayload(BaseModel):
    color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
    width: Annotated[float, Field(ge=0.5, le=5.0)] = 1.5
    dash: Literal["solid", "dashed", "dotted", "dashdot"] = "solid"


class DrawingPoint(BaseModel):
    time: Annotated[int, Field(ge=-8640000000000000, le=8640000000000000)]
    price: Annotated[float, Field(allow_inf_nan=False)]


class DrawingObject(LineStylePayload):
    type: Literal[*DRAWING_TYPES]
    id: PocId
    points: Annotated[list[DrawingPoint], Field(min_length=1, max_length=3)]
    visible: bool = True
    fill: bool = True
    fill_opacity: Annotated[int, Field(ge=0, le=100)] = 20
    extend_right: bool = False
    show_price_delta: bool = False
    show_base: bool = True
    show_up: bool = True
    show_down: bool = True
    base_color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] = "#ef4444"
    up_color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] = "#2563eb"
    down_color: Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")] = "#2563eb"
    up_dev: Annotated[float, Field(ge=0.1, le=10.0)] = 2.0
    down_dev: Annotated[float, Field(ge=0.1, le=10.0)] = 2.0
    show_pearson_r: bool = True
    text: Annotated[str, Field(max_length=200)] = ""
    font_size: Annotated[int, Field(ge=10, le=40)] = 14

    @model_validator(mode="after")
    def validate_geometry(self):
        expected_points = (
            3 if self.type == "arc"
            else 2 if self.type in ("measure", "segment", "rectangle", "regression")
            else 1
        )
        if len(self.points) != expected_points:
            raise ValueError("Numero di punti non valido.")
        if self.type in ("rectangle", "regression"):
            self.points.sort(key=lambda point: point.time)
        if self.type == "arc":
            endpoints = sorted(self.points[:2], key=lambda point: point.time)
            base_price = endpoints[0].price
            endpoints[1] = DrawingPoint(time=endpoints[1].time, price=base_price)
            self.points = [endpoints[0], endpoints[1], self.points[2]]
        if self.type == "text":
            self.text = self.text.strip()
            if not self.text:
                raise ValueError("Inserire il testo.")
        return self


class CalculatorTargetPayload(BaseModel):
    price: Annotated[float | None, Field(gt=0, allow_inf_nan=False)] = None
    qty: Annotated[int | None, Field(gt=0)] = None


class CalculatorPlanPayload(BaseModel):
    entry_price: Annotated[float | None, Field(gt=0, allow_inf_nan=False)] = None
    entry_qty: Annotated[int | None, Field(gt=0)] = None
    stop_price: Annotated[float | None, Field(gt=0, allow_inf_nan=False)] = None
    tps: Annotated[list[CalculatorTargetPayload], Field(max_length=3)] = Field(default_factory=list)


class ChartConfigPatch(BaseModel):
    poc_all: bool | None = None
    poc_high: bool | None = None
    poc_custom: bool | None = None
    calculator: CalculatorPlanPayload | None = None
    clear_calculator: bool = False
    custom_poc: CustomPoc | None = None
    remove_custom_poc: PocId | None = None
    drawing: DrawingObject | None = None
    remove_drawing: PocId | None = None

    @model_validator(mode="after")
    def validate_operation(self):
        if sum(value is not None for value in (self.custom_poc, self.remove_custom_poc, self.drawing, self.remove_drawing)) > 1:
            raise ValueError("Selezionare una sola operazione su un oggetto.")
        return self


ALLOWED_LINE_KEYS = {
    "entry", "stop", "target", "buy_order", "reached", "live", "poc_all", "poc_high", "poc_custom",
    "alert_pull_back", "alert_breakout", "bid", "ask",
    "calc_entry", "calc_stop", "calc_target",
}


class GlobalConfigPayload(BaseModel):
    schema_version: Annotated[int, Field(ge=1, le=100)] = 1
    line_styles: dict[str, LineStylePayload] = Field(default_factory=dict)
    custom_poc_defaults: CustomPocOptions | None = None


def resolved_global_config(config):
    return {
        **config,
        "custom_poc_defaults": CustomPocOptions.model_validate(config["custom_poc_defaults"]).model_dump(),
    }


async def poc_distribution(request: Request) -> str:
    try:
        market_cfg = await upstream(request, f"{CONFIG_URL}/config/market")
        configured = (market_cfg.get("payload") or {}).get("volume_profile_distribution")
        if configured in ("min-max", "open-close", "close"):
            return configured
    except HTTPException:
        pass
    return "min-max"


@app.post("/api/custom-poc")
async def custom_poc_profile(
    request: Request, payload: CustomPocQuery,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    exchange: Annotated[str, Query(max_length=40)] = "",
):
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    start, stop = payload.bounds()
    params = {
        "ticker": symbol, "start": start.isoformat(), "stop": stop.isoformat(),
        "timeframe": payload.display_timeframe, "progressive": str(payload.progressive).lower(),
        "volume_distribution": await poc_distribution(request),
    }
    if venue := normalize_exchange(exchange):
        params["exchange"] = venue
    if payload.tick_size is not None:
        params["tick_size"] = payload.tick_size
    if payload.points_from is not None:
        params["points_from"] = payload.points_from.isoformat()
    if payload.points_until is not None:
        params["points_until"] = payload.points_until.isoformat()
    if payload.include_volume_profile:
        params["include_volume_profile"] = "true"
    try:
        response = await request.app.state.client.get(
            f"{MARKET_DATA_URL}/market-data/custom-poc", params=params,
            timeout=httpx.Timeout(8, read=25),
        )
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or (
            payload.include_volume_profile and not isinstance(result.get("volume_profile"), list)
        ):
            raise ValueError("Profilo volumi assente nella risposta.")
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "POC Custom temporaneamente non disponibile.") from exc
    last = stop - timedelta(seconds=1)
    if payload.display_timeframe in ("H", "4H"):
        bounds = [start.isoformat(" "), last.isoformat(" ")]
    elif payload.display_timeframe == "W":
        bounds = [weekly_business_date(value.date()).isoformat() for value in (start, last)]
    elif payload.display_timeframe == "M":
        bounds = [monthly_business_date(value.date()).isoformat() for value in (start, last)]
    else:
        bounds = [value.date().isoformat() for value in (start, last)]
    return {**result, "start": bounds[0], "end": bounds[1]}


def _empty_volume_profile(symbol: str, custom_poc_date: str = "") -> dict[str, Any]:
    return {
        "ticker": symbol,
        "volume_profile": [],
        "volume_high_profile": [],
        "custom_volume_profile": [],
        "poc_price": None,
        "poch_price": None,
        "poch_peak_date": None,
        "custom_poc_price": None,
        "custom_poc_date": custom_poc_date,
    }


def _normalize_iso_date(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        return ""
    try:
        parsed = date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError("Data non valida (atteso YYYY-MM-DD).") from exc
    if parsed.isoformat() != cleaned:
        raise ValueError("Data non valida (atteso YYYY-MM-DD).")
    return cleaned


async def _fetch_weekly_volume_profile(
    request: Request,
    symbol: str,
    exchange: str = "",
    tick_size: float | None = None,
    custom_poc_date: str = "",
) -> tuple[dict[str, Any], bool]:
    """Fetch authoritative POC, POCH and POCC volume profiles from Market Data Service."""
    params: dict[str, Any] = {"ticker": symbol, "volume_distribution": await poc_distribution(request)}
    if tick_size is not None and isfinite(tick_size) and tick_size > 0:
        params["tick_size"] = tick_size
    norm_exch = normalize_exchange(exchange)
    if norm_exch:
        params["exchange"] = norm_exch
    if custom_poc_date:
        params["custom_poc_date"] = custom_poc_date
    try:
        response = await request.app.state.client.get(
            f"{MARKET_DATA_URL}/market-data/weekly-volume-profile", params=params
        )
        if response.status_code == 404:
            return _empty_volume_profile(symbol, custom_poc_date), False
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "Volume profile temporaneamente non disponibile.") from exc
    return {
        "ticker": symbol,
        "volume_profile": payload.get("volume_profile") or [],
        "volume_high_profile": payload.get("volume_high_profile") or [],
        "custom_volume_profile": payload.get("custom_volume_profile") or [],
        "poc_price": payload.get("poc_price"),
        "poch_price": payload.get("poch_price"),
        "poch_peak_date": payload.get("poch_peak_date"),
        "custom_poc_price": payload.get("custom_poc_price"),
        "custom_poc_date": str(payload.get("custom_poc_date") or custom_poc_date).strip(),
    }, True


@app.get("/api/volume-profile")
async def volume_profile(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    tick_size: Annotated[float | None, Query(gt=0)] = None,
    exchange: Annotated[str, Query(max_length=40)] = "",
    custom_poc_date: Annotated[str, Query(max_length=10)] = "",
):
    """Read server-calculated POC, POCH and POCC volume profiles."""
    symbol = ticker.strip().upper()
    if not symbol:
        raise HTTPException(422, "Ticker obbligatorio.")
    try:
        normalized_date = _normalize_iso_date(custom_poc_date)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    profile, _ = await _fetch_weekly_volume_profile(
        request, symbol, exchange=exchange, tick_size=tick_size, custom_poc_date=normalized_date
    )
    return profile


class PoccUpdatePayload(BaseModel):
    ticker: Annotated[str, Field(min_length=1, max_length=120)]
    exchange: Annotated[str, Field(min_length=1, max_length=40)]
    custom_poc_date: Annotated[str, Field(max_length=10)] = ""
    tick_size: Annotated[float | None, Field(gt=0, allow_inf_nan=False)] = None

    @model_validator(mode="after")
    def validate_date(self):
        self.custom_poc_date = _normalize_iso_date(self.custom_poc_date)
        return self


@app.put("/api/pocc")
async def put_pocc(request: Request, payload: PoccUpdatePayload):
    """Save or clear a ticker's custom_poc_date in Ticker Service and immediately recalculate POCC."""
    symbol = payload.ticker.strip().upper()
    venue = normalize_exchange(payload.exchange)
    if not symbol or not venue:
        raise HTTPException(422, "Indica ticker e borsa.")
    try:
        update_resp = await request.app.state.client.put(
            f"{TICKER_URL}/tickers/{symbol}",
            params={"exchange": venue},
            json={"custom_poc_date": payload.custom_poc_date},
            timeout=10,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Servizio Ticker temporaneamente non disponibile.") from exc
    if update_resp.status_code >= 400:
        detail = "Impossibile aggiornare la data POCC nell'anagrafica ticker."
        try:
            body = update_resp.json()
            if isinstance(body, dict) and isinstance(body.get("detail"), str):
                detail = body["detail"]
        except ValueError:
            pass
        raise HTTPException(update_resp.status_code if update_resp.status_code < 500 else 502, detail)

    profile, found = await _fetch_weekly_volume_profile(
        request, symbol, exchange=venue, tick_size=payload.tick_size, custom_poc_date=payload.custom_poc_date
    )
    if found:
        poc_levels = {
            "POC": profile["poc_price"],
            "POCH": profile["poch_price"],
            "POCC": profile["custom_poc_price"] if payload.custom_poc_date else None,
        }
        try:
            sync_resp = await request.app.state.client.patch(
                f"{TICKER_URL}/tickers/{symbol}/poc-levels",
                params={"exchange": venue},
                json=poc_levels,
                timeout=10,
            )
            sync_resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise HTTPException(502, "Data salvata, ma sincronizzazione livello POCC non riuscita.") from exc

    return {
        "ticker": symbol,
        "exchange": venue,
        "custom_poc_date": payload.custom_poc_date,
        "profile": profile,
    }


@app.get("/api/chart-config")
async def get_chart_config(
    request: Request,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    exchange: Annotated[str, Query(min_length=1, max_length=40)],
):
    symbol = ticker.strip().upper()
    venue = normalize_exchange(exchange)
    if not symbol or not venue:
        raise HTTPException(422, "Indica ticker e borsa.")
    try:
        return await request.app.state.config_store.get(symbol, venue)
    except Exception as exc:
        raise HTTPException(503, "Archivio configurazioni grafico temporaneamente non disponibile.") from exc


@app.put("/api/chart-config")
async def put_chart_config(
    request: Request,
    payload: ChartConfigPayload,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    exchange: Annotated[str, Query(min_length=1, max_length=40)],
):
    symbol = ticker.strip().upper()
    venue = normalize_exchange(exchange)
    if not symbol or not venue:
        raise HTTPException(422, "Indica ticker e borsa.")
    try:
        return await request.app.state.config_store.save(
            symbol,
            payload.schema_version,
            payload.options.model_dump(),
            payload.drawings,
            venue,
        )
    except Exception as exc:
        raise HTTPException(503, "Impossibile salvare la configurazione del grafico.") from exc


@app.patch("/api/chart-config")
async def patch_chart_config(
    request: Request, payload: ChartConfigPatch,
    ticker: Annotated[str, Query(min_length=1, max_length=120)],
    exchange: Annotated[str, Query(min_length=1, max_length=40)],
):
    symbol = ticker.strip().upper()
    venue = normalize_exchange(exchange)
    if not symbol or not venue:
        raise HTTPException(422, "Indica ticker e borsa.")
    options = payload.model_dump(include={"poc_all", "poc_high", "poc_custom"}, exclude_none=True)
    if payload.clear_calculator:
        options["calculator"] = None
    elif payload.calculator is not None:
        options["calculator"] = payload.calculator.model_dump()
    drawing = payload.custom_poc or payload.drawing
    target_type = drawing.type if drawing else "custom_poc" if payload.remove_custom_poc else None
    try:
        return await request.app.state.config_store.patch(
            symbol, options, drawing.id if drawing else (payload.remove_custom_poc or payload.remove_drawing),
            drawing.model_dump() if drawing else None, target_type,
            venue,
        )
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except Exception as exc:
        raise HTTPException(503, "Impossibile salvare la configurazione del grafico.") from exc


class PositionStopPayload(BaseModel):
    account: str = Field(min_length=1, max_length=64)
    conid: int = Field(gt=0, le=9_007_199_254_740_991)
    price: float = Field(gt=0, allow_inf_nan=False)


@app.put("/api/position-stop")
async def put_position_stop(request: Request, payload: PositionStopPayload):
    """Save or update an active position's stop loss in Market Position."""
    try:
        response = await request.app.state.client.put(
            f"{MARKET_POSITION_URL}/internal/positions/stop",
            headers=market_position_headers(),
            json={"account": payload.account, "conid": payload.conid, "price": payload.price},
            timeout=10,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Market Position non raggiungibile.") from exc
    if response.status_code >= 400:
        detail = "Impossibile salvare lo stop loss in Market Position."
        try:
            body = response.json()
            if isinstance(body, dict) and isinstance(body.get("detail"), str):
                detail = body["detail"]
        except ValueError:
            pass
        raise HTTPException(response.status_code, detail)
    return response.json()


@app.get("/api/calculator-settings")
async def get_calculator_settings(request: Request):
    """Read Market Position risk and RR thresholds from Market Config."""
    try:
        cfg = await upstream(request, f"{CONFIG_URL}/config/market_position")
    except HTTPException:
        return {
            "portfolio_value_eur": None,
            "portfolio_value_usd": None,
            "max_risk_fraction": None,
            "target_risk_reward": None,
            "status": "unavailable",
        }
    payload = cfg.get("payload") if isinstance(cfg, dict) else {}
    if not isinstance(payload, dict):
        payload = {}
    return {
        "portfolio_value_eur": payload.get("portfolio_value_eur"),
        "portfolio_value_usd": payload.get("portfolio_value_usd"),
        "max_risk_fraction": payload.get("max_risk_fraction"),
        "target_risk_reward": payload.get("target_risk_reward"),
        "status": "ok",
    }


@app.get("/api/global-config")
async def get_global_config(request: Request):
    try:
        return resolved_global_config(await request.app.state.config_store.get_global())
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
        defaults = payload.custom_poc_defaults
        config = await request.app.state.config_store.save_global(
            payload.schema_version, filtered, defaults.model_dump() if defaults is not None else None,
        )
        return resolved_global_config(config)
    except Exception as exc:
        raise HTTPException(503, "Impossibile salvare la configurazione globale.") from exc


frontend = StaticFiles(directory=FRONTEND, html=True)
app.mount("/", GZipMiddleware(frontend, minimum_size=1024, compresslevel=4), name="frontend")

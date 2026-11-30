import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.staticfiles import StaticFiles


SERVICE = "market-graph"
TICKER_URL = os.getenv("TICKER_SERVICE_URL", "http://ticker-router:8002").rstrip("/")
CONFIG_URL = os.getenv("CONFIG_SERVICE_URL", "http://config-router:8001").rstrip("/")
MARKET_DATA_URL = os.getenv("MARKET_DATA_SERVICE_URL", "http://market-data-router:8003").rstrip("/")
FRONTEND = Path(__file__).resolve().parents[2] / "frontend"
PAGE_SIZE = 1000


@asynccontextmanager
async def lifespan(app: FastAPI):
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


@app.get("/api/tickers")
async def tickers(request: Request):
    first, config = await asyncio.gather(
        upstream(request, f"{TICKER_URL}/tickers", page=1, page_size=PAGE_SIZE),
        upstream(request, f"{CONFIG_URL}/config/note"),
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
        items.append({
            "ticker": row["ticker"],
            "name": row.get("shortName") or "",
            "status": canonical.get(key, status),
            "currency": row.get("currency") or "",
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


app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")

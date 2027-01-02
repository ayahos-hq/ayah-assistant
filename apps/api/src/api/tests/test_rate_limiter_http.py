"""HTTP-level rate limiter regressions; Redis integration is loopback-only."""

from __future__ import annotations

import asyncio
import os
import uuid
from datetime import datetime, timezone
from urllib.parse import urlparse

import httpx
import jwt
import pytest
from fastapi import FastAPI

from api.middleware import rate_limiter as rate_module

SECRET = "test-signing-secret-at-least-32-bytes-long"


def build_app(limiter: rate_module.RateLimiter) -> FastAPI:
    app = FastAPI()
    app.middleware("http")(limiter)

    @app.get("/probe")
    async def probe():
        return {"ok": True}

    return app


def request_headers(index: int) -> dict[str, str]:
    token = jwt.encode(
        {"sub": f"forged-{index}"}, "untrusted-test-key-at-least-32-bytes", algorithm="HS256"
    )
    return {"Authorization": f"Bearer {token}"}


async def exercise_concurrency(
    monkeypatch: pytest.MonkeyPatch, window: str, *, degraded: bool
) -> None:
    monkeypatch.setenv("JWT_SECRET_KEY", SECRET)
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    fixed = datetime.now(timezone.utc).replace(tzinfo=None, second=30, microsecond=0)

    class FixedDatetime(datetime):
        @classmethod
        def utcnow(cls):
            return fixed

    monkeypatch.setattr(rate_module, "datetime", FixedDatetime)
    limiter = rate_module.RateLimiter(
        requests_per_minute=5 if window == "minute" else 100,
        requests_per_hour=5 if window == "hour" else 100,
        environment="test",
    )
    peer = f"2001:db8::{uuid.uuid4().hex[:4]}:{uuid.uuid4().hex[:4]}"
    transport = httpx.ASGITransport(app=build_app(limiter), client=(peer, 1234))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        results = await asyncio.gather(
            *(client.get("/probe", headers=request_headers(i)) for i in range(24))
        )
    assert [r.status_code for r in results].count(200) == 5
    assert [r.status_code for r in results].count(429) == 19
    rejected = next(r for r in results if r.status_code == 429)
    assert rejected.json()["error"]["code"] == "RATE_LIMIT_EXCEEDED"
    assert rejected.json()["error"]["details"]["limit_type"] == window
    assert limiter.backend_degraded is degraded


@pytest.mark.asyncio
async def test_rotating_forged_claims_share_fallback_bucket(monkeypatch: pytest.MonkeyPatch):
    async def unavailable():
        raise ConnectionError("synthetic Redis outage")

    monkeypatch.setattr(rate_module, "get_redis_client", unavailable)
    await exercise_concurrency(monkeypatch, "minute", degraded=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("window", ["minute", "hour"])
async def test_concurrent_requests_cannot_overshoot_redis_limit(
    monkeypatch: pytest.MonkeyPatch, window: str
):
    from redis.asyncio import Redis

    url = os.environ.get("AYAHOS_TEST_REDIS_URL")
    if not url:
        pytest.skip("set AYAHOS_TEST_REDIS_URL to an isolated loopback Redis")
    assert urlparse(url).hostname in {"127.0.0.1", "::1", "localhost"}
    redis = Redis.from_url(url, decode_responses=True)

    async def get_client():
        return redis

    monkeypatch.setattr(rate_module, "get_redis_client", get_client)
    try:
        assert await redis.ping()
        await exercise_concurrency(monkeypatch, window, degraded=False)
    finally:
        await redis.aclose()

"""The obsolete passkey ceremony must fail closed until safely restored.

Only synthetic fixtures are used; no real account, token, database or
external authentication service is contacted.
"""

from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi import FastAPI

from api.auth.router import _runtime, router, routes_passkey
from api.exception_handlers import register_exception_handlers

from .conftest import _user_model


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["/auth", "/api/v1/auth"])
@pytest.mark.parametrize("operation", ["challenge", "register", "auth"])
async def test_unverified_passkey_ceremonies_cannot_mutate_or_mint_session(
    monkeypatch, prefix, operation
):
    fake_user = _user_model(passkey_credential_id="fixture-id", passkey_public_key="fixture-key")
    service = MagicMock()
    service.get_user_by_email = AsyncMock(return_value=fake_user)
    service.update_user = AsyncMock()
    service.update_user_last_login = AsyncMock()
    service_factory = MagicMock(return_value=service)
    monkeypatch.setattr(_runtime, "UserService", service_factory)

    mint_session = AsyncMock()
    mint_access = MagicMock(return_value="synthetic-only-access")
    mint_refresh = MagicMock(return_value="synthetic-only-refresh")
    set_cookies = MagicMock()
    monkeypatch.setattr(routes_passkey, "_db_create_session", mint_session, raising=False)
    monkeypatch.setattr(routes_passkey, "create_session_id", lambda _uid: "test-session", raising=False)
    monkeypatch.setattr(routes_passkey, "create_access_token", mint_access, raising=False)
    monkeypatch.setattr(routes_passkey, "create_refresh_token", mint_refresh, raising=False)
    monkeypatch.setattr(routes_passkey, "_set_auth_cookies", set_cookies, raising=False)
    monkeypatch.setattr(routes_passkey, "record_auth_event", MagicMock(), raising=False)

    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(router)
    app.include_router(router, prefix="/api/v1")

    db_called = MagicMock()

    async def fake_db():
        db_called()
        return MagicMock()

    app.dependency_overrides[_runtime.get_db] = fake_db
    payloads = {
        "challenge": {"email": "user@example.com"},
        "register": {
            "email": "user@example.com", "credential_id": "unverified-fixture",
            "public_key": "unverified-fixture",
        },
        "auth": {
            "email": "user@example.com", "credential_id": "fixture-id",
            "authenticator_data": "unverified-fixture", "client_data_json": "unverified-fixture",
            "signature": "unverified-fixture",
        },
    }
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://unit.test"
    ) as client:
        response = await client.post(f"{prefix}/passkey/{operation}", json=payloads[operation])

    assert response.status_code == 503
    assert response.headers["Cache-Control"] == "no-store"
    assert "Set-Cookie" not in response.headers
    assert "synthetic-only" not in response.text
    db_called.assert_not_called()
    service_factory.assert_not_called()
    service.update_user.assert_not_awaited()
    service.update_user_last_login.assert_not_awaited()
    mint_session.assert_not_awaited()
    mint_access.assert_not_called()
    mint_refresh.assert_not_called()
    set_cookies.assert_not_called()

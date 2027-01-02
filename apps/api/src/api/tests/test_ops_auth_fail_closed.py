"""Synthetic HTTP operational-auth policy regression tests, no real services."""

import time
from unittest.mock import AsyncMock, MagicMock

import jwt
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from api.ops.security import OpsSecurityConfig, ops_security, require_ops_access

KEY = "synthetic-ops-test-secret-at-least-32-bytes"


@pytest.fixture
def mutation_handler():
    return MagicMock()


@pytest.fixture
def client(monkeypatch, mutation_handler):
    monkeypatch.setattr(OpsSecurityConfig, "ENVIRONMENT", "production")
    monkeypatch.setattr(
        OpsSecurityConfig, "OPS_ALLOWED_ENVIRONMENTS", ["production", "development", "staging"]
    )
    monkeypatch.setattr(OpsSecurityConfig, "REQUIRE_AUTH", True)
    monkeypatch.setattr(OpsSecurityConfig, "JWT_SECRET", KEY)
    monkeypatch.setattr(ops_security, "log_audit_event", AsyncMock())
    monkeypatch.setattr(ops_security, "check_rate_limit", AsyncMock(return_value=True))
    app = FastAPI()

    @app.get("/probe")
    @require_ops_access("read")
    async def probe(request: Request):
        return {"ok": True}

    @app.post("/write")
    @require_ops_access("write")
    async def write_probe(request: Request):
        mutation_handler("write")
        return {"ok": True}

    @app.post("/reset")
    @require_ops_access("reset")
    async def reset_probe(request: Request):
        mutation_handler("reset")
        return {"ok": True}

    @app.post("/debug")
    @require_ops_access("debug")
    async def debug_probe(request: Request):
        mutation_handler("debug")
        return {"ok": True}

    with TestClient(app) as test_client:
        yield test_client


def test_production_ops_never_allows_disabled_auth(client, monkeypatch):
    monkeypatch.setattr(OpsSecurityConfig, "REQUIRE_AUTH", False)
    assert client.get("/probe").status_code == 503


@pytest.mark.parametrize("secret", ["", "fallback-secret-key-change-in-production"])
def test_production_ops_refuses_missing_or_unsafe_configuration(client, monkeypatch, secret):
    monkeypatch.setattr(OpsSecurityConfig, "JWT_SECRET", secret)

    def forbidden_decode(*args, **kwargs):
        pytest.fail("JWT verification must not run with unavailable authentication config")

    monkeypatch.setattr(jwt, "decode", forbidden_decode)
    response = client.get("/probe", headers={"Authorization": "Bearer synthetic.invalid"})
    assert response.status_code == 503


def test_configured_signed_operator_is_still_supported(client):
    token = jwt.encode(
        {"user_id": "synthetic", "permissions": ["ops"], "exp": int(time.time()) + 60},
        KEY,
        algorithm="HS256",
    )
    assert client.get("/probe", headers={"Authorization": f"Bearer {token}"}).status_code == 200


@pytest.mark.parametrize("environment", ["development", "staging"])
def test_nonproduction_intentional_anonymous_read_still_works(client, monkeypatch, environment):
    monkeypatch.setattr(OpsSecurityConfig, "ENVIRONMENT", environment)
    monkeypatch.setattr(OpsSecurityConfig, "REQUIRE_AUTH", False)
    assert client.get("/probe").status_code == 200


@pytest.mark.parametrize("environment", ["development", "staging"])
@pytest.mark.parametrize("operation", ["write", "reset", "debug"])
def test_anonymous_nonread_never_reaches_handler(
    client, monkeypatch, mutation_handler, environment, operation
):
    monkeypatch.setattr(OpsSecurityConfig, "ENVIRONMENT", environment)
    monkeypatch.setattr(OpsSecurityConfig, "REQUIRE_AUTH", False)
    response = client.post(f"/{operation}")
    assert response.status_code == 403
    mutation_handler.assert_not_called()
    ops_security.check_rate_limit.assert_not_awaited()
    ops_security.log_audit_event.assert_awaited()


def test_configured_signed_nonproduction_operator_remains_authorized(
    client, monkeypatch, mutation_handler
):
    monkeypatch.setattr(OpsSecurityConfig, "ENVIRONMENT", "staging")
    token = jwt.encode(
        {"user_id": "synthetic", "permissions": ["ops"], "exp": int(time.time()) + 60},
        KEY,
        algorithm="HS256",
    )
    response = client.post("/reset", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    mutation_handler.assert_called_once_with("reset")

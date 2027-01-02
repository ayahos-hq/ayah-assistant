"""Prove production CORS trusts only operator-configured origins."""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient

from api.security_config import build_allowed_origins

FRONTEND = "https://frontend.example.test"
BACKEND = "https://backend.example.test"
RETIRED_RENDER = "https://goblin-backend-dt30.onrender.com"
LEGACY_FRONTEND = "https://goblin-assistant.vercel.app"


def test_production_explicit_origins_do_not_inherit_public_defaults(monkeypatch):
    monkeypatch.setenv("FRONTEND_URL", FRONTEND)
    monkeypatch.setenv("BACKEND_URL", BACKEND)
    assert build_allowed_origins("production", FRONTEND) == [FRONTEND, BACKEND]


def test_production_without_explicit_origins_resolves_empty(monkeypatch):
    monkeypatch.delenv("FRONTEND_URL", raising=False)
    monkeypatch.delenv("BACKEND_URL", raising=False)
    assert build_allowed_origins("production", "") == []


def test_retired_render_origin_is_not_trusted_by_default(monkeypatch):
    monkeypatch.setenv("FRONTEND_URL", FRONTEND)
    monkeypatch.delenv("BACKEND_URL", raising=False)
    app = FastAPI()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=build_allowed_origins("production", ""),
        allow_credentials=True,
        allow_methods=["GET"],
        allow_headers=["Authorization"],
    )

    @app.get("/probe")
    async def probe():
        return {"ok": True}

    with TestClient(app) as client:
        for origin, expected in [
            (FRONTEND, True),
            (RETIRED_RENDER, False),
            (LEGACY_FRONTEND, False),
        ]:
            response = client.options(
                "/probe",
                headers={"Origin": origin, "Access-Control-Request-Method": "GET"},
            )
            assert (response.headers.get("access-control-allow-origin") == origin) is expected
            assert response.status_code == (200 if expected else 400)


def test_development_keeps_local_default_and_explicit_legacy_opt_in():
    origins = build_allowed_origins("development", RETIRED_RENDER)
    assert "http://localhost:3000" in origins
    assert RETIRED_RENDER in origins
    assert RETIRED_RENDER not in build_allowed_origins("development", "")


def test_runtime_production_never_uses_stale_import_time_origins(monkeypatch):
    from api.bootstrap.middleware import install_runtime_middlewares
    from api.security_config import SecurityConfig

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("ALLOWED_ORIGINS", FRONTEND)
    monkeypatch.delenv("FRONTEND_URL", raising=False)
    monkeypatch.delenv("BACKEND_URL", raising=False)
    monkeypatch.setenv("RATE_LIMIT_ENABLED", "true")
    monkeypatch.setenv("LOCAL_LLM_API_KEY", "synthetic-test-key")
    monkeypatch.setattr(SecurityConfig, "ALLOWED_ORIGINS", [RETIRED_RENDER, LEGACY_FRONTEND])
    monkeypatch.setattr(SecurityConfig, "ALLOWED_HEADERS", ["*"])
    app = FastAPI()
    install_runtime_middlewares(app, environment="production")
    with TestClient(app) as client:
        for origin, expected in [
            (FRONTEND, True),
            (RETIRED_RENDER, False),
            (LEGACY_FRONTEND, False),
        ]:
            response = client.options(
                "/probe", headers={"Origin": origin, "Access-Control-Request-Method": "GET"}
            )
            assert (response.headers.get("access-control-allow-origin") == origin) is expected
            assert response.status_code == (200 if expected else 400)

        for header, expected in [("Authorization", 200), ("X-Unexpected-Review-Header", 400)]:
            response = client.options(
                "/probe",
                headers={
                    "Origin": FRONTEND,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": header,
                },
            )
            assert response.status_code == expected

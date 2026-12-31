# Ayah Assistant

A multi-provider, privacy-first AI assistant with observable routing — the live beta of AyahOS, built and led by Fuaad Abdullah since 2025.

![Ayah Assistant main interface](https://heyimfuaad.is-a.dev/projects/goblin-assistant-main-interface.png)

**Live beta:** https://ayah-assistant.vercel.app
**Case study:** https://heyimfuaad.is-a.dev/portfolio/ayah-assistant

## Problem

Single-provider assistants are brittle and hard to control: when the one provider rate-limits, degrades, or changes pricing, the product breaks with it, and users can't see why a given model answered. This needed to be multi-provider, privacy-first, and observable.

## What I built

- Chat interface paired with system status panels — provider health, latency, and routing behavior visible at a glance
- A dedicated FastAPI routing gateway that owns provider selection, health scoring, response normalization, and cost telemetry, instead of calling providers directly from Next.js route handlers
- Next.js (TypeScript, Tailwind) frontend on Vercel, Dockerized FastAPI backend, PostgreSQL for durable records, Redis for runtime cache and worker coordination
- Workflow execution/orchestration tools and per-provider cost tracking
- Monorepo layout: `apps/web`, `apps/api`, `packages/shared`, `docs` (details below)

## What I measured

- Live beta reachable at ayah-assistant.vercel.app (verified Dec 31, 2026).
- Routing is policy-driven and multi-provider, with status panels surfacing provider health, latency, and usage — the transparency surface is the product feature, not a dashboard afterthought.
- 565 test files in the repo tree; main is branch-protected behind 8 required status checks (merge-gates, policy, lint, contract, test-backend, test-frontend, api-cycles-gate, build).
- No public usage, latency, or cost figures are published yet; beta numbers stay unpublished until they're measured well enough to stand behind.

## Limits

- Beta, solo-operated: sized for current traffic, not yet for 10× (the case study lists the concrete scaling changes).
- The 429-triggered provider failover branch is design behavior; the committed code implements the scoring and provider-selection mechanics.
- Some surfaces still carry pre-rename "Goblin" naming internally while the Ayah rename finishes.
- Guest/demo access is intentionally limited; full capability sits behind authenticated use.


## Workspace Layout

- `apps/web`: Next.js App Router frontend (`apps/web/app/` plus shared UI/state in `apps/web/src/`)
- `apps/web/app/api`: thin same-origin proxy routes for browser-safe calls
- `apps/api`: FastAPI backend (packaged Python `src/` layout)
- `packages/shared`: shared types/contracts for cross-app use
- `docs`: project documentation and runbooks

## Canonical Entrypoints

- Web dev: `make web-dev` or `pnpm --filter @goblin/web dev`
- API dev: `make api-dev` or `cd apps/api && PYTHONPATH=src uvicorn api.main:app --reload --port 8001`
- Contract generation: `make sdk-generate` or `make generate-route-manifest`
- Contract checks: `make sdk-check` or `make contract-checks`
- Root orchestrator: `Makefile`
- Agent/developer task map: `AGENTS.md`

## Quick Start

```bash
# Use Node 20.x (CI baseline) or 22.x before installing dependencies.
# Example with nvm:
# nvm use 20

pnpm install
cd apps/api && python3.11 -m pip install -r requirements.txt -r requirements-vector.txt
```

Run services:

```bash
# terminal 1
make web-dev

# terminal 2
make api-dev
```

Smoke checks:

```bash
curl http://127.0.0.1:8001/health
curl http://127.0.0.1:3000/api/health
```

The frontend uses a hybrid request model:

- `apps/web/app/api/*` handles a few browser-safe proxy endpoints such as `/api/generate`, `/api/models`, `/api/auth/validate`, and `/api/health`
- most frontend data access calls the FastAPI backend directly under `/api/v1/...`
- the backend also keeps a small set of legacy aliases such as `/settings` for compatibility
- documentation and API lifecycle policy live in `docs/architecture/DOCUMENTATION_ARCHITECTURE_RFC.md`,
  `docs/architecture/API_COMPATIBILITY_LIFECYCLE.md`, and `docs/decisions/`

## Test Commands

```bash
make test-web
make test-api
make test-e2e
make test-integration
make test-contract
make test-performance
make sdk-generate
make contract-checks
```

For the canonical API contract snapshots and CI gates, see
[`docs/operations/API_CONTRACT_GATES.md`](docs/operations/API_CONTRACT_GATES.md).

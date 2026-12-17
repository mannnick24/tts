# cc-tts — Agent Instructions

Reference implementation of a self-hosted text-to-speech service, German first, built to production standards. Callers reach a TypeScript/Node API through an nginx load balancer (`api-lb`); the API puts requests on a shared NATS JetStream work queue; a scalable pool of Piper workers (Python) pulls them, synthesises, and POSTs the complete audio file straight back to the waiting API instance. The queue holds requests only, never audio. Docker Compose is used for development and single-host tests; Docker Swarm is the multi-host production deployment target.

**Source of truth:** [docs/SPEC.md](docs/SPEC.md) (behaviour) and [docs/openapi.yaml](docs/openapi.yaml) (HTTP contract). If code and spec disagree, the spec wins, or the spec is changed first through the `architect` agent.

**Delivery order:** [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).

## Agents

| Agent | Owns |
|-------|------|
| `architect` | `docs/` (spec, OpenAPI, ADRs, `docs/schemas/` message contract, diagrams) |
| `api-implementer` | `api/src/` and API build/lint config |
| `test-writer` | `api/test/` (incl. simulators and NATS definition tests), `worker/tests/`, `lb/test/`, `loadtest/` (Phase 6), test config |
| `infra` | `nats/`, `lb/` (except `test/`), `worker/` (except `tests/`), `voices/`, `monitoring/`, Dockerfiles, Compose/Swarm deployment files, CI config, `.env.example`, new image folders in `cc-container-builds` |
| `reviewer` | Read-only review of any change |

## Stack

- Load balancer: nginx (house image from `cc-container-builds/nginx`, ≥ 1.27.3) as `api-lb`, HTTPS only with a self-generated certificate in development; in production the same config is added to the product nginx with the production certificate. Per-request `least_conn` (SPEC §6.3).
- Images: house registry only; `nats` and `prometheus-nats-exporter` added to `cc-container-builds` (ADR-010). No `nats-box`.
- API: Node 24 LTS, TypeScript (`strict: true`), Fastify, `@fastify/type-provider-typebox`, pino + `@elastic/ecs-pino-format`, NATS client `@nats-io/*` v3 (transport-node, jetstream, kv).
- Queue: NATS server (latest stable 2.x) with JetStream: work-queue stream `TTS_JOBS`, pull consumer `tts-workers`, KV buckets for registries and rate limits. Production: 3 nodes, replicas = 3; development: 1 node (SPEC §6).
- Worker: Python 3.12, asyncio, `nats-py`, `httpx`, `piper-tts`, ffmpeg, `ecs-logging`, `prometheus_client`; ruff + mypy + pytest.
- Tests: Vitest (API, with a real `nats-server` container for contract and NATS definition tests), `nginx -t` + LB tests, pytest (worker), Docker Compose (integration), autocannon (perf), `loadtest/` (Phase 6).
- Logging: ECS JSON on stdout for API and worker; `event.dataset` = `cc-tts.app` or `cc-tts.audit` (SPEC §9).
- Metrics: Prometheus on internal ports — API `fastify-metrics` + `prom-client`, NATS via `prometheus-nats-exporter`, worker `prometheus_client` (catalogue in SPEC §9.2).
- Runtime: Docker Compose for development/single-host tests; Docker Swarm for multi-host production. Scale with `API_REPLICAS` and `PIPER_REPLICAS`; Swarm production uses overlay networking, node placement, persistent NATS volumes and Swarm secrets (SPEC §6.4).

## Layout

```
cc-tts/
  api/
    src/
      domain/          # pure: lang normalisation, voice resolution, format/encoding rules, token-bucket maths, domain errors
      application/     # use cases, PendingResults registry + ports (JobQueue, ApiRegistry, WorkerRegistry, RateLimiter, AuditLogger, Metrics, Clock, IdGenerator)
      resilience/      # CircuitBreaker, auth-failure throttle — pure, clock-injected
      infrastructure/  # config, NATS adapters (queue, KV registries, rate limiter), audit logger, manifest loader, logger
      http/            # Fastify public listener (routes, auth + rate-limit hooks, error mapper) and internal listener (callbacks, /metrics)
      app.ts           # buildApp(deps) — no listen(), used by tests
      server.ts        # composition root: the only place real adapters are created
    test/{unit,api,contract,integration,perf}/
    test/helpers/      # simulators: InMemoryJobQueue, SimulatedWorker, FakeClock
  nats/                # nats-server.conf, definitions/*.json (stream, consumer, KV) — applied by api/src/tools/natsInit.ts
  lb/                  # conf.d/cc-tts.conf (includable in product nginx), nginx.conf (standalone), scripts/gen-cert.sh, certs/ (git-ignored), test/
  worker/              # Python: consumer, TtsEngine (Piper), Encoder (ffmpeg), ResultSender (callbacks), download_voices.py, tests/
  voices/voices.json
  monitoring/          # optional Prometheus profile (exporters, scrape config)
  loadtest/            # load test harness for a running deployment (Phase 6)
  docker-compose.yml   # dev topology (1 NATS node)
  docker-compose.prod.yml  # single-host reference override (3 NATS nodes)
  docker-stack.yml    # planned multi-host Swarm production topology
  .env.example
  docs/                # SPEC, openapi.yaml, schemas/ (message contract), diagrams/, plan
```

## Commands

- `api/`: `npm run build` · `npm run lint` · `npm test` (unit + api) · `npm run test:contract` · `npm run test:integration` · `npm run test:perf`
- `worker/`: `ruff check . && mypy --strict . && pytest`
- `api/`: also `npm run test:nats` (NATS definitions and permissions against a throwaway server)
- `lb/`: `scripts/gen-cert.sh` (development certificate) · `test/run.sh` (`nginx -t` and LB behaviour against stub upstreams)
- Root: `API_REPLICAS=2 PIPER_REPLICAS=3 docker compose up --build` (dev) · `docker compose -f docker-compose.yml -f docker-compose.prod.yml up` (single-host reference topology) · `docker stack deploy --with-registry-auth -c docker-stack.yml cc-tts` (multi-host Swarm, after images, node labels, secrets and storage are provisioned)

## Rules

- `buildApp()` takes all ports by injection so unit/API tests never need NATS, workers or real time.
- Every endpoint or behaviour change ships with tests and an updated `openapi.yaml`.
- Data crossing process boundaries (job messages, registrations, heartbeats, callback bodies) is validated against `docs/schemas/` on both sides; a change there goes through `architect` first.
- Never log API keys or synthesis text (log text length only). Security-relevant actions emit an audit event (SPEC §9.1).
- Validate all input with schemas; enforce size limits before publishing.
- Spawn ffmpeg/piper with argument arrays, never through a shell.
- Only the edge nginx is externally exposed. If product nginx is outside the Swarm overlay, the API public port may be published through Swarm ingress and restricted by host firewall to that nginx; the API callback port, NATS and worker metrics are never published. Swarm API callbacks use each task's overlay IP, not the API service VIP. Never commit keys or certificates.
- 503 means "not queued, safe to retry"; 504 means "queued but timed out". Keep that distinction (`api-lb` retries only 503).
- Every new metric is added to the SPEC §9.2 catalogue and its contract test in the same change; labels stay bounded.
- Lang/gender values stay compatible with `@telsis/cc-web-common` `tts` (`Lang`: `en_gb=1, de_de=2, es_es=3`; `Gender`: `male=1, female=2`; `V2Voice {code, voice, gender}`).

## Engineering standards

These apply to all code (TypeScript, Python, shell/config). `api-implementer` and `infra` follow them; `test-writer` verifies them; `reviewer` enforces them.

### Architecture (deterministic, modular)

- Dependency rule: `http → application → domain`. `application` depends on ports only; `infrastructure` implements them. `domain` and `resilience` never import Fastify, NATS clients, `fs`, `net` or `process.env`.
- Separate concerns: transport (`http`), orchestration (use cases), queueing/state (NATS behind `JobQueue` and the registry/rate-limit ports), execution (worker `TtsEngine` + `Encoder`), configuration (`infrastructure/config`).
- Deterministic behaviour: time, ids and randomness come from injected `Clock` / `IdGenerator`. No `Date.now()`, `Math.random()` or timers in `domain`/`resilience`. Output is stably ordered (e.g. voices sorted by id).
- Typed boundaries, validated before use: every external input (HTTP, env, manifest, NATS messages and KV values, callback bodies) is parsed by a schema into a typed value. Invalid input never reaches the queue or a worker.
- Simulator and evaluation: `InMemoryJobQueue` + `SimulatedWorker` (calls the internal callback endpoint) + `FakeClock` run the whole API deterministically without Docker. Port contract tests keep the simulator faithful to NATS. `test/perf` measures the latency budgets in SPEC §2.5.

### SOLID

- **S** — one reason to change per module: e.g. the breaker tracks health, a use case orchestrates, a route maps HTTP to a use case, the encoder only builds ffmpeg arguments.
- **O** — new engines or encodings are added as new `TtsEngine`/`Encoder` implementations or table entries, not as `if` chains spread through the code.
- **L** — simulators and real adapters honour the same port contract (errors, timeouts, cancellation); shared contract tests run against both.
- **I** — small ports (`JobQueue`, `WorkerRegistry`, `RateLimiter`) rather than one wide service interface.
- **D** — high-level code receives dependencies through constructor/factory parameters; only `server.ts` (API) and `main.py` (worker) create concrete adapters.

### Clean code

- Intention-revealing names; functions do one thing and stay short (aim ≤ 30 lines, ≤ 3 parameters, otherwise an options object).
- No magic numbers: limits come from config or named constants.
- Prefer pure functions and immutable data (`readonly`, `as const`, frozen dataclasses); no shared mutable module state.
- Errors: typed domain errors mapped to HTTP in exactly one place. Never swallow errors; never throw strings.
- No dead code, commented-out code or speculative abstractions. Comments explain *why*, not *what*.
- TypeScript: `strict`, no `any`, no unguarded `!`, exhaustive `switch` with `never`. Python: type hints, `mypy --strict` clean. Shell: `set -euo pipefail`, `shellcheck` clean.

### Security (OWASP Top 10 2021)

| Risk | Required control |
|------|------------------|
| A01 Broken access control | Default-deny auth on `/v1/*`; health routes allow-listed; `api-lb` proxies only public routes; internal callbacks need `INTERNAL_TOKEN` and only exist on the unpublished internal port; unknown job ids → 410 without side effects; least-privilege NATS users per role, no anonymous access. |
| A02 Cryptographic failures | Keys and `INTERNAL_TOKEN` compared in constant time (keys as SHA-256 digests); keys, token and NATS passwords only from env/secrets, never logged or echoed; TLS 1.2+ at the load balancer (self-generated certificate in development, production certificate on the product nginx); NATS TLS available for production. |
| A03 Injection | Schema validation with `additionalProperties: false`; voice ids only from the manifest; ffmpeg/piper via argument arrays; NATS subjects and KV keys built only from validated ids and hashes. |
| A04 Insecure design | Global queue and in-flight limits, per-instance pending cap, per-key rate limits, circuit breakers, size limits before any work, at-least-once processing with bounded deliveries (SPEC §2). |
| A05 Security misconfiguration | Fail-fast config validation; no stack traces or internal details in responses; hardening headers; only `api-lb` published; nginx access log without credentials; non-root, read-only containers. |
| A06 Vulnerable components | Lockfiles, pinned image digests, `npm audit --omit=dev`, `pip-audit` and image scan in CI. |
| A07 Identification & auth failures | Minimum key length; per-IP auth-failure throttling using the real client IP (`TRUST_PROXY`); generic 401 message. |
| A08 Software & data integrity | `npm ci` / hashed pip requirements; voice models verified against SHA-256 checksums in the manifest by `voices-init`. |
| A09 Logging & monitoring failures | ECS JSON logs with `requestId`, `jobId`, key fingerprint and outcome; separate audit stream (`cc-tts.audit`) for auth failures, throttling, rate limiting, internal auth failures and every job outcome, independent of `LOG_LEVEL`; Prometheus metrics. |
| A10 SSRF | No user-supplied URLs or hosts anywhere. Workers send callbacks only to addresses from the `tts_apis` KV bucket, which only the `tts_api` NATS user can write. |

### Performance

- Meet the latency budget structure in SPEC §2.5; log every hop (`apiMs`, `enqueueMs`, `queueWaitMs`, `synthMs`, `encodeMs`, `callbackMs`, `respondMs`) and record it in the matching Prometheus histogram (SPEC §9.2). Absolute targets are calibrated on the target hardware.
- Fail fast and cheaply: reject (pending cap, auth, rate limit, size, schema, queue full) before allocating buffers or publishing.
- No blocking work on the Node event loop or the worker's asyncio loop: no sync fs/crypto on request paths (except constant-size key hashing); Piper runs in the worker's thread pool.
- Audio moves as one complete binary `Buffer`/bytes value (buffered, not streamed — ADR-009); never base64 or string concatenation.
- One NATS connection per process; no per-request connections. Worker liveness and voices come from a KV watch kept in memory, not a lookup per request.
- Waiting requests live in API memory (`PendingResults`), bounded by `MAX_PENDING_PER_INSTANCE`.
- Cache immutable data at startup (manifest, voice lookup maps); O(1) lookups on the hot path.
- Back-pressure over buffering: every limit is bounded, every wait has a timeout, and client disconnects cancel work.
- Prove changes with `test/perf` numbers rather than assumptions.

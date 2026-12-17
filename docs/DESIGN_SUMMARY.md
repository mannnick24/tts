# cc-tts — Design and Implementation Plan Summary

| | |
|---|---|
| **Status** | Draft for review |
| **Spec version** | 0.10 |
| **Repository** | `contactcentre/cc-tts` |
| **Detailed documents** | `docs/SPEC.md` (full specification), `docs/openapi.yaml` (public API contract), `docs/IMPLEMENTATION_PLAN.md` (task-level plan), `docs/WSP_INTEGRATION.md` (Contact Centre integration), `AGENTS.md` (engineering standards) |

> **Diagrams:** attach `docs/diagrams/architecture.svg`, `request-flow.svg` and `request-lifecycle.svg` to the Confluence page (or upload them where the images are referenced below). The sources are the `.mmd` files next to them; re-render with `docs/diagrams/render.sh` after a change. Each diagram also has a text version for readers without the images.

## 1. Summary

cc-tts is a **reference implementation** of a self-hosted text-to-speech service, German first. Its main job is to produce WAV files for queue announcements played on G.711 and G.722 telephony legs. It may become the production service, so it is built to production standards. Its got rather complicated, what with the async posback to the original api handler

- An **nginx load balancer** (`api-lb`) is the single entry point and spreads requests evenly over the API instances.
- A **TypeScript/Node API** (Fastify) authenticates callers with API keys and offers two operations: list voices for a language, and synthesise text (the caller waits for the audio in the same request).
- **Piper** (neural TTS, good German voices, runs on CPU) does the synthesis in **scalable Python worker containers**.
- A **NATS JetStream work queue** sits between them. It holds only the request (text and settings) until it has been processed, enforces global limits, and redelivers a request to another worker if a worker crashes. **Audio never goes through the queue**: the worker sends the finished file straight back to the API instance that is waiting.
- **Docker Compose** is used for development and single-host testing; production can use **Docker Swarm** to place Piper workers on separate hosts. Production NATS uses 3 nodes with replicated, quorum-acknowledged storage; development uses 1 node.

Vosk was considered first but is mainly a speech-to-text toolkit and has no good German text-to-speech voices, so Piper was chosen. Tarantool was used for the queue in earlier drafts and replaced by NATS JetStream (ADR-004).

## 2. Scope

**In scope (v1)**
- `GET /v1/voices?lang=de_de` — voices for a language, compatible with `@telsis/cc-web-common` `tts.V2Voice`.
- `POST /v1/synthesize` — text in, complete audio file out, in one request.
- Output: WAV 16-bit PCM (8 kHz for G.711 legs, 16 kHz for G.722 legs, or the voice's native rate), WAV μ-law and A-law (8 kHz), Ogg/Opus.
- API key authentication, rate limiting, global back-pressure, load balancing, audit logging, Prometheus metrics.

**Out of scope (v1)**
- Asynchronous/batch jobs (would need separate result storage, e.g. `cc-s3-service`).
- Streaming audio to the caller (files are small; see ADR-009).
- G.722-encoded output (deferred until the media server's G.722-in-WAV support is confirmed; 16 kHz PCM is used on G.722 legs).
- SSML, caching, quotas, other TTS engines, durable audit storage.

## 3. Architecture

![Architecture](diagrams/architecture.svg)

```text
 Clients (WSP, upstream proxy)
              |
              v
        +-----------+      least connections, per request
        |  api-lb   |---------------------------+
        |  (nginx)  |                           |
        +-----------+                           |
           |                                    v
       +--------+          ...             +--------+   public: /v1/*   internal: callbacks, /metrics
       | api #1 |                          | api #N |
       +--------+                          +--------+
         |   ^                                |   ^
 publish/|   | POST audio          publish/   |   | POST audio
 cancel/ |   |                     cancel/KV  |   |
 KV      v   |                                v   |
   +--------------------------------------------------+
   | NATS JetStream: TTS_JOBS stream, tts-workers      |   prod: nats-1..3, replicas = 3
   | consumer, KV (api/worker registries, rate limits) |   dev:  nats-1
   +--------------------------------------------------+
         ^                                ^
   fetch/ack/heartbeat              fetch/ack/heartbeat
   +----------+          ...        +----------+
   | piper #1 |                     | piper #N |<---- voice models volume <---- voices-init
   +----------+                     +----------+
```

| Component | Role |
|-----------|------|
| **api-lb** (nginx) | Only published port, HTTPS only. Spreads requests per request by least connections, finds API replicas automatically, and retries a request on another instance only if it was rejected before being queued. Standalone container with a self-generated certificate in development; in production the same config is added to the existing product nginx, which has the production certificate. |
| **api** (TypeScript, Fastify) | Auth, rate limiting, validation, voice selection, synthesise. Internal port (not published): receives audio from workers, serves metrics. Registers itself in NATS so workers can reach it. Scaled with `API_REPLICAS`. |
| **NATS JetStream** | Work queue of pending requests, worker and API registries, rate-limit counters. Limits, redelivery, attempt counting and replication are built in. |
| **piper** (Python workers) | Pull requests, synthesise with Piper, encode with ffmpeg, POST the audio to the waiting API instance, then acknowledge. Scaled with `PIPER_REPLICAS`. |
| **voices-init** | One-off container that downloads the voice models and checks their SHA-256 checksums. Points at an internal mirror in data centres without internet access. |

### Multi-host deployment (Docker Swarm)

Production Swarm services share an overlay network. API and Piper tasks use per-task addresses for callbacks; the API registers its own overlay IP, never the load-balanced API service VIP. NATS nodes are separate one-replica services pinned to distinct nodes with persistent per-node storage. Piper placement is spread across worker-labelled nodes, and every eligible node must have the checksum-verified voice models (or use shared storage). Store credentials and tokens as Swarm secrets. See `docs/SPEC.md` §6.4 for the network, placement, storage, secrets and firewall requirements; Docker Compose remains the development topology.

### Request flow

![Request flow](diagrams/request-flow.svg)

```text
1. Client  -> api-lb    POST /v1/synthesize
2. api-lb  -> api-1     least connections
3. api-1   -> NATS      publish (text, settings, which api is waiting)
4. piper   -> NATS      fetch request; look up api address
5. piper                synthesise + encode
6. piper   -> api-1     POST complete audio (internal port, shared token)
7. api-1   -> Client    200 audio/wav (via api-lb)
8. piper   -> NATS      ack (request removed)
```

### Request lifecycle

![Request lifecycle](diagrams/request-lifecycle.svg)

```text
publish --> queued --fetch--> processing --delivered, ack--> (removed)
              |                 |  |
              |                 |  +--retryable failure or worker died, deliveries left--> queued
              |                 +-----failed / cancelled (api answers 410) -------------> (removed)
              +--cancelled (timeout / client disconnect: message deleted)--------------> (removed)
```

**Failure handling**
- **Worker crashes mid-request:** after the acknowledgement timeout, JetStream redelivers the request to another worker (up to `MAX_ATTEMPTS`). Workers send progress signals while busy, so slow syntheses are not redelivered by mistake. The caller just sees extra latency.
- **Synthesis fails permanently:** the worker sends a failure to the API and the caller gets 502 at once.
- **Caller times out or disconnects:** the API deletes the request from the queue; the caller gets 504 on timeout; a late result gets "gone" (410) and is dropped.
- **API instance busy or down:** a saturated instance answers 503 before queuing and the load balancer tries another one; a dead instance is skipped by the load balancer, and workers drop its requests.
- **NATS node lost (production):** the remaining two nodes elect a new leader automatically and clients reconnect on their own. Writes are acknowledged only once two of three nodes have them, so no accepted request is lost.

## 4. Key design decisions

| # | Decision | Why |
|---|----------|-----|
| ADR-001 | Shared work queue for requests; workers pull | Global limits across all API instances; retry on another worker if one crashes; no worker discovery or routing in the API. |
| ADR-002 | PCM WAV at 8/16 kHz plus μ-law/A-law; G.722 encoding deferred | Covers G.711 and G.722 legs today; G.722 can be added later without breaking callers. |
| ADR-003 | Concurrency and latency targets are calibrated on the target hardware | The reference environment is not representative of the data centre. |
| ADR-004 | NATS JetStream as the queue (replaces Tarantool); 3 nodes in production, 1 in development | Limits, redelivery, attempt counting, key-value registries, replication and client failover are built in, so far less custom code than with Tarantool. A new component for operations. |
| ADR-005 | Audit log as JSON on stdout only | Works with ELK where it exists (Elastic Common Schema field names); German sites without ELK read Docker logs. No S3 audit storage. |
| ADR-006 | Quorum-acknowledged queue in production | No accepted request is lost when a node fails; cheap because messages are small. |
| ADR-007 | Audio sent by worker callback; never stored in the queue; no async API in v1 | Keeps the queue small and fast. |
| ADR-008 | nginx load balancer in front of the API, per-instance cap, 503 = safe to retry, 504 = timed out | Stops one API instance taking all the work, even for a single long-lived client such as `cc-web-socket-proxy`. |
| ADR-009 | Audio is buffered and sent complete, not streamed | WAV headers need the total length; retries stay transparent; slow callers cannot hold workers; files are small (~1 MB). |
| ADR-010 | Images through `cc-container-builds`; HTTPS at the load balancer (self-generated certificate in development, product nginx with the production certificate in production); no `nats-box` | Only house-registry images; reuses the existing nginx image and product nginx; stream setup runs from the API image, so no extra admin image. |
| ADR-011 | Docker Compose for development; Docker Swarm overlay deployment for multi-host production workers | Swarm provides cross-host service networking and placement; API callbacks use task addresses, while NATS state and voice files require explicit storage/placement handling. |

## 5. Capacity and scaling

- **Scale out:** `PIPER_REPLICAS` (worker containers) × `WORKER_CONCURRENCY` (jobs per container) × `ONNX_THREADS` (CPU threads per synthesis); `API_REPLICAS` for the API.
- **Global caps (enforced by NATS):** `MAX_QUEUE` requests outstanding (429 with `Retry-After` when full); `MAX_IN_FLIGHT` requests being synthesised at once.
- **Per API instance:** `MAX_PENDING_PER_INSTANCE` waiting requests; above it the instance answers 503 and the load balancer tries another.
- **Per-caller limit:** token bucket per API key (`RATE_LIMIT_RPS`, `RATE_LIMIT_BURST`), shared across instances.
- **Wait limit:** `SYNC_WAIT_TIMEOUT_MS`; after that the caller gets 504 and the request is cancelled.
- Reference defaults are deliberately low. **Real values are set by load testing on the target hardware** (Phase 6), using the load test harness and the Prometheus histograms.

**Latency budget (P95, structure only):**

| Step | Target |
|------|--------|
| Load balancer | ≤ 2 ms |
| API work (parse, auth, validation) | ≤ 10 ms |
| Publish to NATS (quorum in production) | ≤ 5 ms |
| Queue wait at normal load | ≤ 50 ms |
| Piper synthesis and encoding | Measured on target hardware |
| Worker → API → client transfer | ≤ 40 ms |

## 6. Security

- API keys from the environment (≥ 16 chars), compared in constant time; generic 401; failed attempts throttled per client IP (real IP behind the proxies via `TRUST_PROXY`).
- `api-lb` is the only published HTTP port and forwards only the public routes; its access log contains no credentials.
- Internal callback port is never published or proxied and requires a shared `INTERNAL_TOKEN`; workers only call API addresses from the NATS registry, which only the API's NATS user can write (SSRF guard).
- Strict input validation and size limits before anything is queued.
- No shell commands; voice ids only from the curated manifest; no user-supplied URLs or paths.
- NATS: no anonymous access, separate least-privilege users for API, workers and setup, not exposed outside the internal network; TLS available for production.
- Load balancer: HTTPS only (TLS 1.2+); self-generated certificate in development, production certificate on the product nginx; keys and certificates never committed.
- Images: all pulled from the house registry, built through `cc-container-builds` (new `nats` and `prometheus-nats-exporter` folders, existing `nginx`). Licences: NATS and the exporter Apache-2.0, nginx BSD-2-Clause, Piper GPL-3.0.
- Text stays in the queue only until the request is processed; audio is never stored.
- Non-root, read-only containers; pinned images; dependency and image scanning in CI; voice downloads checked against SHA-256.
- Full OWASP Top 10 control mapping in `AGENTS.md`.

## 7. Observability

- **Logs:** API and worker write JSON on stdout with Elastic Common Schema fields, ready for Filebeat → ELK; nginx writes JSON access logs; NATS writes its standard text log. Everything is readable with `docker compose logs` where there is no ELK.
- **Audit log:** separate stream (`event.dataset: cc-tts.audit`). Records start/stop, failed and throttled logins, rate limiting, internal authentication failures, and every request outcome (submitted, delivered, failed, cancelled). It never contains keys, tokens or the text.
- **Metrics (Prometheus, internal ports):**
  - API: Fastify HTTP metrics plus `cc_tts_api_*` (wait time, step times, pending requests per instance, saturation, queue rejects, callbacks, auth failures, breaker state).
  - NATS: `prometheus-nats-exporter` (queue depth, in-flight, redeliveries, cluster state).
  - nginx (optional): connections and request rates.
  - Workers: **`cc_tts_piper_request_seconds` histogram** (labelled by voice, encoding, sample rate and outcome), plus synthesis, encode, callback and queue-wait timings and delivery outcomes.
- An optional `monitoring` Compose profile runs Prometheus; the README will include suggested alerts.

## 8. Quality approach

- **Engineering standards** (in `AGENTS.md`): layered architecture with injected dependencies, SOLID, clean-code limits enforced by lint, OWASP Top 10 controls, performance rules.
- **Implementation by agents:** five agent roles in `.github/agents` (architect, API implementer, test writer, infra, reviewer), each with clear file ownership and hand-offs.
- **Test-first for code:** unit, API and contract tests are written before the code in each phase. Integration, load and calibration testing follow implementation (Phases 5 and 6).
- **Test layers:**
  - Unit and API tests with a deterministic in-memory queue and simulated workers (no Docker, no real time).
  - Contract tests that run the same suite against the simulator and a real NATS server.
  - NATS definition and permission checks; nginx config and load-balancing tests; pytest for the worker.
  - Docker Compose integration tests: every output format, killed worker, killed API instance, spread over API instances, NATS node loss.
  - Metrics contract tests against the documented metric list.
  - A load test harness for the test server (configurable text lengths and invalid-request mix, sampled response checks, server metrics over time, pass/fail thresholds).
- **Quality gates per phase:** lint, type checks, tests and coverage (≥ 90 %, 100 % for core logic), architecture rules, security scans and no performance regression, all in CI.

## 9. Delivery plan

| Phase | Owner | Deliverables | Done when |
|-------|-------|--------------|-----------|
| **0 — Spec sign-off** | Architect, infra spike | Approved spec; shared JSON Schemas and NATS permissions; NATS client spike (Node and Python); ops approval for NATS; `nats` and `prometheus-nats-exporter` images added to `cc-container-builds`; voice list with checksums and licences; decisions on NATS TLS and the product nginx set-up | Schemas and spike accepted; review sign-off |
| **1 — Scaffolding** | Infra, API implementer | Project skeletons (Node 24, Python 3.12, NATS and nginx config), lint/test tooling, CI pipeline, voice manifest | All toolchains green in CI |
| **2 — API** | Test writer → API implementer | Config, validation, voice selection, auth, rate limiting, per-instance cap, publish/wait/respond, internal callbacks, audit, metrics, simulator and contract tests, perf baseline | Quality gates pass; API overhead ≤ 20 ms P95 against the simulator |
| **3 — Queue and load balancer** | Infra (tests by test writer) | NATS server config, users and permissions, stream/consumer/KV definitions and setup job, nginx `api-lb` config, exporters | Definition, permission and load balancer tests pass |
| **4 — Worker** | Infra (tests by test writer) | Piper engine, ffmpeg encoders, callbacks, ack/redelivery handling, heartbeats, metrics including `cc_tts_piper_request_seconds`, voice download | pytest/mypy/ruff green; metrics contract passes |
| **5 — Compose and integration** | Infra, then test writer | Dockerfiles, dev and prod Compose files, optional Prometheus profile; integration suite once the stack runs | Integration suite green in both topologies |
| **6 — Hardening and calibration** | Reviewer, architect (load test harness by test writer) | Load test harness for a running deployment (configurable text lengths, valid/empty/too-long/invalid mix, sampled response validation, Prometheus metrics over time, pass/fail thresholds); security review and scans; load tests on target hardware to set limits and fill in the latency budget; README with operations, sizing, ELK and alerting guidance | Sign-off for production use |

Phases 2, 3 and 4 run in parallel after Phase 1, joined by the shared schemas from Phase 0.

**Follow-up (separate ticket):** Contact Centre integration: a generic HTTP TTS client (`GenericHttpTtsService`, `TTS_SYSTEM=generic_http`) in `cc-web-socket-proxy` alongside `AwsPollyTtsService`, calling `api-lb` on the internal network, plus small `cc-web-common` and `cc-web` changes. Specified in `docs/WSP_INTEGRATION.md`.

**Future alternative to evaluate (not v1):** for a single-host deployment with one Piper worker, replace NATS and the callback flow with a direct synchronous API-to-worker call and bounded local queue/semaphore. This would simplify operations but give up shared global queue limits, worker-crash redelivery and independent multi-host worker scaling. The current NATS design remains the production multi-host path pending load and failure testing.

## 10. Main risks

| Risk | Mitigation |
|------|-----------|
| Piper CPU cost on the target hardware is unknown | Load testing in Phase 6; `MAX_IN_FLIGHT` caps load regardless of replica count |
| NATS is new to operations | Phase 0 approval; runbook in the README; exporter metrics and alerts |
| Workers cannot reach the waiting API instance | Address checked at startup; readiness requires registration; callback error metric and alert; integration test with two API instances |
| `api-lb` is a single point of failure | Only in development and standalone installs; production uses the existing product nginx and its redundancy |
| Callers time out while synthesis still runs | Timeout set above P99 synthesis time from calibration; late results dropped cheaply |
| Data centre has no internet access for voice downloads | Internal mirror via `VOICES_BASE_URL`; checksums in the manifest |
| GPL (Piper) and voice licences | Operator's responsibility for this reference implementation; licences recorded with the voice list |

## 11. Open questions for review

1. **Deferred:** does the media server accept G.722 inside a WAV file, or does it need raw `.g722`? Until then, G.722 legs use 16 kHz PCM.
2. Operations approval for NATS as a new component (Apache-2.0 licence).
3. NATS TLS in production: is an internal CA available, or is the internal network enough?
4. Product nginx: is it ≥ 1.27.3 and can it reach the cc-tts API instances directly? If not, the upstream lists the instances explicitly.

# cc-tts — Implementation Plan

Status: **For review**. Each phase ends with a `reviewer` pass. After Phase 1, phases 2 (API), 3 (queue and load balancer) and 4 (worker) can run in parallel because they meet only at the contract in SPEC §6/§6.2 plus the JSON Schemas in `docs/schemas/` fixed in Phase 0. One dependency crosses phases: the NATS half of the API port contract tests (Phase 2 step 7) needs the NATS definitions from Phase 3; until then it runs against a plain `nats-server` container with a test copy of the definitions.

Implementation is done by the agents in `.github/agents`. Unit, API and contract tests are written test-first within each phase; integration, load and calibration testing come after implementation (Phases 5 and 6).

## Quality gates (every phase)

A phase is done only when all of these pass. They come from [AGENTS.md — Engineering standards](../AGENTS.md#engineering-standards).

- **Build/lint/test:** `npm run lint && npm run build && npm test` (API), `ruff` + `mypy --strict` + `pytest` (worker), `nginx -t` and the NATS definition checks (queue/LB) all pass in CI; coverage targets from SPEC §10.
- **Architecture:** the dependency rule holds (`domain`/`resilience` import no I/O modules), enforced by ESLint `no-restricted-imports` per layer.
- **SOLID / clean code:** the reviewer finds no blocking SRP/DIP violations; ESLint complexity limits pass (`complexity ≤ 10`, `max-lines-per-function ≤ 40`, `max-params ≤ 3`).
- **Security:** the OWASP items touched by the phase are verified; `npm audit --omit=dev` / `pip-audit` report no high or critical findings.
- **Performance:** no regression in `test/perf` against the previous phase (from Phase 2 step 11 onwards).
- **Determinism:** unit/API tests pass 3 runs in a row with `--sequence.shuffle`.

## Phase 0 — Spec sign-off (`architect`, spike by `infra`)
- [ ] Operations approval for NATS as a new component (SPEC §13 q2; Apache-2.0 licence). G.722-in-WAV (q1) is deferred.
- [ ] **Images (`infra`, in `cc-container-builds`):** add `nats/` and `prometheus-nats-exporter/` folders following the existing `nginx/` pattern (placeholder `Dockerfile` with a pinned upstream tag, `gen_version`), build and push with `build.sh`; confirm the existing `nginx` image is ≥ 1.27.3 (needed for `resolve`).
- [ ] **Contract:** write `docs/schemas/` JSON Schemas for the job message, API registration, worker heartbeat and callback bodies/headers, and fix the exact NATS subject permissions per user (SPEC §6). These are the shared contract for Phases 2–4.
- [ ] **Spike (time-boxed):** confirm the Node (`@nats-io/*` v3) and Python (`nats-py`) clients against the chosen NATS version: publish with dedup and `discard new` error, delete by sequence, pull fetch with `working()`/`nak`/`term`, KV watch and compare-and-set, reconnect across a 3-node cluster.
- [ ] `npx @redocly/cli lint docs/openapi.yaml` passes.
- [ ] Confirm Piper voice ids, SHA-256 checksums and licences for the manifest, and the internal mirror location for `VOICES_BASE_URL`.
- [ ] Decide NATS TLS in production (q3); confirm the product nginx version and whether it can reach the API instances directly (q4).

## Phase 1 — Scaffolding (`infra` + `api-implementer`)
- [ ] `api/`: `package.json` (Node 24 LTS), `tsconfig.json` (strict, NodeNext), ESLint/Prettier with layer import rules and complexity limits, Vitest projects (unit/api vs contract/integration/perf), lockfile.
- [ ] API layer folders and ports: `JobQueue`, `ApiRegistry`, `WorkerRegistry`, `RateLimiter`, `AuditLogger`, `Metrics`, `Clock`, `IdGenerator`.
- [ ] `nats/`, `lb/` and `worker/` (Python 3.12) skeletons with lint/test tooling.
- [ ] CI job (house CI) running every quality gate, `npm audit`, `pip-audit` and an image scan on each push.
- [ ] `voices/voices.json` per SPEC §5; `.env.example`, `.gitignore`, `.dockerignore`.
- **Exit:** every toolchain runs green on an empty test suite in CI.

## Phase 2 — API, test-first (`test-writer` → `api-implementer`)
Each step: tests first, then implementation.
1. [ ] `test/helpers` simulators: `FakeClock`, `InMemoryJobQueue` (implements `JobQueue` with `MAX_QUEUE`/discard-new, dedup by job id, delivery counts, `max_deliver`, cancel by sequence, dead-API drop; payloads validated against `docs/schemas/`), `SimulatedWorker` (fetches from the in-memory queue and calls the app's internal callback endpoints with scripted latency, failures, duplicates and late results).
2. [ ] `infrastructure/config` — env parsing/validation (TypeBox), redacted errors, fail fast.
3. [ ] `domain/` — manifest validation, lang normalisation, voice resolution, format/encoding/sampleRate rules (SPEC §4.4.1), token-bucket maths, typed domain errors.
4. [ ] `resilience/` — `CircuitBreaker` (SPEC §2.4), in-memory auth-failure throttle.
5. [ ] `application/` — `PendingResults` registry (deliver, timeout, cancel, duplicate → gone, `MAX_PENDING_PER_INSTANCE`), use cases `ListVoices`, `Synthesize` (cap check → publish → wait → respond, or cancel), `DeliverResult`, `DeliverFailure`; per-hop timings; audit events through the `AuditLogger` port (ECS stdout adapter in `infrastructure/audit`).
6. [ ] `infrastructure/` — API self-registration and heartbeat in `tts_apis` (`API_ADVERTISE_ADDRESS`).
7. [ ] `infrastructure/nats` — `NatsJobQueue` (publish with `Nats-Msg-Id`, discard-new → `queue_full`, delete-to-cancel), `NatsWorkerRegistry` (KV watch), `NatsApiRegistry`, `NatsRateLimiter` (KV compare-and-set), wrapped in the breaker; **port contract tests** against the simulator and a real `nats-server` container.
7a. [ ] `tools/natsInit.ts` — the `nats-init` tool (SPEC §6): reads `nats/definitions/*.json`, applies env limits, creates or updates idempotently, exits non-zero on drift it cannot apply; built into the API image.
8. [ ] `http/` — public listener (`TRUST_PROXY`, auth hook, rate-limit hook, routes, schemas, one error mapper with 503 vs 504 per SPEC §4.5, hardening headers, `X-Request-Id`, 404/405, disconnect → cancel) and internal listener (`INTERNAL_TOKEN`, callback routes with size limit, `/metrics`); ECS operational logging.
9. [ ] Metrics (SPEC §9.2) — `fastify-metrics` with route templates, `prom-client` defaults, the `cc_tts_api_*` metrics behind the `Metrics` port; metrics contract test.
10. [ ] Contract tests: every public API test response validated against `docs/openapi.yaml`.
11. [ ] `test/perf` baseline: API overhead ≤ 20 ms P95 against the simulator (SPEC §2.5), read from `cc_tts_api_stage_seconds`.
- **Exit:** quality gates pass; no real network or time in unit/API tests.

## Phase 3 — Queue (NATS) and load balancer (`infra`, tests by `test-writer`)
- [ ] `nats/nats-server.conf` — JetStream with file storage, monitoring port, users `tts_api`/`tts_worker`/`tts_admin` with the Phase 0 subject permissions, no anonymous access, passwords from env; cluster block for the prod override.
- [ ] `nats/definitions/` — stream `TTS_JOBS`, consumer `tts-workers`, KV buckets `tts_apis`, `tts_workers`, `tts_ratelimit` per SPEC §6 as JSON, with limits taken from env (`MAX_QUEUE`, `MAX_IN_FLIGHT`, `MAX_ATTEMPTS`, `ACK_WAIT_MS`, TTLs, `NATS_REPLICAS`). Applied by the API-image `nats-init` tool (Phase 2 step 7a); no `nats-box`.
- [ ] `lb/conf.d/cc-tts.conf` (upstream + locations, includable in the product nginx) and `lb/nginx.conf` (standalone wrapper) per SPEC §6.3: `least_conn`, `resolve` with Docker DNS (explicit server list as the documented fallback), upstream keep-alive, passive checks, `proxy_next_upstream error http_503 non_idempotent` with 2 tries, HTTPS only with TLS 1.2/1.3, timeouts and body size from env (templated), public routes only, JSON access log without credentials.
- [ ] `lb/scripts/gen-cert.sh` — self-generated CA and server certificate (SANs for the `api-lb` service name, `localhost` and extra names), output to git-ignored `lb/certs/`, key permissions 600; documented for development callers (e.g. `cc-web-socket-proxy` trusting the CA).
- [ ] Definition and permission tests (Vitest against a real `nats-server`): settings match SPEC §6; each user can do exactly what is allowed; `nats-init` re-run changes nothing; unapplyable drift fails.
- [ ] `nginx -t` in CI (standalone and with `cc-tts.conf` included in a minimal product-style server block) plus a small LB test (two stub upstreams): least-connection spread, 503 retried once, other statuses not retried, internal paths 404, no plain-HTTP listener.
- [ ] Metrics: `prometheus-nats-exporter` sidecar config (server, JetStream, routes). No nginx exporter (SPEC §9.2).

## Phase 4 — Worker (`infra`, tests by `test-writer`)
- [ ] `worker/`: config and manifest validation, voice preload, asyncio loop with one NATS connection and `WORKER_CONCURRENCY` consumer tasks, Piper in a thread pool (`ONNX_THREADS`), heartbeat task (KV `tts_workers`, touches `/tmp/healthy`), self-breaker, graceful SIGTERM, payload validation against `docs/schemas/`, ECS logging, audit `service.*` events.
- [ ] Message handling per SPEC §7: exhausted → failure callback + `term`; API gone → `term`; `working()` every `ACK_PROGRESS_MS`; retryable → `nak`; non-retryable → failure callback + `term`; success → callback → `ack`.
- [ ] `TtsEngine` interface + Piper implementation; `Encoder` table per encoding (`pcm16`, `pcm_mulaw`, `pcm_alaw`, `libopus`) — ffmpeg via argument arrays only, bitexact WAV header; `MAX_RESULT_BYTES` check → non-retryable `result_too_large`.
- [ ] `ResultSender`: callback POST with `INTERNAL_TOKEN`, timeout and retries; 204/410 → ack, errors → retry → ack and drop.
- [ ] `worker/download_voices.py` for `voices-init` (idempotent, `VOICES_BASE_URL`, SHA-256 verified against the manifest).
- [ ] Metrics (SPEC §9.2): `prometheus_client` on `METRICS_PORT`; **`cc_tts_piper_request_seconds` histogram** (labels `voice`, `encoding`, `sample_rate`, `outcome`; buckets from `PIPER_REQUEST_BUCKETS`), synthesis/encode/callback/queue-wait/audio/text histograms, delivery and drop counters, slot and breaker gauges.
- [ ] pytest (+ mypy, ruff) per SPEC §10, including the metrics contract.

## Phase 5 — Compose/Swarm and integration (`infra`, then `test-writer`)
- [ ] `api/Dockerfile` (multi-stage, non-root), `worker/Dockerfile` (non-root, read-only root filesystem).
- [ ] `docker-compose.yml` (development/single host), house-registry images only: `api-lb` (the only published port, HTTPS with the development certificate mounted read-only), `api`, `nats-1`, `nats-init`, `nats-exporter`, `piper`, `voices-init`, internal network and log rotation. Keep development secrets in the local env file, never committed.
- [ ] `docker-compose.prod.yml` (single-host reference override): adds `nats-2`, `nats-3` and cluster routes, `NATS_REPLICAS=3`, extends `NATS_URLS`, and drops `api-lb` where product nginx fronts the API. It does not provide multi-host failure isolation; use the Swarm stack for that.
- [ ] `docker-stack.yml` (multi-host production): prebuilt pinned house-registry images; overlay network for API, Piper and NATS; Swarm secrets; API/Piper replicas, resource reservations/limits and placement; three separately named NATS services pinned to distinct nodes with persistent volumes; publish API ingress only when external product nginx cannot join the overlay and firewall it to nginx source addresses; no published callback, NATS or worker-metrics ports. `API_ADVERTISE_ADDRESS` must resolve to each API task's routable overlay address, not the API VIP. Provision verified voice files on every eligible worker node or configure shared storage.
- [ ] Swarm prerequisites/runbook: label worker and NATS nodes, provision secrets and persistent storage, push images before `docker stack deploy --with-registry-auth`, allow required Swarm node-to-node ports, and document NATS node replacement. Add application secret-file configuration for Swarm-mounted secrets.
- [ ] Optional `monitoring` profile with Prometheus and `monitoring/prometheus.yml` (DNS service discovery for `api` and `piper` replicas; NATS exporter).
- [ ] After each topology runs: integration suite (`npm run test:integration`) per SPEC §10 — formats and headers, burst spread over workers and API instances, overload, killed worker, killed API instance, trusted-proxy client IP, LB behaviour, prod NATS node loss during in-flight requests, and (Swarm) API/worker on different nodes with callbacks reaching the correct API task; exporter metrics contract.
- **Exit:** Compose development stack passes integration; Swarm stack deploys across multiple nodes and passes cross-node callback, worker-rescheduling and NATS quorum checks.

## Phase 6 — Hardening, calibration and handover (`reviewer` + `architect`; harness by `test-writer`)
- [ ] **Load test harness** (`test-writer`, after Phase 5 is green): `loadtest/` per the [load test harness specification](#load-test-harness-specification) below. An early draft already exists in `loadtest/`; treat it as a reference only, and check it against the specification and the engineering standards before using it.
- [ ] Security: every row of the OWASP mapping in AGENTS.md checked; `npm audit`, `pip-audit` and an image scan (e.g. Trivy) clean of high/critical findings.
- [ ] Performance calibration **on the target hardware** using the load test harness: increase `PIPER_REPLICAS` × `WORKER_CONCURRENCY` × `ONNX_THREADS` and `API_REPLICAS`; use the Prometheus histograms; choose `MAX_IN_FLIGHT`, `MAX_QUEUE`, `MAX_PENDING_PER_INSTANCE`, `RATE_LIMIT_*`, `SYNC_WAIT_TIMEOUT_MS`, `ACK_WAIT_MS`, CPU limits and `PIPER_REQUEST_BUCKETS`; fill in the TBD budgets in SPEC §2.5; record the publish cost with replicas = 3 (ADR-006).
- [ ] README: Compose development and Swarm production deployment/scale/config; node labels, overlay networking, registry authentication, Swarm secrets and storage; generating the development certificate; adding `cc-tts.conf` to product nginx; NATS node replacement and stream/consumer inspection via `/jsz`; sizing guidance, ELK/stdout logs, metrics, scrape config and alerts.
- [ ] (Follow-up, separate ticket) Contact Centre integration per [WSP_INTEGRATION.md](WSP_INTEGRATION.md): `GenericHttpTtsService` in `cc-web-socket-proxy`, `tts.System.GENERIC_HTTP` in `cc-web-common`, voice/tempo handling in `cc-web`.

## Load test harness specification

Owner: `test-writer` (review by `reviewer`). Built after Phase 5, so it runs against a real deployment, not the simulator. It is an operator tool for the test server and the target hardware, separate from the CI perf tests in `api/test/perf`.

**Purpose:** drive `POST /v1/synthesize` through `api-lb` with a realistic, configurable mix of valid and invalid requests for a set period; check a sample of responses; scrape Prometheus metrics during the run; produce a report showing how response times and system metrics change over time.

**Location and stack:** `loadtest/` at the repo root. TypeScript on Node 24 with the built-in `fetch`; no runtime dependencies (the tool may run on locked-down test hosts). Vitest for its own unit tests. Run with `npm run loadtest -- --config <file>`.

**Configuration (JSON file, every value overridable by CLI flag; API key only from the `LOADTEST_API_KEY` env var):**

| Setting | Meaning |
|---------|---------|
| `baseUrl` | HTTPS URL of `api-lb` (or the product nginx) on the server under test; `caFile` optional, to trust the self-generated development certificate |
| `lang`, `voices` | Language to test; voice ids (empty = fetch from `GET /v1/voices` at start and pick randomly) |
| `textLength.min` / `.max` | Range for valid text length in characters; must be within 1..`maxTextLength` |
| `maxTextLength` | The server's `MAX_TEXT_LENGTH`, used to build too-long cases |
| `mix` | Weights for request kinds: `valid`, `empty`, `tooLong`, `invalid`, `edge` |
| `outputs` | Weighted list of `{format, encoding, sampleRate}` combinations (only valid ones per SPEC §4.4.1) |
| `speeds` | Speed values to pick from |
| `stages` | Load profile: list of `{durationSec, rps, rampToRps?}` (warm-up, steady, ramp, peak, cool-down) |
| `maxInFlight` | Cap on concurrent requests, so the tool cannot overload the machine running it |
| `timeoutMs` | Per-request client timeout (above `SYNC_WAIT_TIMEOUT_MS`) |
| `validateSampleRate` | Fraction of successful responses to validate in full (0..1) |
| `acceptBackpressure` | Whether 429/503 with `Retry-After` and 504 count as expected under load rather than failures |
| `seed` | Random seed, so a run can be repeated exactly |
| `metrics.targets` | Prometheus endpoints to scrape (each API and worker replica, NATS exporter, optional nginx exporter) and scrape interval |
| `reportIntervalSec` | How often to print a live summary line |
| `thresholds` | Pass/fail limits: max unexpected-failure rate, max P95 per stage |
| `outDir`, `saveSamples.max` | Where results go; how many sample audio files to keep |

**Request kinds and expected results:**

| Kind | Generated request | Expected response |
|------|-------------------|-------------------|
| `valid` | German text of random length within the range, built from a word list (sentences, punctuation, umlauts, ß, numbers); random voice, output, speed | 200 audio |
| `empty` | `text: ""` or whitespace only | 400 |
| `tooLong` | Text of `maxTextLength + 1` up to `maxTextLength + n` characters | 413 |
| `invalid` | Unknown voice, unsupported language, invalid format/encoding/sampleRate combination, unknown extra field, non-JSON body, missing API key | 422 / 422 / 400 / 400 / 415 / 401 |
| `edge` | Exactly `maxTextLength` characters; single character; text with only punctuation, digits or mixed scripts | 200 (or the documented status) |

Any 429/503 response must carry `Retry-After`; with `acceptBackpressure`, 429/503/504 count as back-pressure, not failure. Anything else outside the expected set counts as an unexpected failure.

**Response validation (sampled valid responses; all error responses):**
- `Content-Type` matches the requested format; `Content-Length` present; `X-TTS-Voice`, `X-TTS-Sample-Rate`, `X-TTS-Encoding`, `X-Request-Id` present and consistent with the request.
- WAV: canonical 44-byte header, format tag (1 PCM, 6 A-law, 7 μ-law), mono, bit depth, sample rate, data length consistent with the header, duration roughly in proportion to text length and speed (loose bounds, to catch empty or truncated audio).
- Ogg: `OggS` magic and Opus header.
- Errors: JSON body matches the `Error` schema with the expected `error` code; no stack traces or internal hostnames.
- A few validated samples per output type are saved to `outDir` to listen to.

**Metrics monitoring:**
- Scrape each target at the configured interval during the run; record selected series over time: `http_request_duration_seconds`, `cc_tts_api_sync_wait_seconds`, `cc_tts_api_pending_requests` (per API instance, to show the load balancer spread), `cc_tts_api_instance_saturated_total`, `cc_tts_api_queue_rejected_total`, JetStream consumer pending / ack-pending / redelivered, `cc_tts_piper_request_seconds`, `cc_tts_piper_busy_slots`, process CPU/memory.
- Scrape failures are reported but do not stop the run.

**Output:**
- Live line every `reportIntervalSec`: current rate, in-flight, P50/P95/P99, status counts, back-pressure and failure counts.
- At the end, in `outDir/<timestamp>/`: `summary.json` and a readable `summary.md` (per stage and per request kind: counts, latency percentiles, status breakdown, validation failures, threshold results); `timeseries.csv` (per interval: client-side latency and rates alongside the scraped server metrics, ready for a spreadsheet or Grafana import); saved audio samples.
- Exit code 0 when all thresholds pass, 1 otherwise, so it can be used in a scheduled job.

**Safety:** the API key is never written to logs or results; the tool refuses to start without a stage plan and `maxInFlight`; Ctrl-C stops new requests, waits for in-flight ones up to `timeoutMs`, and still writes the report.

**Tests for the harness itself (Vitest):** text generator (lengths stay in range, valid UTF-8, deterministic with a seed), request mix weighting, stage scheduler (rate and ramp maths with a fake clock), WAV/Ogg validators (good and corrupted samples), Prometheus text parser, percentile calculation, threshold evaluation.

**Exit:** a 10-minute run against the dev Compose stack produces a report with all request kinds and the server metrics over time; thresholds evaluated.

## Risks

| Risk | Mitigation |
|------|-----------|
| Piper CPU cost on the target hardware is unknown | Phase 6 calibration; `MAX_IN_FLIGHT` caps load regardless of replica count |
| NATS is new to operations | Phase 0 approval; README runbook (node replacement, `/jsz` inspection); exporter metrics and alerts |
| Worker cannot reach the waiting API instance (network, wrong advertised address) | `API_ADVERTISE_ADDRESS` validated at startup; `/readyz` requires registration; `cc_tts_piper_callback_seconds{outcome="error"}` alert; integration test with two API instances |
| One API instance takes most of the work | `api-lb` per-request `least_conn`; `MAX_PENDING_PER_INSTANCE` with 503 retry; integration test with one keep-alive client |
| `api-lb` is a single point of failure | Standalone/development only; production uses the existing product nginx and its redundancy |
| Product nginx too old for `resolve` or not on the Docker network | Documented fallback: explicit upstream server list; checked in Phase 0 (q4) |
| Development callers reject the self-generated certificate | `gen-cert.sh` produces a CA to trust (e.g. `GENERIC_TTS_CA_FILE` in `cc-web-socket-proxy`); never disable certificate checks |
| nginx retry queues a job twice after a mid-request connection error | Rare; the duplicate's API instance is gone, so the worker drops it; 503 is the only status retried |
| Caller times out while synthesis is still running (wasted work) | `SYNC_WAIT_TIMEOUT_MS` > P99 synthesis time from calibration; cancel deletes the message so late results are dropped cheaply |
| NATS node loss | Prod: 3 nodes, replicas = 3, quorum acks; clients reconnect automatically; breaker gives fast 503s for new requests during the election |
| NATS client libraries behave differently from expectations | Phase 0 spike before adapter code; port contract tests against a real server |
| Production data centre has no internet access for voice downloads | `VOICES_BASE_URL` internal mirror; checksums in the manifest |
| Client IPs hidden by the load balancer | `TRUST_PROXY`; integration test |
| Simulators or metrics drift from reality | Port contract tests against NATS; metrics contract tests |
| At-least-once processing runs a job twice | First callback wins, duplicates get 410; output is deterministic |
| G.722 output needed before the media server question is answered | 16 kHz PCM16 on G.722 legs; adding the encoding later is non-breaking |
| Audit volume on stdout at high load | Only security events and job outcomes; Docker log rotation |
| GPL / voice licences | Operator responsibility (SPEC §1); licences recorded in the manifest review |

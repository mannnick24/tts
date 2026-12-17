# cc-tts — Service Specification

Status: **Draft for review** · Version 0.10

## 1. Purpose

cc-tts is a **reference implementation** of a self-hosted text-to-speech service, German first. Its main use is to produce PCM/G.711 WAV files for queue announcements played on G.711 and G.722 telephony legs. Because it may become the production service, it is built to production standards: shared queueing, horizontal scaling, security and measurable performance.

The service:

- authenticates callers with static API keys from the environment;
- lists available voices for a language;
- synthesises text to audio **synchronously**: the caller sends text and waits for the audio in the same HTTP request (`POST /v1/synthesize`);
- puts every request on a shared **NATS JetStream** work queue, so any number of API instances and Piper worker replicas share one global queue and global limits, and a request is retried on another worker if a worker crashes;
- balances callers across API instances with an **nginx** load balancer;
- runs locally with Docker Compose and supports a multi-host Docker Swarm production deployment (§6.4).

The queue holds **only the request** (text and settings) and only until it has been processed. Audio never passes through the queue: the worker sends it straight back to the API instance that is waiting for it (§2.2), and that instance sends the complete file to the caller (§2.7).

The contract is compatible with `@telsis/cc-web-common` `tts` types so `cc-web-socket-proxy` can use it as a drop-in engine (see `WSP_INTEGRATION.md`).

**Licences:** Piper (`piper1-gpl`) is GPL-3.0 and individual voice models have their own licences; responsibility for licence compliance lies with the operator who deploys this reference implementation. NATS server and `prometheus-nats-exporter` are Apache-2.0; nginx is BSD-2-Clause.

### Non-goals (v1)

Asynchronous/batch jobs (needs result storage; ADR-007), streaming audio to the caller (ADR-009), SSML, result caching/deduplication, quotas, engines other than Piper (the worker's `TtsEngine` interface allows others later), multi-region queue replication, durable audit storage (audit goes to the console only, §9.1), G.722-encoded output (deferred, §13; 16 kHz PCM16 covers G.722 legs).

**Future alternative to evaluate, not selected for v1:** for a single-host deployment with one Piper worker, the API could call that worker directly through a bounded local queue/semaphore and return the result synchronously. That could remove NATS, API/worker registries, callbacks and queue redelivery. It would also remove shared global back-pressure and worker-crash redelivery, and would not support independent multi-host worker scaling. Revisit after deployment topology and load/failure requirements are known.

## 2. Architecture

```mermaid
flowchart LR
    C[Clients: WSP, other callers] -->|HTTPS| LB[api-lb nginx / product nginx]
    LB -->|least_conn per request| API1[api #1]
    LB --> API2[api #N]
    API1 & API2 -->|publish / cancel / KV| N1[(nats-1)]
    N1 <-->|Raft R3, prod only| N2[(nats-2)]
    N1 <-->|prod only| N3[(nats-3)]
    W1[piper #1] -->|fetch / ack / KV heartbeat| N1
    W2[piper #N] --> N1
    W1 -->|POST audio to the waiting api| API1
    W2 -->|POST audio| API2
    INIT[voices-init] -->|download + verify models| VOL[(voice models volume)]
    VOL --> W1 & W2
```

| Component | Description |
|-----------|-------------|
| `api-lb` | nginx. The only published entry point, HTTPS only. Per-request `least_conn` balancing over all `api` replicas, keep-alive to upstreams, retries a request on another instance only when it was rejected before being queued (§6.3). In development and standalone installs it is its own container with a self-generated certificate; in production the same configuration is added to the existing product nginx, which uses the production certificate (ADR-010). |
| `api` | Stateless TS/Node (Fastify). Public port (behind `api-lb`): auth, rate limiting, validation, voice resolution, `POST /v1/synthesize`. Internal port: result callbacks from workers and `/metrics`. Registers itself in a NATS key-value bucket so workers can reach it. Scaled with `API_REPLICAS`. |
| `nats-1..N` | NATS server with JetStream (ADR-004). Holds the `TTS_JOBS` work-queue stream, the `tts-workers` consumer and the key-value buckets for the API registry, worker registry and rate limits. 3 nodes with replicas = 3 in production; 1 node in development. |
| `nats-init` | One-shot container using the **API image** (`node dist/tools/natsInit.js`, `tts_admin` user) that creates or updates the stream, consumer and KV buckets from the versioned JSON definitions in `nats/definitions/` (idempotent). No `nats-box` image is needed. |
| `piper` | Python worker. Each replica runs `WORKER_CONCURRENCY` concurrent consumers that **pull** requests from the consumer, synthesise with Piper, encode with ffmpeg, POST the audio to the waiting API instance, then acknowledge. Sends heartbeats with its loaded voices. No inbound ports apart from internal metrics. Scaled with `PIPER_REPLICAS`; all replicas share one configuration and therefore load the same voices. |
| `voices-init` | One-shot container (same image as `piper`) that downloads and verifies every manifest voice from `VOICES_BASE_URL` into the voices volume. Production data centres point this at an internal mirror. |
| `nats-exporter` | `prometheus-nats-exporter` sidecar exposing NATS and JetStream metrics (§9.2). |
| `voices/voices.json` | Voice manifest — the single source of truth for exposed voices. |

Pull-based workers mean no worker discovery, no per-worker routing in the API, and automatic load balancing of synthesis: idle workers take the next request.

### 2.1 Request lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: publish (stream limits checked)
    queued --> processing: worker fetch
    processing --> [*]: delivered to api, ack (message removed)
    processing --> queued: nak (retryable) or ack wait expired (worker died), deliveries left
    processing --> [*]: failed (failure sent to api, term)
    queued --> [*]: cancelled (timeout / client disconnect: message deleted)
    processing --> [*]: cancelled (api answers 410, worker acks)
```

- Job ids are random UUIDv4 values created by the API, also used as the NATS `Nats-Msg-Id` so a retried publish is not queued twice. They are not exposed as a resource; `X-TTS-Job-Id` is returned only for log correlation.
- Each job records the **API instance id** that submitted it, so the result can be sent back to that instance.
- The text is in the stream only while the job is queued or processing. Ack, term or delete removes it (work-queue retention).
- A worker that dies mid-job does not lose it: after `ACK_WAIT_MS` without an ack or progress signal, JetStream redelivers it to another worker. Workers send a progress signal every `ACK_PROGRESS_MS` while working, so long syntheses are not redelivered by mistake.
- The consumer allows `MAX_ATTEMPTS + 1` deliveries. A worker that receives a job whose delivery count is above `MAX_ATTEMPTS` does not synthesise: it sends the failure to the API and terminates the message, so the caller gets **502** promptly instead of waiting for the timeout.

### 2.2 Result delivery (callback)

```mermaid
sequenceDiagram
    participant C as Client
    participant L as api-lb
    participant A as api-1
    participant N as NATS JetStream
    participant W as piper
    C->>L: POST /v1/synthesize
    L->>A: least_conn
    A->>N: publish job (incl. apiId)
    W->>N: fetch → job
    W->>N: KV get tts_apis.apiId → address
    W->>W: synthesise + encode
    W->>A: POST /internal/v1/results/{jobId} (audio)
    A-->>L: 200 audio/wav (complete file)
    L-->>C: 200 audio/wav
    W->>N: ack (message removed)
```

1. Each API instance writes `{apiId, address}` to the `tts_apis` KV bucket at startup and refreshes it every `API_HEARTBEAT_MS`; entries expire after `API_STALE_MS`. `address` is `API_ADVERTISE_ADDRESS` (default: the container's own IP and `INTERNAL_PORT`).
2. After fetching a job, the worker reads `tts_apis.<apiId>`. If it is missing (instance gone), the worker terminates the message (its caller is gone).
3. The worker POSTs the audio to that address (§6.2). It never sends to an address that did not come from the registry; only the API's NATS user can write the registry.
4. API answers:
   - **204**: delivered to the waiting caller. The worker acks the message.
   - **410**: no caller waiting (timed out, disconnected, cancelled, or a duplicate after a redelivery). The worker acks and drops the audio.
   - Network error or 5xx: the worker retries the callback up to `CALLBACK_RETRIES` times within `RESULT_CALLBACK_TIMEOUT_MS`, then acks and drops the audio.
5. Final failures use the same channel (`POST /internal/v1/results/{jobId}/failure`), so the caller gets **502** `worker_error` straight away.
6. If a worker crashes after delivering but before acking, the job is redelivered and the duplicate callback gets 410. The first result always wins.

### 2.3 Capacity and back-pressure

| Limit | Enforced by | Behaviour when hit |
|-------|-------------|--------------------|
| `MAX_QUEUE` outstanding jobs (queued + processing) | Stream `max_msgs`, `discard: new` | Publish rejected → **429** `queue_full`, `Retry-After` |
| `MAX_IN_FLIGHT` jobs processing at once | Consumer `max_ack_pending` | Workers wait; jobs stay queued |
| Per-replica concurrency | Worker `WORKER_CONCURRENCY` | Concurrent consumers per replica |
| `MAX_PENDING_PER_INSTANCE` waiting requests on one API instance | API | **503** `unavailable`, `Retry-After`, *before* publishing; `api-lb` retries once on another instance (§6.3) |
| No live workers | API (from the `tts_workers` KV watch) | **503** `unavailable`, `Retry-After`, before publishing |
| `SYNC_WAIT_TIMEOUT_MS` | API | Job cancelled, **504** `queue_timeout` |

- **Effective synthesis concurrency** = `min(MAX_IN_FLIGHT, live replicas × WORKER_CONCURRENCY)`. Operators scale with `PIPER_REPLICAS` and may cap the total with `MAX_IN_FLIGHT`. Values are found with the Phase 6 load test on the target hardware; the reference defaults are deliberately conservative.
- Client disconnect or timeout → the API deletes the job's message from the stream (by the sequence number returned on publish).
- Retry: the worker naks retryable failures (engine crash, ffmpeg error) for immediate redelivery, until the delivery limit.

### 2.4 Resilience

- **API → NATS circuit breaker:** after `CB_FAILURE_THRESHOLD` consecutive publish/KV failures it opens for `CB_COOLDOWN_MS`. While open, `POST /v1/synthesize` and `GET /v1/voices` return **503** `unavailable` immediately and `/readyz` returns 503. Half-open allows one probe; success closes it.
- **Worker self-breaker:** after `CB_FAILURE_THRESHOLD` consecutive synthesis failures, a worker stops fetching for `CB_COOLDOWN_MS`, reports `healthy=false` in its heartbeat, then retries.
- **Liveness:** workers and API instances count as live while their KV entry exists (entries expire after `WORKER_STALE_MS` / `API_STALE_MS` without a refresh).
- **NATS node loss (production):** the stream and KV buckets are replicated to 3 nodes; JetStream elects a new stream leader automatically and clients reconnect to the remaining servers on their own. Publishes are acknowledged only after a quorum (2 of 3) has stored them, so no accepted job is lost (ADR-006). New requests may get fast 503s for the few seconds of the election; requests already waiting are not affected.
- **API instance loss:** `api-lb` marks the instance failed (passive checks) and stops sending to it; that instance's waiting callers get connection errors; workers drop its jobs (§2.2).

### 2.5 Latency budget

This budget sets the *structure* and the measurement points. **Numbers must be calibrated on the target hardware** in Phase 6.

| Hop | Measured as | Reference P95 target |
|-----|-------------|----------------------|
| Load balancer | nginx `$upstream_connect_time` / request time | ≤ 2 ms |
| API: parse + auth + rate limit + validation + voice resolution | `apiMs` | ≤ 10 ms |
| Publish to JetStream (quorum ack in production) | `enqueueMs` | ≤ 5 ms |
| Queue wait (nominal load) | `queueWaitMs` | ≤ 50 ms |
| Worker: Piper synthesis (≤ 200 chars, `medium` voice) | `synthMs` | target hardware TBD |
| Worker: ffmpeg encode/resample | `encodeMs` | target hardware TBD |
| Worker → API callback transfer | `callbackMs` | ≤ 20 ms |
| API → client response | `respondMs` | ≤ 20 ms |

- API-side overhead (`apiMs + enqueueMs + respondMs`) must stay ≤ 20 ms P95 against the simulator at the configured test load.
- Under saturation, waiting is capped by `SYNC_WAIT_TIMEOUT_MS`.
- Every hop is logged per job and recorded in Prometheus (§9.2).

### 2.6 Load balancing across API instances

- The synthesis work is balanced by the shared queue; what each API instance holds is waiting connections and buffered results.
- `api-lb` balances **per request** with `least_conn`. Because a synthesis request stays open until its audio arrives, "fewest active connections" is the same as "fewest waiting requests", so new work goes to the least busy instance.
- Clients keep keep-alive connections to `api-lb`, not to individual API instances, so a single long-lived client (such as `cc-web-socket-proxy`) is still spread across all instances.
- `MAX_PENDING_PER_INSTANCE` stops one instance from taking too much: above the cap it answers 503 before queuing, and `api-lb` retries the request on another instance.
- Production: `api-lb` is the product nginx (§6.3), which already has its own redundancy.

### 2.7 Buffered delivery (no streaming)

The worker produces the complete file, the API receives it fully and then sends it with `Content-Length` (ADR-009), because:

- the WAV header needs the total data length, which is only known at the end;
- once audio has started streaming to the caller, a failed worker could no longer be retried transparently;
- buffering in the API stops a slow caller from holding a worker's callback and its synthesis slot;
- files are small (1,000 characters ≈ 70 s ≈ 1.1 MB at 8 kHz PCM16). API memory is bounded by `MAX_PENDING_PER_INSTANCE × MAX_RESULT_BYTES`.

## 3. Authentication

- `API_KEYS`: comma-separated list; whitespace trimmed; empty entries ignored. Startup fails if empty or any key is shorter than 16 characters.
- Credentials accepted from `x-api-key: <key>` **or** `Authorization: Bearer <key>`.
- Comparison: SHA-256 of presented and stored keys, compared with `crypto.timingSafeEqual` against every stored key (no early exit).
- Missing/invalid → **401** `unauthorized`, with a generic message. The presented key is never echoed.
- `/healthz` and `/readyz` are unauthenticated; all `/v1/*` routes require auth.
- Key hash = SHA-256 of the key (hex), used as the rate-limit key. Key fingerprint = first 16 hex chars of the hash, used only in logs and audit events. The key itself is never stored outside memory.
- Client IP: taken from the socket, or from `X-Forwarded-For` only for hops in `TRUST_PROXY` (CIDR list covering `api-lb` or the product nginx). The load balancer appends to `X-Forwarded-For`.
- Auth-failure throttling: more than `AUTH_FAILURE_LIMIT` failed attempts from one client IP within 60 s → **429** `rate_limited` for the rest of that window (checked before key comparison). Counted in memory per API instance.

### 3.1 Rate limiting

- Token bucket per key hash, stored in the `tts_ratelimit` KV bucket (global across instances): refill `RATE_LIMIT_RPS` tokens/s, capacity `RATE_LIMIT_BURST`. Updated with compare-and-set on the entry revision (up to 3 attempts; still conflicting → treated as limited). `RATE_LIMIT_RPS=0` disables it.
- Applies to `POST /v1/synthesize`, after auth and before validation. Exhausted → **429** `rate_limited` with `Retry-After` = seconds until the next token (rounded up, ≥ 1).

### 3.2 Internal endpoint authentication

- The internal port (`INTERNAL_PORT`) is never published and is not proxied by `api-lb`.
- Callbacks must carry `Authorization: Bearer <INTERNAL_TOKEN>` (≥ 32 chars, shared by API and workers), compared in constant time. Failure → 401 and an `internal.auth_failed` audit event.
- `/metrics` on the internal port needs no token.

### 3.3 Response hardening

- Headers on every public response: `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'`, no `X-Powered-By`.
- Unknown routes → 404 `not_found`; unsupported methods → 405 `method_not_allowed`.

## 4. Public HTTP API

Full contract: [openapi.yaml](openapi.yaml). Summary:

### 4.1 `GET /healthz`
200 `{ "status": "ok" }` while the process is running.

### 4.2 `GET /readyz`
200 if NATS is reachable (breaker closed), this instance is registered, ≥ 1 live healthy worker exists, **and** this instance is below `MAX_PENDING_PER_INSTANCE`; else 503.

```json
{ "status": "ready",
  "instance": { "pending": 12, "maxPending": 200 },
  "workers": { "live": 3, "slots": 6 },
  "queue": { "queued": 4, "processing": 6, "maxQueue": 500, "maxInFlight": 6 } }
```

### 4.3 `GET /v1/voices?lang=<lang>`

- `lang` (required), case-insensitive: `de_de`, `de-DE`, `de`, or enum number `2`. Normalised to `de-DE` (same as `convertTtsLangToHyphen`). A bare language (`de`) matches any region.
- 200 → `V2Voice[]` sorted by `voice`. Only manifest voices loaded on at least one live worker are listed.
  ```json
  [{ "code": "de-DE", "voice": "de_DE-thorsten-medium", "gender": "male" }]
  ```
- Missing `lang` → 400. Unsupported `lang` → 422. Supported but no voices → 200 `[]`.

### 4.4 `POST /v1/synthesize`

Request (`application/json`):

| Field | Type | Required | Default | Notes |
|-------|------|----------|---------|-------|
| `text` | string | yes | — | 1..`MAX_TEXT_LENGTH` chars after trim. Plain text. |
| `lang` | string \| integer | yes | — | As §4.3. |
| `voice` | string \| integer | no | language default | Voice id (case-insensitive), `male`/`female`, or `1`/`2`. |
| `format` | `wav` \| `ogg` | no | `wav` | |
| `encoding` | `pcm16` \| `mulaw` \| `alaw` | no | `pcm16` for `wav` | `wav` only; must be omitted for `ogg` (else 400). See §4.4.1. |
| `sampleRate` | integer | no | see §4.4.1 | |
| `speed` | number | no | 1.0 | 0.5..2.0 → Piper `length_scale = 1 / speed`. |

#### 4.4.1 Format / encoding / sample-rate rules

| `format` | `encoding` | Allowed `sampleRate` | Default rate | Typical use |
|----------|-----------|----------------------|--------------|-------------|
| `wav` | `pcm16` | 8000, 16000, 22050, 24000, 48000 | voice native (16000 for `low`/`x_low` voices, 22050 for `medium`/`high`) | 8000 → G.711 legs, 16000 → G.722 legs |
| `wav` | `mulaw` | 8000 | 8000 | G.711 μ-law (WAV format tag 7) |
| `wav` | `alaw` | 8000 | 8000 | G.711 A-law (WAV format tag 6) |
| `ogg` | — (Opus) | 8000, 16000, 24000, 48000 | 24000 | Web playback |

Any other combination → 400 `bad_request`. All output is mono. G.722-encoded output is deferred (§13); 16 kHz PCM16 is used for G.722 legs.

Voice resolution (mirrors `AwsPollyTtsService.getPreferredVoice`):
1. Filter available voices by normalised `lang`.
2. Gender (name or number) → language default if it has that gender, else first voice of that gender by id.
3. String → exact case-insensitive id match.
4. Omitted → language default (manifest `default: true`), else first by id.
5. No match → 422 `voice_unavailable`.

Response 200: complete audio file with `Content-Length`, `Content-Type: audio/wav` or `audio/ogg`; headers `X-TTS-Voice`, `X-TTS-Sample-Rate`, `X-TTS-Encoding`, `X-TTS-Job-Id` (log correlation only), `X-Request-Id`.

### 4.5 Errors

All error bodies: `{ "error": "<code>", "message": "<human readable>" }` + `X-Request-Id`.

| Status | `error` | When |
|--------|---------|------|
| 400 | `bad_request` | Schema failure, invalid format/encoding/sampleRate combination |
| 401 | `unauthorized` | Missing/invalid API key |
| 404 | `not_found` | Unknown route |
| 405 | `method_not_allowed` | Unsupported method on a known route |
| 413 | `text_too_long` | `text` > `MAX_TEXT_LENGTH`, or body > `MAX_BODY_BYTES` |
| 415 | `unsupported_media_type` | Body not JSON |
| 422 | `unsupported_language` / `voice_unavailable` | Valid shape, unknown lang/voice |
| 429 | `queue_full` / `rate_limited` | §2.3 / §3, §3.1 |
| 502 | `worker_error` | Job failed after `MAX_ATTEMPTS`, or failed non-retryably (e.g. result larger than `MAX_RESULT_BYTES`) |
| 503 | `unavailable` | Not queued: no live workers, NATS unavailable, or this instance at `MAX_PENDING_PER_INSTANCE`. Safe to retry. |
| 504 | `queue_timeout` | Queued, but no result within `SYNC_WAIT_TIMEOUT_MS`; the job was cancelled |

Internal details (stack traces, hostnames, NATS errors) are logged, never returned.

## 5. Voice manifest — `voices/voices.json`

```json
{
  "voices": [
    { "id": "de_DE-thorsten-medium", "code": "de-DE", "gender": "male",   "default": true },
    { "id": "de_DE-thorsten-high",   "code": "de-DE", "gender": "male" },
    { "id": "de_DE-karlsson-low",    "code": "de-DE", "gender": "male" },
    { "id": "de_DE-pavoque-low",     "code": "de-DE", "gender": "male" },
    { "id": "de_DE-kerstin-low",     "code": "de-DE", "gender": "female" },
    { "id": "de_DE-eva_k-x_low",     "code": "de-DE", "gender": "female" },
    { "id": "de_DE-ramona-low",      "code": "de-DE", "gender": "female" },
    { "id": "en_GB-alan-medium",     "code": "en-GB", "gender": "male",   "default": true, "optional": true },
    { "id": "en_GB-alba-medium",     "code": "en-GB", "gender": "female", "optional": true },
    { "id": "es_ES-davefx-medium",   "code": "es-ES", "gender": "male",   "default": true, "optional": true }
  ]
}
```

- `gender` is curated here because Piper model metadata does not include it.
- `optional: true` voices are only downloaded and loaded if `INCLUDE_OPTIONAL_VOICES=true`.
- Validated at startup by API and worker: unique ids, ≤ 1 `default` per `code`, gender ∈ {male, female}. Invalid → fail fast.
- Exact model ids, SHA-256 checksums (for the `.onnx` and `.onnx.json` files) and licences are confirmed in Phase 0; `voices-init` refuses files that do not match.
- `voices-init` downloads from `VOICES_BASE_URL` (default: the public Piper voices repository). Production sites without internet access mirror the files to an internal artifact store.

## 6. Queue contract (NATS JetStream)

All definitions live in `nats/` and are applied by `nats-init`. Message bodies and KV values are JSON validated against `docs/schemas/` on both sides (job payload, API registration, worker heartbeat, callback bodies), so the API and worker can be built in parallel.

| Object | Definition |
|--------|------------|
| Stream `TTS_JOBS` | Subject `tts.jobs`; retention `workqueue`; storage `file`; `max_msgs = MAX_QUEUE`; `discard = new`; `max_msg_size` 8 KiB; `duplicate_window` 2 min; replicas `NATS_REPLICAS` |
| Consumer `tts-workers` | Durable pull; `ack_policy explicit`; `ack_wait = ACK_WAIT_MS`; `max_deliver = MAX_ATTEMPTS + 1`; `max_ack_pending = MAX_IN_FLIGHT` |
| KV `tts_apis` | Key `<apiId>` → `{address, startedAt}`; `ttl = API_STALE_MS`; history 1; replicas `NATS_REPLICAS` |
| KV `tts_workers` | Key `<workerId>` → `{slots, busy, healthy, loadedVoices}`; `ttl = WORKER_STALE_MS`; history 1 |
| KV `tts_ratelimit` | Key `<keyHash>` → `{tokens, updatedAtMs}`; `ttl` 1 h; history 1 |

**Job message:** body `{jobId, apiId, text, voice, format, encoding, sampleRate, lengthScale, keyFingerprint, submittedAtMs}`; header `Nats-Msg-Id: <jobId>`. Tuples are small, so stream sizing is driven by `MAX_QUEUE`, not by audio.

**API operations:** publish to `tts.jobs` (expect stream `TTS_JOBS`; "maximum messages exceeded" → `queue_full`); delete a message by sequence to cancel; put `tts_apis`; watch `tts_workers` (kept in memory for liveness, slots and voices); get/update `tts_ratelimit`; read consumer info for `/readyz`.

**Worker operations:** fetch from `tts-workers` (one message per free slot); `working()` every `ACK_PROGRESS_MS`; `ack` after delivery or 410; `nak` for retryable failures; `term` for final failures, exhausted jobs and jobs whose API instance is gone; get `tts_apis`; put `tts_workers`.

**Users and permissions (least privilege, defined in `nats/nats-server.conf`):**

| User | Allowed |
|------|---------|
| `tts_api` | Publish to `tts.jobs`; delete messages in `TTS_JOBS`; read consumer/stream info; read-write `tts_apis` and `tts_ratelimit`; read/watch `tts_workers`; own inbox |
| `tts_worker` | Fetch from and ack on `tts-workers`; read `tts_apis`; read-write `tts_workers`; own inbox |
| `tts_admin` | Stream/consumer/KV management; used only by `nats-init` |

No anonymous access. The exact subject lists are fixed in Phase 0 together with the schemas and tested in integration.

**`nats-init`:** a small TypeScript tool in the API code base (`api/src/tools/natsInit.ts`, using the `@nats-io/jsm` and `@nats-io/kv` clients). It reads `nats/definitions/*.json`, fills in limits from env, creates missing objects, updates changed settings that JetStream allows to change, and exits non-zero on drift it cannot apply (e.g. a different retention policy). It runs as a one-shot Compose service from the API image, so it needs no extra image. Operators inspect streams and consumers through the NATS monitoring endpoint (`/jsz` on the internal monitoring port) or the exporter metrics.

### 6.1 Deployment

- **Images:** built into the house registry through new folders in `cc-container-builds`, following the existing pattern (placeholder `Dockerfile` with a pinned upstream tag plus `gen_version`, built and pushed with `build.sh`):

  | `cc-container-builds` folder | Upstream image | Licence |
  |------------------------------|----------------|---------|
  | `nats` (new) | `nats:<2.x>-alpine` (latest stable, ≥ 2.11) | Apache-2.0 |
  | `prometheus-nats-exporter` (new) | `natsio/prometheus-nats-exporter:<version>` | Apache-2.0 |
  | `nginx` (existing) | `nginx:stable-alpine` | BSD-2-Clause |

  `nats-init` uses the API image, so no `nats-box` image is needed. Compose files reference only house-registry images.
- **Topology:**

  | Environment | Nodes | `NATS_REPLICAS` | Behaviour on node loss |
  |-------------|-------|-----------------|------------------------|
  | Production | `nats-1..3` (cluster) | 3 | Automatic stream leader election; quorum-acknowledged writes |
  | Development | `nats-1` | 1 | No HA; restart recovers from the file store |

  `docker-compose.yml` = development; the `docker-compose.prod.yml` override adds `nats-2`, `nats-3`, the cluster routes and `NATS_REPLICAS=3`.
- **Clients:** API and workers get `NATS_URLS` (all servers) and reconnect automatically; no leader detection in application code.
- **TLS:** client and cluster TLS are supported by NATS open source. Optional in development; production decision open (§13).
- **Logging:** the NATS server logs to stdout in its standard text format; it is not ECS JSON (§9).

### 6.2 Internal callback endpoints (API, internal port)

| Method | Path | Body | Responses |
|--------|------|------|-----------|
| POST | `/internal/v1/results/{jobId}` | Complete audio file, `Content-Type` `audio/wav` or `audio/ogg`, `Content-Length`; headers `X-TTS-Voice`, `X-TTS-Sample-Rate`, `X-TTS-Encoding`, `X-TTS-Worker-Id`, worker timings | 204 delivered · 410 no waiter · 401 bad token · 413 > `MAX_RESULT_BYTES` |
| POST | `/internal/v1/results/{jobId}/failure` | JSON `{reason, retryable:false, attempts}` | 204 · 410 · 401 |
| GET | `/metrics` | — | Prometheus text (§9.2) |

- Bodies are checked against `docs/schemas/` and `MAX_RESULT_BYTES` before they are buffered.
- A callback for a job id that this instance is not waiting for always gets 410 (no information leak, no side effects).

### 6.3 Load balancer (`api-lb`, nginx)

**Where it runs (ADR-010):**

| Environment | Load balancer | Certificate |
|-------------|---------------|-------------|
| Development / reference / standalone installs | `api-lb` container from the house `nginx` image (`cc-container-builds/nginx`) | Self-generated by `lb/scripts/gen-cert.sh` |
| Production | The existing product nginx, with the cc-tts config added if needed | Production certificate already on the product nginx |

The cc-tts configuration is split so the same file serves both: `lb/conf.d/cc-tts.conf` holds the upstream and `location` blocks and is designed to be included in the product nginx; `lb/nginx.conf` wraps it with the `server` block, TLS and logging for the standalone container.

**Configuration:**
- Image: house `nginx` image (`nginx:stable-alpine`). Phase 0 confirms the mirrored version is ≥ 1.27.3, needed for `resolve` in nginx open source.
- Upstream `tts_api`: `least_conn`; `zone`; `server api:<PORT> resolve` with `resolver 127.0.0.11 valid=5s`, so scaled Compose replicas are discovered from Docker DNS; `keepalive 64`; `max_fails=3 fail_timeout=10s` (passive health checks; active checks are an nginx Plus feature). If product nginx is outside the Compose network, it uses the documented static/private upstream. For Swarm access from outside the overlay, see §6.4.
- TLS: `listen <LB_PORT> ssl`; TLS 1.2 and 1.3 only; certificate and key from `LB_CERT_FILE` / `LB_KEY_FILE` (mounted read-only); no plain-HTTP listener.
- Proxy: `proxy_http_version 1.1`, `Connection ""`; `proxy_connect_timeout 2s`; `proxy_read_timeout` = `SYNC_WAIT_TIMEOUT_MS` + 5 s; `client_max_body_size` = `MAX_BODY_BYTES`; sets `X-Forwarded-For`, `X-Request-Id` (from the client or `$request_id`). nginx to API stays plain HTTP on the internal network.
- Retry: `proxy_next_upstream error http_503 non_idempotent; proxy_next_upstream_tries 2`. Only 503 means "not queued" (§4.5), so retrying it is safe. A connection error after the request was sent can, rarely, queue a job twice; the copy whose API instance is gone is dropped by the worker (§2.2).
- Only `/healthz`, `/readyz` and `/v1/*` are proxied; everything else → 404. The internal port is never proxied.
- Access log in JSON (including `$request_time` and `$upstream_response_time`) without `Authorization` or `x-api-key` values.

**Self-generated certificate (`lb/scripts/gen-cert.sh`):** creates a private CA and a server certificate with SANs for the `api-lb` service name, `localhost` and any names passed in, using `openssl`. Output goes to `lb/certs/` (git-ignored, never committed; key readable only by the owner). Clients that call `api-lb` in development, such as `cc-web-socket-proxy`, trust the generated CA certificate.

### 6.4 Multi-host Docker Swarm deployment

Docker Compose remains the local development and single-host test topology. Production deployments that place Piper workers on other hosts use Docker Swarm (`docker stack deploy`) with prebuilt, pinned images from the house registry. A Swarm stack file must not depend on `build:` or `depends_on:`: CI builds and pushes images before deployment, and each service retries dependencies until they are ready. Deploy with registry credentials available to Swarm, for example `docker stack deploy --with-registry-auth -c docker-stack.yml cc-tts`.

The Swarm stack configuration must provide:

- **A multi-host overlay network** (for example `cc-tts-backplane`) joining API, Piper, NATS, and any in-cluster `api-lb`. Enable overlay encryption where required by site policy; account for its networking overhead. Keep callback, NATS client/cluster, and metrics ports un-published. Publish only the standalone HTTPS load-balancer port. If product nginx runs outside the Swarm overlay, publish the API public port through the Swarm ingress/routing mesh and use node firewalls to allow only that nginx's source addresses; do not assume Swarm ingress binds to a specific interface. Never publish `INTERNAL_PORT`.
- **Per-task callback addressing.** Each API task registers its own overlay task IP plus `INTERNAL_PORT` in `tts_apis`. The default self-discovered container IP is suitable only if it is the address on the shared overlay and is routable from every worker. Do not register the API service VIP or a shared service DNS name: callbacks must reach the exact API replica holding the caller's pending response. Validate this from a worker task at startup. If the product nginx is outside Swarm, it must use a private published API endpoint or be attached to the overlay; its route to the API is separate from worker callbacks.
- **Placement and resource bounds.** Scale `api` and `piper` with `deploy.replicas`; use node labels/placement constraints to select eligible hosts and spread Piper tasks across failure domains. Set CPU and memory reservations/limits per task from load-test results. Use rolling-update/rollback policies for stateless API and worker services. Example worker fragment:

  ```yaml
  networks:
    cc-tts-backplane:
      driver: overlay
      driver_opts:
        encrypted: "true"
  services:
    piper:
      networks: [cc-tts-backplane]
      deploy:
        mode: replicated
        replicas: 3
        placement:
          constraints:
            - node.labels.cc-tts-worker == true
          preferences:
            - spread: node.labels.zone
        resources:
          limits:
            cpus: "2.0"
            memory: 2G
  ```

  The example values are illustrative; concurrency and resource limits must be calibrated on target hardware.
- **Stateful NATS placement.** Keep `nats-1`, `nats-2`, and `nats-3` as separate one-replica services, each pinned to a distinct labelled node with its own persistent data volume. Do not let Swarm reschedule a NATS identity onto an empty node-local volume as though its JetStream data followed it. Keep client port 4222 and cluster route port 6222 available only on the overlay; preserve the three-node JetStream quorum and document the node-replacement procedure.
- **Voice-model availability.** A default named volume is node-local, not shared across the Swarm. Either use a supported shared volume driver or provision and checksum-verify the voice files on every node eligible to run Piper before scheduling workers there. A single `voices-init` task on one node is not sufficient for node-local volumes.
- **Secrets.** Store API keys, `INTERNAL_TOKEN`, NATS credentials, and TLS material as Swarm secrets, mounted read-only under `/run/secrets`; extend the application configuration to read secret files (or equivalent secret-file settings) rather than placing production secrets in stack environment variables. Keep non-secret settings in environment variables or Swarm configs.
- **Node network and ingress.** Permit Docker Swarm control-plane and overlay traffic only between cluster nodes (TCP 2377, TCP/UDP 7946, UDP 4789). Restrict any ingress-published API port to the product nginx. NATS and callback traffic remain private to the overlay.

Use `endpoint_mode: vip` for normal API service discovery behind an in-cluster load balancer; the callback registry still contains each API task's individual address. Integration testing must include workers and APIs on different nodes, callback delivery to the correct API replica, worker rescheduling, and NATS quorum with a node unavailable.

## 7. Worker behaviour

- On start: validate config and manifest, load all required voices, connect to NATS, start heartbeats, then start `WORKER_CONCURRENCY` consumer tasks.
- Concurrency model: one asyncio event loop with one NATS connection (`nats-py`) and one pooled HTTP client (`httpx`); Piper synthesis runs in a thread pool of `WORKER_CONCURRENCY` threads (ONNX Runtime releases the GIL); ffmpeg runs as an asyncio subprocess.
- CPU: each synthesis uses `ONNX_THREADS` ONNX Runtime threads (default 1), so a replica uses about `WORKER_CONCURRENCY × ONNX_THREADS` cores. Container CPU limits are set to match.
- Per message: if delivery count > `MAX_ATTEMPTS` → failure callback + `term` → else read `tts_apis.<apiId>` (missing → `term`) → validate payload against `docs/schemas/` (voice must be loaded) → Piper synthesis to PCM at native rate (sending `working()` every `ACK_PROGRESS_MS`) → ffmpeg (argument array, stdin/stdout pipes) for resampling and encoding (`pcm16`, `pcm_mulaw`, `pcm_alaw`, `libopus`) → size check against `MAX_RESULT_BYTES` (too large → non-retryable `result_too_large`) → callback (§2.2) → `ack`. Retryable synthesis errors → `nak`; non-retryable → failure callback + `term`.
- WAV output uses a canonical 44-byte header with no extra chunks (ffmpeg `-fflags +bitexact -flags:a +bitexact -map_metadata -1`), matching the format the OSP/broker gets from the AWS Polly path in `cc-web-socket-proxy`. Integration tests check the header byte layout.
- Graceful shutdown (SIGTERM): stop fetching, finish in-flight jobs within `SHUTDOWN_GRACE_MS`; anything left unacked is redelivered after `ACK_WAIT_MS`.
- Runs as non-root, read-only root filesystem except `/tmp`. Only inbound port: internal metrics. Health: the heartbeat task touches `/tmp/healthy` after each successful KV put; the Compose healthcheck fails if the file is older than 3 × `WORKER_HEARTBEAT_MS`.

## 8. Configuration

### API

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `8080` | Public, reached via `api-lb` only (not published) |
| `INTERNAL_PORT` | `9091` | Callbacks + `/metrics`; never published or proxied |
| `API_REPLICAS` | `2` | Compose or Swarm `deploy.replicas` |
| `API_ADVERTISE_ADDRESS` | own container/task IP + `INTERNAL_PORT` | Address workers use for callbacks; in Swarm this must be the API task IP on the shared overlay, never the service VIP |
| `API_HEARTBEAT_MS` | `2000` | Registry refresh |
| `INTERNAL_TOKEN` | — (required) | ≥ 32 chars; shared with workers |
| `API_KEYS` | — (required) | Comma-separated, each ≥ 16 chars |
| `TRUST_PROXY` | — | CIDR list of trusted proxies (`api-lb` or the product nginx) |
| `NATS_URLS` | `nats://nats-1:4222` | All servers (prod: `nats-1..3`) |
| `NATS_USER` / `NATS_PASSWORD` | — (required) | `tts_api` user |
| `MAX_PENDING_PER_INSTANCE` | `200` | §2.3, §2.6 |
| `SYNC_WAIT_TIMEOUT_MS` | `30000` | |
| `RETRY_AFTER_SECONDS` | `2` | |
| `CB_FAILURE_THRESHOLD` / `CB_COOLDOWN_MS` | `3` / `10000` | NATS breaker |
| `RATE_LIMIT_RPS` / `RATE_LIMIT_BURST` | `20` / `40` | Per key; `0` disables |
| `AUTH_FAILURE_LIMIT` | `20` | Per IP per 60 s |
| `MAX_TEXT_LENGTH` | `1000` | Characters (~70 s of speech). Must fit `MAX_RESULT_BYTES` at 48 kHz PCM16 (≈ 6.7 MB) |
| `MAX_BODY_BYTES` | `65536` | Public request body |
| `MAX_RESULT_BYTES` | `16777216` | Callback body limit; must match workers |
| `VOICES_MANIFEST` | `/app/voices/voices.json` | |
| `LOG_LEVEL` | `info` | Operational logs only; does not affect audit |
| `AUDIT_LOG_ENABLED` | `true` | §9.1 |

### Queue (`nats-init` applies these to the stream, consumer and buckets)

| Var | Default | Notes |
|-----|---------|-------|
| `NATS_REPLICAS` | `1` (dev) / `3` (prod) | Stream and KV replicas |
| `MAX_QUEUE` | `500` | Outstanding jobs (queued + processing), all API instances |
| `MAX_IN_FLIGHT` | `64` | Consumer `max_ack_pending`; tune with `PIPER_REPLICAS` |
| `MAX_ATTEMPTS` | `2` | Consumer `max_deliver = MAX_ATTEMPTS + 1` |
| `ACK_WAIT_MS` | `15000` | Redelivery after a worker goes silent |
| `WORKER_STALE_MS` / `API_STALE_MS` | `10000` / `10000` | KV entry TTLs |
| `TTS_API_PASSWORD` / `TTS_WORKER_PASSWORD` / `TTS_ADMIN_PASSWORD` | — (required) | NATS users |

### Load balancer (`api-lb`, development / standalone)

| Var | Default | Notes |
|-----|---------|-------|
| `LB_PORT` | `8443` | The only published port; HTTPS only |
| `LB_CERT_FILE` / `LB_KEY_FILE` | `/etc/nginx/certs/tls.crt` / `tls.key` | From `lb/scripts/gen-cert.sh`, mounted read-only |
| `API_PORT` | `8080` | Upstream port |
| `SYNC_WAIT_TIMEOUT_MS`, `MAX_BODY_BYTES` | as API | Used to template timeouts and body size |

### Worker (`piper`)

| Var | Default | Notes |
|-----|---------|-------|
| `PIPER_REPLICAS` | `2` | Compose or Swarm `deploy.replicas` |
| `WORKER_CONCURRENCY` | `2` | Concurrent jobs per replica |
| `ONNX_THREADS` | `1` | ONNX Runtime threads per synthesis |
| `ACK_PROGRESS_MS` | `5000` | Must be well below `ACK_WAIT_MS` |
| `WORKER_HEARTBEAT_MS` | `2000` | |
| `CB_FAILURE_THRESHOLD` / `CB_COOLDOWN_MS` | `3` / `10000` | Self-breaker |
| `SHUTDOWN_GRACE_MS` | `20000` | |
| `MAX_ATTEMPTS` | `2` | Must match the queue setting |
| `INTERNAL_TOKEN` | — (required) | Same as API |
| `RESULT_CALLBACK_TIMEOUT_MS` / `CALLBACK_RETRIES` | `10000` / `2` | §2.2 |
| `MAX_RESULT_BYTES` | `16777216` | Must match the API |
| `NATS_URLS` / `NATS_USER` / `NATS_PASSWORD` | — | `tts_worker` user |
| `VOICES_DIR` / `VOICES_MANIFEST` | `/voices` / `/app/voices/voices.json` | |
| `INCLUDE_OPTIONAL_VOICES` | `false` | |
| `VOICES_BASE_URL` | public Piper voices repository | `voices-init` only; internal mirror in production |
| `AUDIT_LOG_ENABLED` | `true` | §9.1 |
| `METRICS_PORT` | `9092` | Internal only |
| `PIPER_REQUEST_BUCKETS` | `0.05,0.1,0.25,0.5,1,2,5,10,30,60` | Seconds; buckets for `cc_tts_piper_request_seconds` |

All config is parsed and validated at startup; invalid config → exit non-zero with a clear message (secrets redacted).

## 9. Observability

The API and worker write one JSON object per line to stdout, using Elastic Common Schema (ECS) field names, so an ELK stack can ingest them directly (e.g. Filebeat on Docker logs). nginx writes JSON access logs; NATS writes its standard text log. Sites without ELK read the same output with `docker compose logs`. Logs are not stored anywhere else.

- API: pino with `@elastic/ecs-pino-format`; worker: `ecs-logging` for Python.
- `event.dataset` tells streams apart: `cc-tts.app` (operational), `cc-tts.audit` (audit, §9.1).
- Operational logs per job: `requestId`, `jobId`, status, `keyFingerprint`, `voice`, `encoding`, `sampleRate`, `textLength`, `deliveries`, `workerId`, and the per-hop timings from §2.5.
- `warn` logs: auth failures (IP + reason, no key), rate limiting, queue full, instance saturated, breaker state changes, NATS reconnects, callback failures, job failures.

### 9.1 Audit log

A separate stream of security-relevant events on stdout with `event.dataset: "cc-tts.audit"`, controlled by `AUDIT_LOG_ENABLED` (not `LOG_LEVEL`) and written synchronously so no events are lost on shutdown.

| `event.action` | Emitted by | `event.outcome` |
|----------------|-----------|-----------------|
| `service.started` / `service.stopped` | api, worker | success (start includes a redacted config summary) |
| `auth.failed` | api | failure (`event.reason`: missing / invalid) |
| `auth.throttled` | api | failure |
| `request.rate_limited` | api | failure |
| `internal.auth_failed` | api | failure (callback with a bad token) |
| `job.submitted` | api | success / failure (`event.reason` = error code) |
| `job.delivered` | api | success (with timings) |
| `job.failed` | api | failure (`event.reason`: worker_error) |
| `job.cancelled` | api | success (`event.reason`: timeout / disconnect) |

Example:

```json
{"@timestamp":"2026-10-02T10:00:00.123Z","log.level":"info","ecs.version":"8.11.0",
 "event":{"dataset":"cc-tts.audit","action":"job.delivered","outcome":"success"},
 "service":{"name":"cc-tts-api","version":"0.8.0"},"host":{"name":"api-1"},
 "user":{"id":"a1b2c3d4e5f60718"},"source":{"ip":"10.0.0.5"},
 "http":{"request":{"id":"req-7f3a","method":"POST"},"response":{"status_code":200}},"url":{"path":"/v1/synthesize"},
 "tts":{"job_id":"5d0c…","voice":"de_DE-thorsten-medium","lang":"de-DE","format":"wav","encoding":"alaw","sample_rate":8000,"text_length":42,"total_ms":840}}
```

Rules: `user.id` is the 16-char key fingerprint; API keys, tokens, passwords and synthesis text never appear; `GET /v1/voices` and health probes are not audited; each event type has a fixed TypeBox schema and is tested.

### 9.2 Prometheus metrics

Every component serves metrics on an internal port that is never published. Each scaled `api` and `piper` replica is scraped separately (Prometheus `dns_sd_configs` on the Compose service names).

Label rules: only bounded label sets (route templates, manifest voice ids, encodings, outcomes). Never key hashes/fingerprints, job ids, IPs or text.

#### API (`cc-tts-api`, internal port 9091)

| Metric | Type | Labels | Source |
|--------|------|--------|--------|
| `http_request_duration_seconds` | histogram | `method`, `route`, `status_code` | `fastify-metrics` (route template) |
| `http_request_summary_seconds` | summary | `method`, `route`, `status_code` | `fastify-metrics` |
| `process_*`, `nodejs_*` | various | — | `prom-client` defaults |
| `cc_tts_api_jobs_submitted_total` | counter | `outcome` (accepted / error code) | |
| `cc_tts_api_sync_wait_seconds` | histogram | `outcome` (delivered/failed/timeout/cancelled) | Time a request waited for its audio |
| `cc_tts_api_stage_seconds` | histogram | `stage` (`api`, `enqueue`, `respond`) | §2.5 hops |
| `cc_tts_api_pending_requests` | gauge | — | Waiting requests on this instance |
| `cc_tts_api_instance_saturated_total` | counter | — | Rejected at `MAX_PENDING_PER_INSTANCE` |
| `cc_tts_api_queue_rejected_total` | counter | `reason` (queue_full/unavailable) | |
| `cc_tts_api_live_workers` / `cc_tts_api_worker_slots` | gauge | — | From the `tts_workers` watch |
| `cc_tts_api_callbacks_total` | counter | `outcome` (delivered/gone/unauthorized/too_large) | |
| `cc_tts_api_auth_failures_total` | counter | `reason` (missing/invalid/throttled) | |
| `cc_tts_api_rate_limited_total` | counter | — | |
| `cc_tts_api_queue_breaker_state` | gauge | — | 0 closed, 1 half-open, 2 open |
| `cc_tts_api_nats_reconnects_total` | counter | — | |

#### Queue (`nats-exporter`, port 7777)

- `prometheus-nats-exporter` with server, JetStream and route metrics: server CPU/memory/connections, stream message and byte counts for `TTS_JOBS`, consumer pending, ack-pending and redelivered counts for `tts-workers`, cluster and Raft leader state.
- These replace the custom queue metrics of earlier drafts; queue depth = consumer pending, in-flight = ack-pending.

#### Load balancer

- No exporter. Request rate and latency per upstream come from the nginx JSON access log (`$request_time`, `$upstream_response_time`, `$upstream_addr`) and from the API's own `http_request_duration_seconds`. In production the product nginx keeps its existing monitoring.

#### Worker (`cc-tts-piper`, port 9092)

Piper has no Prometheus metrics of its own, so the worker measures around it with `prometheus_client`.

| Metric | Type | Labels | Meaning |
|--------|------|--------|---------|
| **`cc_tts_piper_request_seconds`** | **histogram** | `voice`, `encoding`, `sample_rate`, `outcome` (success/failure) | **Required.** Synthesis + encoding for one job. Buckets from `PIPER_REQUEST_BUCKETS`. |
| `cc_tts_piper_synthesis_seconds` | histogram | `voice` | Piper only (`synthMs`) |
| `cc_tts_piper_encode_seconds` | histogram | `encoding`, `sample_rate` | ffmpeg only (`encodeMs`) |
| `cc_tts_piper_callback_seconds` | histogram | `outcome` (delivered/gone/error) | Result POST to the API (`callbackMs`) |
| `cc_tts_piper_queue_wait_seconds` | histogram | — | From `submittedAtMs` to fetch (`queueWaitMs`) |
| `cc_tts_piper_deliveries_total` | counter | `outcome` (ack/nak/term) | |
| `cc_tts_piper_dropped_total` | counter | `reason` (api_gone/exhausted/gone_410) | |
| `cc_tts_piper_audio_seconds` | histogram | `voice` | Length of produced audio (real-time factor) |
| `cc_tts_piper_text_chars` | histogram | — | Input length |
| `cc_tts_piper_busy_slots` / `cc_tts_piper_slots` | gauge | — | Jobs in progress / configured |
| `cc_tts_piper_breaker_open` | gauge | — | Self-breaker state (0/1) |
| `process_*`, `python_*` | various | — | `prometheus_client` defaults |

#### Documentation and drift control

- This section is the metric catalogue. A metrics contract test per component fails if a listed metric is missing or has different labels.
- The README (Phase 6) adds an example `prometheus.yml` and suggested alerts: consumer pending near `MAX_QUEUE`, no live workers, breaker open, NATS cluster without a leader, instance saturation rate, callbacks `gone` rate, `cc_tts_piper_request_seconds` P95 over budget.

## 10. Testing requirements

| Layer | Tool | Scope |
|-------|------|-------|
| Unit | Vitest + `FakeClock` | Config, auth compare, auth-failure throttle, `TRUST_PROXY` client IP, lang normalisation, voice resolution, format/encoding/sampleRate rules, pending-request registry (deliver, timeout, cancel, duplicate, per-instance cap), token-bucket maths, circuit breaker, audit event builders, metric recording |
| API | Vitest + `app.inject()` + `InMemoryJobQueue` + `SimulatedWorker` (calls the internal endpoint) | Every route and status in §4.5 and §6.2; delivery, timeout → cancel + 504, disconnect → cancel, instance cap → 503 before publish, failure callback → 502, late/duplicate callback → 410, bad internal token → 401, oversize callback → 413; headers; responses validated against `openapi.yaml`; audit events never contain keys, tokens or text |
| Port contract | Vitest + a real `nats-server` container | Same suite against the in-memory simulator and the NATS adapters (publish limits and discard-new, dedup by `Nats-Msg-Id`, delete-to-cancel, KV registry TTL, rate-limit CAS under concurrency) |
| NATS definitions | Vitest + a real `nats-server` container | `nats-init` creates everything on an empty server and changes nothing on a second run; stream/consumer/KV settings match §6; drift it cannot apply exits non-zero; each user can do exactly what §6 allows and nothing else |
| Worker | pytest + mypy + ruff | Payload validation, ffmpeg args per encoding, `result_too_large`, callback outcomes (204/410/error → retry → drop), ack/nak/term decisions incl. exhausted and api-gone, progress signals, graceful shutdown, health file, metrics |
| Load balancer | Integration | HTTPS only (no plain-HTTP listener, TLS 1.2+); requests from one keep-alive client spread over 2+ API instances; 503 from a saturated instance retried on another; internal port and unknown paths not reachable through `api-lb`; no keys in the access log; `cc-tts.conf` also passes `nginx -t` when included in a minimal "product-style" server block |
| Integration | Vitest + Docker Compose (`PIPER_REPLICAS=2`, `API_REPLICAS=2`; dev topology, plus a prod-topology run) | German WAV: pcm16 at 8000/16000/native, μ-law and A-law format tags, canonical 44-byte header, Ogg `OggS`; burst spread over workers and API instances; overload → 429; killed worker mid-job → completes on another worker within the sync timeout; killed API instance → its jobs dropped, other traffic unaffected; trusted-proxy client IP; prod: one NATS node killed during in-flight requests → requests still complete, no accepted job lost |
| Metrics contract | Vitest (API), pytest (worker), integration (exporters) | Every metric in §9.2 with documented type and labels; no forbidden labels; `/metrics` not reachable through `api-lb` |
| Load | Load test harness (Phase 6) | See the implementation plan |

Coverage: `api/src` ≥ 90 % lines, 100 % for `domain/`, `resilience/`, the pending-request registry and the auth/rate-limit hooks; `worker` ≥ 90 % lines (excluding the thin Piper/ffmpeg adapters, covered by integration). Unit tests are deterministic: no real time, network or randomness.

## 11. Security checklist

Full OWASP Top 10 mapping: [AGENTS.md — Engineering standards](../AGENTS.md#security-owasp-top-10-2021). Minimum:

- Timing-safe key comparison; keys never logged or stored.
- `api-lb` (or the product nginx) is the only published port, HTTPS only; it proxies only the public routes; client IP from `X-Forwarded-For` only for trusted proxies (`TRUST_PROXY`). The self-generated development key never leaves the host and is never committed.
- Auth-failure throttling and global per-key rate limiting.
- Size limits (nginx and API) and schema validation before enqueue; unknown fields rejected.
- Internal callbacks: unpublished, unproxied port; constant-time `INTERNAL_TOKEN` check; size limit; unknown job → 410 with no side effects.
- SSRF: workers only send to addresses from the `tts_apis` KV bucket, which only the `tts_api` NATS user can write.
- No shell; voice ids only from the manifest; no user-controlled paths, hosts or URLs.
- NATS: no anonymous access; separate least-privilege users for API, worker and admin; ports not published; TLS available (recommended in production).
- Text only in the stream while a job is pending; audio never stored.
- Audit events for auth failures, throttling, internal auth failures and every job outcome (§9.1), without secrets or text.
- Hardening headers; no internal details in responses; nginx access log without credentials.
- Metrics only on internal ports; bounded labels.
- Non-root containers, house-registry images built through `cc-container-builds` with pinned upstream tags, `npm ci`, `npm audit` / `pip-audit` and image scan in CI; voice downloads verified by SHA-256.

## 12. Decisions

### ADR-001: Shared work queue for requests; workers pull
- **Context:** This reference implementation may become the production service; several API instances must share limits, and a crashed Piper worker must not lose a request.
- **Decision:** All requests go through one replicated work queue (NATS JetStream, ADR-004). Workers pull; the queue holds only the request until it is processed (ADR-007).
- **Consequences:** Global back-pressure, at-least-once processing with retry on another worker, no worker discovery in the API.

### ADR-002: Telephony output formats
- **Context:** Output is used as queue announcements on G.711 and (soon) G.722 legs.
- **Decision:** PCM16 WAV at 8 kHz/16 kHz plus μ-law and A-law WAV. G.722-encoded output is deferred until the media server's G.722-in-WAV support is confirmed; 16 kHz PCM16 serves G.722 legs until then.
- **Consequences:** ffmpeg in the worker. Adding G.722 later is one `Encoder` table entry and one enum value (non-breaking).

### ADR-003: Hardware-specific sizing
- **Decision:** Concurrency (`PIPER_REPLICAS`, `WORKER_CONCURRENCY`, `ONNX_THREADS`, `MAX_IN_FLIGHT`, `API_REPLICAS`, `MAX_PENDING_PER_INSTANCE`) and latency targets are configured and calibrated on the target data-centre hardware. Reference defaults are conservative.

### ADR-004: NATS JetStream as the queue (replaces Tarantool, spec v0.4–v0.7)
- **Context:** Once audio left the queue (ADR-007), the Tarantool design still needed custom Lua for queue limits, worker leases, registries, rate limits, session recovery and client-side leader detection, plus a driver compatibility spike. JetStream provides these natively: a work-queue stream with `max_msgs`/`discard new`, `max_ack_pending`, `ack_wait` with progress signals, `max_deliver`, message dedup, KV buckets with TTL and compare-and-set, Raft replication, and clients that reconnect to the cluster on their own.
- **Decision:** NATS server (latest stable 2.x) with JetStream. Production: 3-node cluster, replicas = 3. Development: 1 node, replicas = 1.
- **Consequences:** Much less custom code and no leader detection in the clients. A new infrastructure component for operations (not used elsewhere in the house today); Apache-2.0 licence. Built-in TLS and per-user subject permissions. NATS server logs are text, not ECS JSON. Stream setup is done by a small tool in the API code base, so no extra admin image (`nats-box`) is needed.

### ADR-005: Audit log to the console only
- **Context:** Some sites use ELK; the German sites do not.
- **Decision:** ECS JSON audit events on stdout, separated by `event.dataset`. No S3 or database storage for audit.
- **Consequences:** ELK sites ship stdout with Filebeat; other sites rely on Docker log retention. Tamper-proof storage is the operator's responsibility.

### ADR-006: Quorum-acknowledged queue in production
- **Context:** Production callers wait for audio; a job accepted just before a node failure must not disappear.
- **Decision:** Replicas = 3 in production; JetStream acknowledges a publish only after a quorum has stored it. Development runs a single node.
- **Consequences:** No accepted request is lost when one node fails. Each publish costs a replication round-trip (cheap: small messages), visible in `cc_tts_api_stage_seconds{stage="enqueue"}`. Replaces the earlier `QUEUE_SYNC_REPLICATION` flag.

### ADR-007: Audio delivered by worker callback; never stored in the queue; no async API in v1
- **Context:** Storing audio in the queue needs large messages, memory management and replicated multi-MB writes. Production callers wait for the response.
- **Decision:** Workers POST the audio directly to the API instance that is waiting (address from the `tts_apis` KV bucket), then ack. No `/v1/jobs` API in v1.
- **Consequences:** The queue stays small and fast. API instances need an internal port reachable by workers and a shared `INTERNAL_TOKEN`. An async/batch API would need separate result storage (e.g. `cc-s3-service`).

### ADR-008: nginx load balancer in front of the API
- **Context:** With a single `ttsUrl`, Docker DNS round-robin plus keep-alive connections would pin a client such as `cc-web-socket-proxy` to one API instance.
- **Decision:** `api-lb` (nginx OSS) balances per request with `least_conn`, discovers replicas from Docker DNS, and retries only 503 ("not queued") on another instance. Each API instance enforces `MAX_PENDING_PER_INSTANCE`. A queue timeout becomes 504 so that 503 always means "safe to retry".
- **Consequences:** Even spread of waiting requests across instances. nginx open source has passive health checks only. In production the configuration is added to the product nginx (ADR-010), which provides redundancy.

### ADR-010: Images through cc-container-builds; HTTPS at the load balancer
- **Context:** Compose files must pull only from the house registry. There is already a mirrored `nginx` image and a product nginx in production with the production certificate.
- **Decision:** Add `nats` and `prometheus-nats-exporter` folders to `cc-container-builds` (same pattern as `nginx`); reuse `cc-container-builds/nginx`. The load balancer serves HTTPS only: a self-generated certificate on the standalone `api-lb` (development, reference, standalone installs); in production the cc-tts upstream and locations are added to the existing product nginx, which uses the production certificate. `nats-init` runs from the API image instead of `nats-box`.
- **Consequences:** Two new folders in `cc-container-builds`. Callers in development must trust the generated CA (e.g. `cc-web-socket-proxy` via `GENERIC_TTS_CA_FILE`). The cc-tts nginx config must work both standalone and as an include in the product nginx.

### ADR-009: Buffered, not streamed, audio delivery
- **Decision:** The worker sends the complete file; the API buffers it and responds with `Content-Length` (§2.7).
- **Consequences:** Correct WAV headers, transparent retries until the response starts, slow callers cannot hold workers. Memory per instance bounded by `MAX_PENDING_PER_INSTANCE × MAX_RESULT_BYTES`. Streaming stays a non-goal.

## 13. Open questions

1. **Deferred:** does the media server accept G.722 in a WAV container (format tag 0x028F), or does it need raw `.g722`? Until answered, G.722 legs use 16 kHz PCM16.
2. Operations approval for NATS as a new component (licence is Apache-2.0, so no licence concern).
3. NATS TLS in production: is an internal CA available for client and cluster certificates, or is the internal network enough?
4. Product nginx in production: version (≥ 1.27.3 for Docker DNS `resolve`) and whether it can reach the cc-tts API instances directly; otherwise the upstream lists instances explicitly (§6.3).

Resolved in v0.9: images come from `cc-container-builds` (new `nats` and `prometheus-nats-exporter` folders, existing `nginx`); no `nats-box`; production load balancing and TLS on the existing product nginx with the production certificate; self-generated certificate on the standalone `api-lb`.

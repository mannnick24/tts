# cc-web-socket-proxy integration with cc-tts — Specification

Status: **Draft for review** · Version 0.1 · Follow-up ticket to the cc-tts implementation plan

## 1. Goal

Let Contact Centre generate text-to-speech (TTS) audio files through the new **cc-tts** service (SPEC.md, `openapi.yaml`), alongside the existing MaryTTS, Nuance and AWS Polly options. The operator chooses the engine with the existing `TTS_SYSTEM` setting; the new value is `generic_http`.

The integration is a **generic HTTP TTS client**: it talks to any service that implements the cc-tts public API (`GET /v1/voices`, `POST /v1/synthesize`, API key header), not just this implementation.

## 2. Scope

| Repo | Change |
|------|--------|
| `cc-shared-libs/cc-web-common` | Add `GENERIC_HTTP = "generic_http"` to `tts.System`; publish a new minor version (4.9.0). |
| `cc-web-socket-proxy` (WSP) | New `GenericHttpTtsService`; new config values; route add/update audio file, preview and voice list through it when `ttsSystem === generic_http`; metrics; tests. |
| `cc-web` | Treat `generic_http` like AWS Polly for loading voices per language, and show the tempo slider. |

Out of scope: changes to cc-tts, MaryTTS, Nuance or Polly behaviour; re-generating existing audio files.

## 3. Current behaviour (for reference)

| Flow | Entry point | Today |
|------|-------------|-------|
| Add audio file | `RestDBService.addAudioFile(inputData, callback, userInfo)` → `deployTtsAudio(id, ttsConfig, cb)` | Mary/Nuance: GET `TextToSpeech.getTtsUrl()` and stream to a temp file. Polly: `AwsPollyTtsService.synthesizeWav()` → temp file. Then `deployAudioFileCommon()` uploads to the OSP. |
| Update audio file | `RestDBService.updateAudioFile()` → `deployTtsAudio()` | Same as add. |
| Preview | `RestController.handleTtsPreview()` (`GET /audioFile/ttsPreview`) | Mary/Nuance: proxy to the TTS URL. Polly: synthesise in WSP and return `audio/wav`. |
| Voice list | `RestController.handleTtsConfig()` (`GET /audioFile/ttsConfig[?ttsLang=]`) | Mary/Nuance: static `TTS_VOICES` config. Polly: `AwsPollyTtsService.getVoices(lang)` → `{aws_polly: V2Voice[]}`, falling back to static config on error. |

TTS parameters (`ttsConfig`, validated by `RequestValidator.isTtsObjectValid`): `ttsText`, `ttsVoice`, `ttsLang` (`tts.Lang` number), `ttsTempo` (−100..100 %), `ttsPitch` (−100..100 %).

The system check is currently a string constant `"aws_polly"`, copied into `RestDBService`, `RestController`, `TextToSpeech`, `TTSConverter` and `cc-web`.

## 4. Design

### 4.1 Common TTS service interface (WSP)

Introduce a small interface so `RestDBService` and `RestController` do not grow another `if (system === …)` branch per engine:

```ts
// src/services/tts/DirectTtsService.ts
export interface IDirectTtsService {
    synthesizeWav(ttsParams: TtsParams): Promise<Buffer>;
    getVoices(ttsLang: tts.Lang): Promise<tts.V2Voice[]>;
}

export function getDirectTtsService(system: tts.System, services: DirectTtsServices): IDirectTtsService | null;
```

- `AwsPollyTtsService` already matches this shape; it only needs `implements IDirectTtsService`.
- New `GenericHttpTtsService implements IDirectTtsService` (§4.2).
- `getDirectTtsService` returns the Polly or generic service, or `null` for Mary/Nuance (which keep the existing URL-proxy path).
- `RestDBService.deployTtsAudio`: replace the `isAwsPolly` branch with "if a direct service exists, use it". Rename `deployAwsPollyTtsAudio` to `deploySynthesizedTtsAudio(fileName, tempFileName, ttsConfig, service, callback)`; the body stays the same.
- `RestController.handleTtsPreview` / `handleTtsConfig`: same change. Rename `handleAwsPollyTtsPreview` to `handleDirectTtsPreview`.
- Replace every `"aws_polly"` string constant with `tts.System.AWS_POLLY`. Add `tts.System.GENERIC_HTTP` to `TTSConverter.hasValidSystems`; better, check against `Object.values(tts.System)` so new systems are picked up automatically. While there, fix `hasValidSystems`, which returns `undefined` instead of `true` on success.

Both services are created once in the constructors (as Polly is today) with only the config slice they need (`Pick<IConfig, …>`), so they are easy to unit test.

### 4.2 `GenericHttpTtsService`

File: `src/services/tts/GenericHttpTtsService.ts` (Polly can move to `src/services/tts/` in the same change).

```ts
type IGenericTtsConfig = Pick<IConfig,
    "ttsUrl" | "genericTtsApiKey" | "genericTtsOutputProfile" | "genericTtsSampleRate" |
    "genericTtsVoicesCacheSeconds" | "ttsReqTimeoutMs">;

export class GenericHttpTtsService implements IDirectTtsService {
    constructor(private config: IGenericTtsConfig, private http: AxiosInstance = axios.create()) {}
    synthesizeWav(ttsParams: TtsParams): Promise<Buffer>;
    getVoices(ttsLang: tts.Lang): Promise<tts.V2Voice[]>;
}
```

**Synthesise:** `POST {ttsUrl}/v1/synthesize`

| WSP `ttsParams` | cc-tts request field | Mapping |
|-----------------|----------------------|---------|
| `ttsText` | `text` | As is (the UI already limits it to 1,000 chars, matching cc-tts `MAX_TEXT_LENGTH`). |
| `ttsLang` | `lang` | The `tts.Lang` number as is (cc-tts accepts `1`/`2`/`3`). |
| `ttsVoice` | `voice` | Voice id string as is; `"1"`/`"2"` (gender) converted to the integer. |
| `ttsTempo` | `speed` | −100..0 → `1 + tempo/200` (0.5..1.0); 0..100 → `1 + tempo/100` (1.0..2.0). Rounded to 2 decimals. |
| `ttsPitch` | — | Ignored (Piper has no pitch control; the UI only shows pitch for Mary). |
| — | `format` | `"wav"` |
| — | `encoding` | `"pcm16"` (from the output profile, §4.2.1) |
| — | `sampleRate` | `genericTtsSampleRate` (default `8000`, same as `AWS_POLLY_SAMPLE_RATE`) |

- Headers: `x-api-key: <genericTtsApiKey>`, `Content-Type: application/json`, `Accept: audio/wav`.
- Axios options: `responseType: "arraybuffer"`, `timeout: ttsReqTimeoutMs`, `maxContentLength` 16 MiB, `validateStatus: () => true` (status handled explicitly).
- Success: status 200 with `Content-Type` starting `audio/wav` → normalise to the Polly format (§4.2.1) → return `Buffer`. Anything else is an error (§4.4).

#### 4.2.1 Output format: identical to `AwsPollyTtsService`

The audio sent to the OSP/broker must be byte-for-byte the same *format* as the Polly path: a canonical 44-byte WAV header (`RIFF`/`WAVE`, `fmt ` chunk of 16 bytes, PCM format tag 1, mono, 16-bit little-endian, `byteRate = sampleRate × 2`, `blockAlign = 2`) followed by one `data` chunk.

To guarantee this regardless of how cc-tts (ffmpeg) writes its header (for example an extra `LIST` chunk), WSP does not pass the cc-tts body through. It:

1. parses the response with a new `readPcm16Wav(buffer)` that walks the RIFF chunks and checks format tag 1, 1 channel, 16 bits and `sampleRate === genericTtsSampleRate`; any mismatch → `upstream` error;
2. takes the PCM bytes of the `data` chunk;
3. re-wraps them with the existing `wrapPcmAsWav(pcm, sampleRate)` — the same function Polly uses.

`wrapPcmAsWav` and `getAudioBuffer` move from `utils/PollyAudio.ts` to a shared `utils/WavAudio.ts` (with `readPcm16Wav`); Polly's import is updated, its behaviour unchanged.

**Output profiles (placeholder for G.722):** `genericTtsOutputProfile` selects what WSP asks cc-tts for and how it checks the result.

| Profile | Request to cc-tts | WSP output | Status |
|---------|-------------------|------------|--------|
| `telephony_pcm16` (default) | `format: wav`, `encoding: pcm16`, `sampleRate: genericTtsSampleRate` (8000 or 16000) | Polly-identical WAV, §4.2.1 | v1 |
| `g722` | To be defined | Format suited to German G.722 legs | **Reserved.** Depends on the media server's recent G.722 changes and on cc-tts ADR-002 (G.722 encoding deferred). Until implemented, selecting it logs a configuration error at startup and synthesis returns 503. |

The profile is a small table in `GenericHttpTtsService` (request fields + validator), so adding `g722` later is one new entry, not new branches.

**Voices:** `GET {ttsUrl}/v1/voices?lang=<tts.Lang number>` with the same API key header.
- Response must be an array of `{code, voice, gender}` with `gender` ∈ {male, female}; invalid entries are dropped and logged.
- Cached per language for `genericTtsVoicesCacheSeconds` (same pattern as `AwsPollyTtsService`).
- Sorted by `voice` (cc-tts already sorts; keep it deterministic anyway).

**URL building:** `new URL("/v1/synthesize", ttsUrl)`; `ttsUrl` comes from config only (no user-controlled URLs).

### 4.3 Configuration (WSP `config.ts`)

| Config key | Env var | Default | Notes |
|------------|---------|---------|-------|
| `ttsSystem` | `TTS_SYSTEM` | `mary` | Set to `generic_http` to use cc-tts. |
| `ttsUrl` | `TEXT_TO_SPEECH_URL` | `http://localhost:59125` | **Reused**: HTTP base URL of the cc-tts load balancer on the internal network (e.g. `http://api-lb:8080` in development), or the product nginx's internal HTTP listener in production (no path). Never an individual API instance. |
| `genericTtsApiKey` | `GENERIC_TTS_API_KEY` | `null` | **New.** One of the cc-tts `API_KEYS`. Secret: never logged. |
| `genericTtsOutputProfile` | `GENERIC_TTS_OUTPUT_PROFILE` | `telephony_pcm16` | **New.** §4.2.1; `g722` is reserved. |
| `genericTtsSampleRate` | `GENERIC_TTS_SAMPLE_RATE` | `8000` | **New.** `8000` or `16000` for `telephony_pcm16` (same values as `AWS_POLLY_SAMPLE_RATE`). |
| `genericTtsVoicesCacheSeconds` | `GENERIC_TTS_VOICES_CACHE_SECONDS` | `900` | **New.** |
| `ttsReqTimeoutMs` | `TTS_REQ_TIMEOUT_MS` | `60000` | Reused. Should be above cc-tts `SYNC_WAIT_TIMEOUT_MS` (30 s by default). |

- Add the four new keys to `IConfig` next to the `awsPolly*` keys. WSP uses HTTP on the trusted internal network; no CA-file setting or dedicated HTTPS agent is required.
- Startup check (in the service constructor, not a crash): if `ttsSystem === generic_http` and `genericTtsApiKey` is empty, the profile is unknown or reserved, or the sample rate is not valid for the profile, log an error once. Synthesis and voice calls then fail with 503 `TTS_AUDIO_CONVERSION_UNAVAILABLE` and do not call cc-tts. WSP must not fail to start because of TTS config.
- `TTS_VOICES` (static config) keeps working as the fallback voice list, keyed `generic_http`.

### 4.4 Error mapping

`GenericHttpTtsService` throws a typed `GenericTtsError { kind: "invalid_request" | "unavailable" | "upstream"; status?: number }`. The message never contains the API key or the text.

| cc-tts response | `kind` | Preview (`RestController`) | Add/update audio file (`RestDBService`) |
|-----------------|--------|----------------------------|------------------------------------------|
| 400, 413, 422 (`voice_unavailable`, `unsupported_language`, `text_too_long`) | `invalid_request` | 400 with cc-tts's `message` | 400 with cc-tts's `message` (today Polly's voice error becomes 503; returning 400 tells the user to fix the input) |
| 401 | `upstream` | 502 | 503 `TTS_AUDIO_CONVERSION_UNAVAILABLE`; logged as a configuration error |
| 429, 503, 504 (`queue_full`, `rate_limited`, `unavailable`, `queue_timeout`) | `unavailable` | 503 | 503 `TTS_AUDIO_CONVERSION_UNAVAILABLE` |
| 5xx, timeout, network error, WAV not matching the profile (§4.2.1) | `upstream` | 502 | 503 `TTS_AUDIO_CONVERSION_UNAVAILABLE` |

Voice list errors keep the Polly behaviour: log, count, and return the static `TTS_VOICES` fallback.

For add, the existing rollback stays: if deployment fails, `addAudioFile` deletes the new DB row.

### 4.5 Metrics and logging (WSP)

- Extend the existing `cc_tts` metrics pool in `RestController` (and share it with `RestDBService` by moving it to `src/services/tts/ttsMetrics.ts`):
    - `cc_tts_failure_count{type, operation, kind}` counter;
    - `cc_tts_request_seconds{type, operation, outcome}` histogram, with duration measured in seconds.
- Both metrics cover AWS Polly and generic HTTP TTS: `type` is exactly `aws_polly` or `generic_tts` (the latter maps from `tts.System.GENERIC_HTTP`, whose config value remains `generic_http`). `operation` is `synthesize` or `voices`; `outcome` is `success` or `failure`; `kind` uses the bounded categories in §4.4, mapping Polly failures to the same categories.
- Record one duration observation per uncached service operation, including failures and rejected configuration; increment the failure counter once when that operation fails. A failed voice lookup counts even when the caller returns static fallback voices. Voice-cache hits and subsequent audio deployment to the OSP are excluded. Instrument at the shared service boundary so preview and add/update callers do not double-count.
- Logging follows the existing `LogAudioFile` flag. Log the system, language, voice, text length, status and duration; never the text, the API key or full request bodies.

### 4.6 cc-web

- `tts-config.service.ts`: replace the `AWS_POLLY_SYSTEM` check with a set of "voices per language" systems: `tts.System.AWS_POLLY` and `tts.System.GENERIC_HTTP`. The `?ttsLang=` query and the per-language cache then apply to both.
- `audio-file.component.ts`: rename `isAwsPolly()` to `usesDynamicVoices()` (true for both systems) for voice loading, `ttsAvailable()` and voice normalisation (`normalizePollyVoiceSelection` → `normalizeDynamicVoiceSelection`).
- `text-to-speech.component`: replace the `isAwsPolly` input with `showTempo`. Tempo is shown for Mary, Nuance and generic HTTP, and hidden for Polly as today. Pitch stays Mary-only.
- Use `tts.System.*` enum values instead of string casts.

## 5. Security

- The API key comes from the environment only; it is never logged, returned to the browser or included in errors and metrics.
- The cc-tts URL comes from config only (no SSRF). WSP calls the cc-tts load balancer over HTTP on the trusted internal network. HTTPS is terminated by nginx in cc-web and web-proxy, not by WSP. The load balancer's HTTP listener must remain internal-only; the API key is still required and travels only over this trusted network.
- Response size is capped (`maxContentLength`) and the body must be a WAV before it is written to disk or sent to the OSP.
- Existing request validation (`isTtsObjectValid`) stays in front of every call.

## 6. Tests (WSP: Jest; cc-web: Karma/Jasmine)

| Area | Tests |
|------|-------|
| `GenericHttpTtsService` (mocked axios instance) | Request URL, headers and body for each mapping in §4.2, including the tempo table at −100/−50/0/50/100 and gender voice values; every row of §4.4; timeout; voice cache hit, expiry and per-language separation; invalid voice entries dropped; missing API key or reserved `g722` profile → no HTTP call; configured internal HTTP URL used without an HTTPS agent; API key and text never appear in logged output or error messages. |
| Output format (§4.2.1) | For the same PCM, the generic output equals `wrapPcmAsWav(pcm, rate)` byte for byte (the Polly format); a cc-tts WAV with an extra `LIST` chunk is normalised to the 44-byte header; wrong format tag, channels, bit depth or sample rate → `upstream` error; `readPcm16Wav` handles odd chunk sizes and truncated input safely. |
| Request contract | The built synthesise body validates against the cc-tts `SynthesisRequest` schema (vendored copy of `openapi.yaml`, updated with cc-tts releases). |
| `getDirectTtsService` | Returns Polly, generic or `null` per system. |
| Metrics (§4.5) | Both providers emit `cc_tts_failure_count` and `cc_tts_request_seconds` with the correct `type`; success records only duration, failure records duration and one failure increment; voice fallback still counts the failure; cache hits emit neither; preview and add/update do not double-count; duration is in seconds and labels contain no secrets or text. |
| `RestDBService.deployTtsAudio` / `addAudioFile` | Generic path writes the temp file and calls `deployAudioFileCommon`; `invalid_request` → 400 and the DB row is rolled back; `unavailable` → 503 and rollback; temp file always removed. |
| `RestController` | Preview returns `audio/wav` or the mapped status; `ttsConfig` returns `{generic_http: voices}` and falls back to static config on error; `ttsLang` required for generic. |
| `TTSConverter` / `TextToSpeech` | `generic_http` accepted as a system key; `getTtsUrl` returns `null` for `generic_http`. |
| Existing Polly tests | Still pass after the refactor and the move of `wrapPcmAsWav`/`getAudioBuffer` to `utils/WavAudio.ts` (no behaviour change). |
| cc-web | Voices loaded per language for `generic_http`; tempo slider shown; pitch hidden; Polly unchanged. |
| Manual / integration | WSP against a local cc-tts Compose stack: add, update and preview a German announcement; the deployed file plays on the OSP at 8 kHz. |

## 7. Rollout

1. Publish `@telsis/cc-web-common` 4.9.0 with `GENERIC_HTTP`; bump it in WSP and cc-web.
2. Release WSP and cc-web (the default `TTS_SYSTEM` is unchanged, so nothing changes until a site opts in).
3. Per site: deploy cc-tts, issue an API key, set `TTS_SYSTEM=generic_http`, `TEXT_TO_SPEECH_URL` (internal address of the cc-tts load balancer `api-lb`) and `GENERIC_TTS_API_KEY`; set `GENERIC_TTS_SAMPLE_RATE` only if the site uses something other than 8 kHz (as for Polly).
4. Existing TTS audio files are not regenerated. If a site switches engines, editing an old file whose voice no longer exists returns a 400 asking the user to pick an available voice (same as Polly today).

## 8. Acceptance criteria

- With `TTS_SYSTEM=generic_http`, a user can list German voices, preview, add and update a TTS audio file, and the OSP plays it.
- The deployed file has the same WAV format as a Polly-generated file at the same sample rate.
- With any other `TTS_SYSTEM`, behaviour is unchanged (existing tests pass).
- No API key or synthesis text appears in logs, metrics or responses.
- New code has unit test coverage ≥ 90 %, and lint passes.

## 9. Decisions and open questions

**Decided**
- System name: `tts.System.GENERIC_HTTP = "generic_http"`.
- Output: same WAV format as `AwsPollyTtsService` (PCM16 LE mono, canonical 44-byte header, 8 kHz by default), enforced by re-wrapping in WSP (§4.2.1).
- WSP calls the cc-tts load balancer (`api-lb` or the product nginx's internal listener) over HTTP on the trusted internal network; it does not need its own load balancing across cc-tts API instances. HTTPS termination belongs to nginx in cc-web and web-proxy.

**Open**
1. `g722` output profile: format and container to be defined once the media server's G.722 changes are confirmed (linked to cc-tts SPEC §13 q1).

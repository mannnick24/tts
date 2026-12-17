import { AudioExpectation, TestRequest } from "./cases.js";
import { WavFormatError, isOggOpus, parseWav, pcm16Rms } from "./wav.js";

export type Outcome = "ok" | "backpressure" | "unexpectedStatus" | "invalidResponse" | "transportError";

export interface HttpResult {
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    readonly body: Uint8Array;
}

export interface ValidationResult {
    readonly outcome: Outcome;
    readonly problems: readonly string[];
    readonly audioSeconds?: number;
}

export interface ValidationOptions {
    /** Decode and check the audio itself, not just status and content type. */
    readonly deep: boolean;
    readonly acceptBackpressure: boolean;
}

const BACKPRESSURE_CODES: Readonly<Record<number, readonly string[]>> = {
    429: ["queue_full", "rate_limited"],
    503: ["queue_timeout", "unavailable"],
};
const WAV_FORMAT_TAGS = { pcm16: 1, mulaw: 7, alaw: 6 } as const;
const WAV_BITS = { pcm16: 16, mulaw: 8, alaw: 8 } as const;
const NATIVE_RATES = [16000, 22050] as const;
const CANONICAL_HEADER_BYTES = 44;
const MIN_SPEECH_RMS = 50;
// Very loose speech-rate bounds (characters per second) to catch empty or runaway audio.
const MAX_CHARS_PER_SECOND = 40;
const MIN_CHARS_PER_SECOND = 3;
const DURATION_SLACK_SECONDS = 3;

export function validateResponse(request: TestRequest, result: HttpResult, options: ValidationOptions): ValidationResult {
    if (request.expect.statuses.includes(result.status)) {
        if (result.status === 200) {
            return withOutcome(checkAudio(request.expect.audio, result, options.deep));
        }
        return withOutcome({ problems: checkErrorBody(result, request.expect.errorCode) });
    }
    if (options.acceptBackpressure && isBackpressure(result)) {
        const problems = result.headers.get("retry-after") ? [] : [`${result.status} without Retry-After`];
        return { outcome: problems.length > 0 ? "invalidResponse" : "backpressure", problems };
    }
    const code = readErrorCode(result);
    return {
        outcome: "unexpectedStatus",
        problems: [`expected ${request.expect.statuses.join("/")} got ${result.status}${code ? ` (${code})` : ""}`],
    };
}

function withOutcome(check: { problems: string[]; audioSeconds?: number }): ValidationResult {
    return { outcome: check.problems.length > 0 ? "invalidResponse" : "ok", ...check };
}

function isBackpressure(result: HttpResult): boolean {
    const codes = BACKPRESSURE_CODES[result.status];
    if (!codes) {
        return false;
    }
    const code = readErrorCode(result);
    return code !== undefined && codes.includes(code);
}

function checkErrorBody(result: HttpResult, expectedCode: string | undefined): string[] {
    const problems: string[] = [];
    const parsed = parseJson(result.body);
    if (!isRecord(parsed) || typeof parsed.error !== "string" || typeof parsed.message !== "string") {
        return ["error body is not {error, message} JSON"];
    }
    if (expectedCode && parsed.error !== expectedCode) {
        problems.push(`expected error '${expectedCode}' got '${parsed.error}'`);
    }
    if (!result.headers.get("x-request-id")) {
        problems.push("missing X-Request-Id");
    }
    return problems;
}

function checkAudio(expect: AudioExpectation | undefined, result: HttpResult, deep: boolean):
    { problems: string[]; audioSeconds?: number } {
    if (!expect) {
        return { problems: ["200 returned for a request that should fail"] };
    }
    const contentType = result.headers.get("content-type") ?? "";
    if (!contentType.startsWith(`audio/${expect.format}`)) {
        return { problems: [`content-type '${contentType}' is not audio/${expect.format}`] };
    }
    if (result.body.length === 0) {
        return { problems: ["empty audio body"] };
    }
    if (!deep) {
        return { problems: [] };
    }
    if (expect.format === "ogg") {
        return { problems: isOggOpus(result.body) ? [] : ["body is not Ogg/Opus"] };
    }
    return checkWav(expect, result);
}

function checkWav(expect: AudioExpectation, result: HttpResult): { problems: string[]; audioSeconds?: number } {
    let info;
    try {
        info = parseWav(result.body);
    } catch (err) {
        return { problems: [`invalid WAV: ${err instanceof WavFormatError ? err.message : String(err)}`] };
    }
    const problems: string[] = [];
    const expectedTag = WAV_FORMAT_TAGS[expect.encoding];
    const expectedBits = WAV_BITS[expect.encoding];
    if (info.formatTag !== expectedTag) problems.push(`format tag ${info.formatTag}, expected ${expectedTag}`);
    if (info.channels !== 1) problems.push(`${info.channels} channels, expected mono`);
    if (info.bitsPerSample !== expectedBits) problems.push(`${info.bitsPerSample} bits, expected ${expectedBits}`);
    if (expect.sampleRate !== undefined && info.sampleRate !== expect.sampleRate) {
        problems.push(`sample rate ${info.sampleRate}, expected ${expect.sampleRate}`);
    }
    if (expect.sampleRate === undefined && !(NATIVE_RATES as readonly number[]).includes(info.sampleRate)) {
        problems.push(`sample rate ${info.sampleRate} is not a voice native rate`);
    }
    if (info.byteRate !== info.sampleRate * info.channels * (info.bitsPerSample / 8)) {
        problems.push(`byteRate ${info.byteRate} inconsistent with format`);
    }
    if (info.dataOffset !== CANONICAL_HEADER_BYTES) {
        problems.push(`non-canonical header (${info.chunkIds.join(",")}), audio starts at byte ${info.dataOffset}`);
    }
    if (info.dataLength === 0) problems.push("no audio samples");
    problems.push(...checkHeaders(expect, result, info.sampleRate));

    const audioSeconds = info.byteRate > 0 ? info.dataLength / info.byteRate : 0;
    problems.push(...checkDuration(expect, audioSeconds));
    if (expect.encoding === "pcm16" && info.dataLength > 0 && pcm16Rms(result.body, info) < MIN_SPEECH_RMS) {
        problems.push("audio is silent");
    }
    return { problems, audioSeconds };
}

function checkHeaders(expect: AudioExpectation, result: HttpResult, sampleRate: number): string[] {
    const problems: string[] = [];
    const voice = result.headers.get("x-tts-voice");
    if (!voice) problems.push("missing X-TTS-Voice");
    if (voice && expect.voice && voice.toLowerCase() !== expect.voice.toLowerCase()) {
        problems.push(`X-TTS-Voice '${voice}', expected '${expect.voice}'`);
    }
    if (result.headers.get("x-tts-sample-rate") !== String(sampleRate)) {
        problems.push(`X-TTS-Sample-Rate '${result.headers.get("x-tts-sample-rate")}' does not match WAV ${sampleRate}`);
    }
    if (result.headers.get("x-tts-encoding") !== expect.encoding) {
        problems.push(`X-TTS-Encoding '${result.headers.get("x-tts-encoding")}', expected '${expect.encoding}'`);
    }
    return problems;
}

function checkDuration(expect: AudioExpectation, seconds: number): string[] {
    const min = expect.textLength / (MAX_CHARS_PER_SECOND * expect.speed);
    const max = expect.textLength / (MIN_CHARS_PER_SECOND * expect.speed) + DURATION_SLACK_SECONDS;
    if (seconds < min || seconds > max) {
        return [`audio ${seconds.toFixed(2)}s implausible for ${expect.textLength} chars (expected ${min.toFixed(2)}-${max.toFixed(2)}s)`];
    }
    return [];
}

function readErrorCode(result: HttpResult): string | undefined {
    const parsed = parseJson(result.body);
    return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : undefined;
}

function parseJson(body: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder().decode(body));
    } catch {
        return undefined;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

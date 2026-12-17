import { LoadTestConfig, Stage } from "./config.js";
import { TestRequest, buildRequest } from "./cases.js";
import { Random } from "./random.js";
import { RequestRecord } from "./stats.js";
import { HttpResult, validateResponse } from "./validate.js";

export interface RunState {
    readonly elapsedSec: number;
    readonly targetRps: number;
    readonly sent: number;
    readonly inFlight: number;
    /** Requests not sent because maxInFlight was reached (the client, not the server, was the limit). */
    readonly dropped: number;
}

export interface RunSink {
    onResult(record: RequestRecord, request: TestRequest, result: HttpResult | undefined): void;
    onTick(state: RunState): Promise<void>;
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface RunOptions {
    readonly config: LoadTestConfig;
    readonly voices: readonly string[];
    readonly apiKey: string;
    readonly random: Random;
    readonly sink: RunSink;
    readonly stopSignal?: AbortSignal;
    readonly fetcher?: Fetcher;
    readonly now?: () => number;
}

const TICK_MS = 20;

/** Rate at `elapsedSec` from the stage list, or null once all stages are over. */
export function targetRpsAt(stages: readonly Stage[], elapsedSec: number): number | null {
    let stageStart = 0;
    for (const stage of stages) {
        const stageEnd = stageStart + stage.durationSec;
        if (elapsedSec < stageEnd) {
            const fraction = (elapsedSec - stageStart) / stage.durationSec;
            const end = stage.rampToRps ?? stage.rps;
            return stage.rps + (end - stage.rps) * fraction;
        }
        stageStart = stageEnd;
    }
    return null;
}

/** Open-loop load: requests start at the target rate regardless of how fast earlier ones finish. */
export async function runLoad(options: RunOptions): Promise<RunState> {
    const { config, sink } = options;
    const now = options.now ?? (() => performance.now());
    const fetcher = options.fetcher ?? fetch;
    const url = new URL("/v1/synthesize", config.baseUrl).toString();
    const inFlight = new Set<Promise<void>>();
    const startedAt = now();
    let last = startedAt;
    let due = 0;
    let sent = 0;
    let dropped = 0;
    let targetRps = 0;
    let nextReportAt = startedAt + config.reportIntervalSec * 1000;
    let reporting: Promise<void> = Promise.resolve();
    const state = (): RunState => ({ elapsedSec: (now() - startedAt) / 1000, targetRps, sent, inFlight: inFlight.size, dropped });

    while (!options.stopSignal?.aborted) {
        const t = now();
        const rps = targetRpsAt(config.stages, (t - startedAt) / 1000);
        if (rps === null) {
            break;
        }
        targetRps = rps;
        due += rps * (t - last) / 1000;
        last = t;
        while (due >= 1) {
            due -= 1;
            if (inFlight.size >= config.maxInFlight) {
                dropped++;
                continue;
            }
            sent++;
            const task = sendAndRecord(options, fetcher, url, sent, now).finally(() => inFlight.delete(task));
            inFlight.add(task);
        }
        if (t >= nextReportAt) {
            nextReportAt += config.reportIntervalSec * 1000;
            const snapshot = state();
            // Not awaited: a slow metrics scrape must not pause request scheduling.
            reporting = reporting.then(() => sink.onTick(snapshot));
        }
        await sleep(TICK_MS);
    }
    await Promise.allSettled([...inFlight]);
    await reporting;
    return state();
}

async function sendAndRecord(options: RunOptions, fetcher: Fetcher, url: string, seq: number,
                             now: () => number): Promise<void> {
    const { config, random } = options;
    const request = buildRequest({ random, config, voices: options.voices });
    const deep = random() < config.validateSampleRate;
    const startedAtMs = Date.now();
    const started = now();
    let result: HttpResult | undefined;
    let record: RequestRecord;
    try {
        result = await send(fetcher, url, request, options.apiKey, config.timeoutMs);
        const latencyMs = now() - started;
        const validation = validateResponse(request, result, { deep, acceptBackpressure: config.acceptBackpressure });
        record = {
            seq, startedAtMs, category: request.category, caseName: request.caseName, status: result.status,
            outcome: validation.outcome, latencyMs, bytes: result.body.length, textLength: request.textLength,
            deepValidated: deep && result.status === 200, audioSeconds: validation.audioSeconds,
            problems: validation.problems,
        };
    } catch (err) {
        record = {
            seq, startedAtMs, category: request.category, caseName: request.caseName, status: null,
            outcome: "transportError", latencyMs: now() - started, bytes: 0, textLength: request.textLength,
            deepValidated: false, problems: [describeTransportError(err, config.timeoutMs)],
        };
    }
    options.sink.onResult(record, request, result);
}

async function send(fetcher: Fetcher, url: string, request: TestRequest, apiKey: string,
                    timeoutMs: number): Promise<HttpResult> {
    const headers: Record<string, string> = { "content-type": request.contentType };
    if (request.includeApiKey) {
        headers["x-api-key"] = apiKey;
    }
    const response = await fetcher(url, {
        method: "POST",
        headers,
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs),
    });
    const body = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, body };
}

function describeTransportError(err: unknown, timeoutMs: number): string {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        return `timeout after ${timeoutMs}ms`;
    }
    const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return `${err instanceof Error ? err.message : String(err)}${cause}`;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

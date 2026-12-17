import { readFile } from "node:fs/promises";

export type Category = "valid" | "empty" | "tooLong" | "invalid" | "edge";
export type Format = "wav" | "ogg";
export type Encoding = "pcm16" | "mulaw" | "alaw";

export interface OutputOption {
    readonly format: Format;
    readonly encoding?: Encoding;
    readonly sampleRate?: number;
    readonly weight: number;
}

export interface Stage {
    readonly durationSec: number;
    readonly rps: number;
    /** Linear ramp from `rps` to this value over the stage. */
    readonly rampToRps?: number;
}

export interface MetricsTarget {
    readonly name: string;
    readonly url: string;
}

export interface MetricsConfig {
    readonly targets: readonly MetricsTarget[];
    readonly gauges: readonly string[];
    readonly counters: readonly string[];
    readonly histograms: readonly string[];
    readonly timeoutMs: number;
}

export interface LoadTestConfig {
    readonly baseUrl: string;
    readonly lang: string;
    /** Voice ids to rotate through; fetched from /v1/voices when empty. */
    readonly voices: readonly string[];
    readonly textLength: { readonly min: number; readonly max: number };
    /** Must match the server's MAX_TEXT_LENGTH so too-long cases are exactly over the limit. */
    readonly maxTextLength: number;
    readonly tooLongExtra: number;
    readonly mix: Readonly<Record<Category, number>>;
    readonly outputs: readonly OutputOption[];
    readonly speeds: readonly number[];
    /** Weight overrides per invalid case name (see cases.ts). */
    readonly invalidCases: Readonly<Record<string, number>>;
    readonly stages: readonly Stage[];
    readonly maxInFlight: number;
    readonly timeoutMs: number;
    /** Fraction of 200 responses whose audio is fully decoded and checked. */
    readonly validateSampleRate: number;
    /** Count 429/503 back-pressure answers as expected rather than as failures. */
    readonly acceptBackpressure: boolean;
    readonly reportIntervalSec: number;
    readonly seed: number;
    readonly outDir: string;
    readonly saveSamples: { readonly max: number };
    readonly metrics: MetricsConfig;
    readonly thresholds: { readonly maxFailureRate: number; readonly maxP95Ms?: number };
}

export const DEFAULT_CONFIG: LoadTestConfig = {
    baseUrl: "http://localhost:8080",
    lang: "de_de",
    voices: [],
    textLength: { min: 20, max: 300 },
    maxTextLength: 1000,
    tooLongExtra: 200,
    mix: { valid: 80, empty: 5, tooLong: 5, invalid: 7, edge: 3 },
    outputs: [
        { format: "wav", encoding: "pcm16", sampleRate: 8000, weight: 5 },
        { format: "wav", encoding: "pcm16", sampleRate: 16000, weight: 2 },
        { format: "wav", encoding: "alaw", weight: 2 },
        { format: "wav", encoding: "mulaw", weight: 1 },
        { format: "ogg", weight: 1 },
    ],
    speeds: [1],
    invalidCases: {},
    stages: [{ durationSec: 60, rps: 2 }],
    maxInFlight: 50,
    timeoutMs: 40000,
    validateSampleRate: 0.2,
    acceptBackpressure: true,
    reportIntervalSec: 10,
    seed: 1,
    outDir: "loadtest-results",
    saveSamples: { max: 10 },
    metrics: {
        targets: [],
        gauges: ["cc_tts_api_pending_requests", "cc_tts_queue_jobs", "cc_tts_queue_live_workers", "cc_tts_piper_busy_slots"],
        counters: ["cc_tts_queue_rejected_total", "cc_tts_queue_requeued_total", "cc_tts_api_callbacks_total"],
        histograms: ["cc_tts_piper_request_seconds", "cc_tts_api_sync_wait_seconds", "http_request_duration_seconds"],
        timeoutMs: 5000,
    },
    thresholds: { maxFailureRate: 0 },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type ConfigOverrides = DeepPartial<LoadTestConfig>;

export async function loadConfig(path: string | undefined, overrides: ConfigOverrides): Promise<LoadTestConfig> {
    const fromFile = path ? (JSON.parse(await readFile(path, "utf8")) as ConfigOverrides) : {};
    const config = mergeConfig(mergeConfig(DEFAULT_CONFIG, fromFile), overrides);
    validateConfig(config);
    return config;
}

export function mergeConfig(base: LoadTestConfig, overrides: ConfigOverrides): LoadTestConfig {
    return deepMerge(base, overrides) as LoadTestConfig;
}

function deepMerge(base: unknown, overrides: unknown): unknown {
    if (!isPlainObject(base) || !isPlainObject(overrides)) {
        return overrides === undefined ? base : overrides;
    }
    const result: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overrides)) {
        result[key] = deepMerge(base[key], value);
    }
    return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateConfig(config: LoadTestConfig): void {
    const problems: string[] = [];
    const { min, max } = config.textLength;
    if (!Number.isInteger(min) || min < 1) problems.push("textLength.min must be an integer >= 1");
    if (!Number.isInteger(max) || max < min) problems.push("textLength.max must be an integer >= textLength.min");
    if (max > config.maxTextLength) problems.push("textLength.max must not exceed maxTextLength (valid text only)");
    if (config.tooLongExtra < 1) problems.push("tooLongExtra must be >= 1");
    if (Object.values(config.mix).some((w) => w < 0) || sum(Object.values(config.mix)) <= 0) {
        problems.push("mix weights must be >= 0 and not all zero");
    }
    if (config.outputs.length === 0 || sum(config.outputs.map((o) => o.weight)) <= 0) {
        problems.push("outputs must contain at least one option with a positive weight");
    }
    if (config.speeds.some((s) => s < 0.5 || s > 2)) problems.push("speeds must be between 0.5 and 2.0");
    if (config.stages.length === 0) problems.push("stages must not be empty");
    if (config.stages.some((s) => s.durationSec <= 0 || s.rps < 0 || (s.rampToRps ?? 0) < 0)) {
        problems.push("stages need durationSec > 0 and rps >= 0");
    }
    if (config.maxInFlight < 1) problems.push("maxInFlight must be >= 1");
    if (config.timeoutMs < 1) problems.push("timeoutMs must be >= 1");
    if (config.validateSampleRate < 0 || config.validateSampleRate > 1) problems.push("validateSampleRate must be 0..1");
    if (config.reportIntervalSec < 1) problems.push("reportIntervalSec must be >= 1");
    try {
        new URL(config.baseUrl);
    } catch {
        problems.push("baseUrl must be a valid URL");
    }
    if (problems.length > 0) {
        throw new Error("Invalid load test config:\n - " + problems.join("\n - "));
    }
}

function sum(values: readonly number[]): number {
    return values.reduce((a, b) => a + b, 0);
}

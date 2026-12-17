import { createWriteStream, WriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LoadTestConfig } from "./config.js";
import { TestRequest } from "./cases.js";
import { MetricsScraper, MetricsSnapshot } from "./prometheus.js";
import { RunState } from "./runner.js";
import { RequestRecord, StatsCollector, StatsSnapshot, failureCount } from "./stats.js";
import { HttpResult } from "./validate.js";

export interface Summary {
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly durationSec: number;
    readonly sent: number;
    readonly dropped: number;
    readonly totals: StatsSnapshot;
    readonly failureRate: number;
    readonly passed: boolean;
    readonly reasons: readonly string[];
}

const CSV_COLUMNS = [
    "elapsedSec", "targetRps", "sent", "completed", "inFlight", "dropped", "completedRps",
    "ok", "backpressure", "unexpectedStatus", "invalidResponse", "transportError",
    "p50Ms", "p95Ms", "p99Ms", "maxMs",
] as const;

/** Writes per-request results, per-interval timeline (with scraped server metrics) and the final summary. */
export class Reporter {
    private readonly total = new StatsCollector();
    private interval = new StatsCollector();
    private lastTickSec = 0;
    private savedOk = 0;
    private savedBad = 0;
    private readonly pendingSaves = new Set<Promise<void>>();
    private results!: WriteStream;
    private timeline!: WriteStream;
    private timelineCsv!: WriteStream;
    private readonly startedAt = new Date();

    constructor(
        private readonly config: LoadTestConfig,
        private readonly outDir: string,
        private readonly scraper: MetricsScraper,
        private readonly log: (line: string) => void = console.log,
    ) {}

    public async init(): Promise<void> {
        await mkdir(join(this.outDir, "samples"), { recursive: true });
        this.results = createWriteStream(join(this.outDir, "results.jsonl"));
        this.timeline = createWriteStream(join(this.outDir, "timeline.jsonl"));
        this.timelineCsv = createWriteStream(join(this.outDir, "timeline.csv"));
        this.timelineCsv.write(CSV_COLUMNS.join(",") + "\n");
        if (this.scraper.enabled) {
            const baseline = await this.scraper.scrape();
            baseline.errors.forEach((e) => this.log(`metrics scrape failed: ${e}`));
        }
    }

    public onResult(record: RequestRecord, request: TestRequest, result: HttpResult | undefined): void {
        this.total.record(record);
        this.interval.record(record);
        this.results.write(JSON.stringify(record) + "\n");
        const save = this.maybeSaveSample(record, request, result)
            .catch((err: unknown) => this.log(`could not save sample ${record.seq}: ${String(err)}`))
            .finally(() => this.pendingSaves.delete(save));
        this.pendingSaves.add(save);
    }

    public async onTick(state: RunState): Promise<void> {
        const snapshot = this.interval.snapshot();
        this.interval = new StatsCollector();
        const seconds = Math.max(state.elapsedSec - this.lastTickSec, 0.001);
        this.lastTickSec = state.elapsedSec;
        const metrics = this.scraper.enabled ? await this.scraper.scrape() : undefined;

        this.log(formatLine(state, snapshot, seconds, metrics));
        metrics?.errors.forEach((e) => this.log(`  metrics scrape failed: ${e}`));
        this.timeline.write(JSON.stringify({ at: new Date().toISOString(), ...state, interval: snapshot, metrics }) + "\n");
        this.timelineCsv.write(csvRow(state, snapshot, seconds) + "\n");
    }

    public async finish(state: RunState): Promise<Summary> {
        await Promise.all([...this.pendingSaves]);
        await this.onTick(state);
        const totals = this.total.snapshot();
        const failures = failureCount(totals);
        const failureRate = totals.completed > 0 ? failures / totals.completed : 0;
        const reasons: string[] = [];
        if (failureRate > this.config.thresholds.maxFailureRate) {
            reasons.push(`failure rate ${(failureRate * 100).toFixed(2)}% > ${(this.config.thresholds.maxFailureRate * 100).toFixed(2)}%`);
        }
        const p95 = totals.synthesisLatencyMs.p95;
        const maxP95 = this.config.thresholds.maxP95Ms;
        if (maxP95 !== undefined && p95 !== null && p95 > maxP95) {
            reasons.push(`synthesis p95 ${p95.toFixed(0)}ms > ${maxP95}ms`);
        }
        const summary: Summary = {
            startedAt: this.startedAt.toISOString(),
            finishedAt: new Date().toISOString(),
            durationSec: state.elapsedSec,
            sent: state.sent,
            dropped: state.dropped,
            totals,
            failureRate,
            passed: reasons.length === 0,
            reasons,
        };
        await writeFile(join(this.outDir, "summary.json"), JSON.stringify(summary, null, 2));
        await Promise.all([this.results, this.timeline, this.timelineCsv].map(closeStream));
        this.log(formatSummary(summary, this.outDir));
        return summary;
    }

    private async maybeSaveSample(record: RequestRecord, request: TestRequest, result: HttpResult | undefined): Promise<void> {
        if (!result) {
            return;
        }
        const isGood = record.outcome === "ok" && record.deepValidated;
        const isBad = record.outcome === "invalidResponse" || record.outcome === "unexpectedStatus";
        if (isGood && this.savedOk < this.config.saveSamples.max) {
            this.savedOk++;
        } else if (isBad && this.savedBad < this.config.saveSamples.max) {
            this.savedBad++;
        } else {
            return;
        }
        const base = join(this.outDir, "samples", `${record.seq}-${record.caseName}-${record.outcome}`);
        const contentType = result.headers.get("content-type") ?? "";
        const ext = contentType.startsWith("audio/wav") ? "wav" : contentType.startsWith("audio/ogg") ? "ogg" : "body";
        await writeFile(`${base}.${ext}`, result.body);
        await writeFile(`${base}.request.json`, JSON.stringify({ contentType: request.contentType, body: request.body, record }, null, 2));
    }
}

function formatLine(state: RunState, s: StatsSnapshot, seconds: number, metrics: MetricsSnapshot | undefined): string {
    const statuses = Object.entries(s.byStatus).sort().map(([k, v]) => `${k}:${v}`).join(" ") || "-";
    const o = s.byOutcome;
    const l = s.synthesisLatencyMs;
    const parts = [
        `[${state.elapsedSec.toFixed(0).padStart(5)}s]`,
        `target ${state.targetRps.toFixed(1)} rps`,
        `done ${(s.completed / seconds).toFixed(1)} rps`,
        `inflight ${state.inFlight}`,
        state.dropped > 0 ? `dropped ${state.dropped}` : "",
        `| ${statuses}`,
        `| ok ${o.ok} bp ${o.backpressure} unexpected ${o.unexpectedStatus} invalid ${o.invalidResponse} transport ${o.transportError}`,
        `| p50 ${ms(l.p50)} p95 ${ms(l.p95)} p99 ${ms(l.p99)}`,
        metrics ? `| ${formatMetrics(metrics)}` : "",
    ];
    return parts.filter((p) => p !== "").join(" ");
}

function formatMetrics(metrics: MetricsSnapshot): string {
    const gauges = Object.entries(metrics.gauges).map(([k, v]) => `${shortName(k)}=${round(v)}`);
    const histos = Object.entries(metrics.histograms)
        .filter(([, h]) => h.count > 0)
        .map(([k, h]) => `${shortName(k)} p95=${h.p95 === null ? "-" : round(h.p95)}`);
    return [...gauges, ...histos].join(" ") || "no metrics";
}

function shortName(key: string): string {
    return key.replace(/cc_tts_/g, "").replace(/_seconds/g, "");
}

function csvRow(state: RunState, s: StatsSnapshot, seconds: number): string {
    const l = s.synthesisLatencyMs;
    const values: Record<(typeof CSV_COLUMNS)[number], number | null> = {
        elapsedSec: round(state.elapsedSec), targetRps: round(state.targetRps), sent: state.sent,
        completed: s.completed, inFlight: state.inFlight, dropped: state.dropped,
        completedRps: round(s.completed / seconds), ok: s.byOutcome.ok, backpressure: s.byOutcome.backpressure,
        unexpectedStatus: s.byOutcome.unexpectedStatus, invalidResponse: s.byOutcome.invalidResponse,
        transportError: s.byOutcome.transportError, p50Ms: l.p50, p95Ms: l.p95, p99Ms: l.p99, maxMs: l.max,
    };
    return CSV_COLUMNS.map((c) => (values[c] === null ? "" : String(values[c]))).join(",");
}

function formatSummary(summary: Summary, outDir: string): string {
    const t = summary.totals;
    const lines = [
        "",
        `=== ${summary.passed ? "PASSED" : "FAILED"} after ${summary.durationSec.toFixed(0)}s ===`,
        `sent ${summary.sent}, completed ${t.completed}, dropped ${summary.dropped}`,
        `outcomes ${JSON.stringify(t.byOutcome)}`,
        `statuses ${JSON.stringify(t.byStatus)}`,
        `synthesis latency p50 ${ms(t.synthesisLatencyMs.p50)} p95 ${ms(t.synthesisLatencyMs.p95)} p99 ${ms(t.synthesisLatencyMs.p99)} max ${ms(t.synthesisLatencyMs.max)}`,
        `real-time factor p50 ${t.realTimeFactor.p50?.toFixed(3) ?? "-"} p95 ${t.realTimeFactor.p95?.toFixed(3) ?? "-"}`,
        ...summary.reasons.map((r) => `reason: ${r}`),
        ...Object.entries(t.problems).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([p, n]) => `  ${n} x ${p}`),
        `results in ${outDir}`,
    ];
    return lines.join("\n");
}

function ms(value: number | null): string {
    return value === null ? "-" : `${value.toFixed(0)}ms`;
}

function round(value: number): number {
    return Math.round(value * 1000) / 1000;
}

function closeStream(stream: WriteStream): Promise<void> {
    return new Promise((resolve) => stream.end(resolve));
}

import { Category } from "./config.js";
import { Outcome } from "./validate.js";

export interface RequestRecord {
    readonly seq: number;
    readonly startedAtMs: number;
    readonly category: Category;
    readonly caseName: string;
    readonly status: number | null;
    readonly outcome: Outcome;
    readonly latencyMs: number;
    readonly bytes: number;
    readonly textLength: number;
    readonly deepValidated: boolean;
    readonly audioSeconds?: number;
    readonly problems: readonly string[];
}

export interface LatencySummary {
    readonly count: number;
    readonly p50: number | null;
    readonly p95: number | null;
    readonly p99: number | null;
    readonly max: number | null;
}

export interface StatsSnapshot {
    readonly completed: number;
    readonly byStatus: Readonly<Record<string, number>>;
    readonly byOutcome: Readonly<Record<Outcome, number>>;
    readonly byCategory: Readonly<Record<string, number>>;
    /** Latency of successful (200) synthesis only, so error fast-paths don't hide slow synthesis. */
    readonly synthesisLatencyMs: LatencySummary;
    /** Synthesis time divided by audio length, for deep-validated responses. */
    readonly realTimeFactor: LatencySummary;
    readonly problems: Readonly<Record<string, number>>;
}

const MAX_DISTINCT_PROBLEMS = 50;

export class StatsCollector {
    private completed = 0;
    private byStatus: Record<string, number> = {};
    private byOutcome: Record<Outcome, number> = emptyOutcomes();
    private byCategory: Record<string, number> = {};
    private latencies: number[] = [];
    private rtf: number[] = [];
    private problems: Record<string, number> = {};

    public record(record: RequestRecord): void {
        this.completed++;
        increment(this.byStatus, record.status === null ? "none" : String(record.status));
        this.byOutcome[record.outcome]++;
        increment(this.byCategory, record.category);
        if (record.status === 200 && record.outcome === "ok") {
            this.latencies.push(record.latencyMs);
            if (record.audioSeconds && record.audioSeconds > 0) {
                this.rtf.push(record.latencyMs / 1000 / record.audioSeconds);
            }
        }
        for (const problem of record.problems) {
            const key = `${record.caseName}: ${problem.replace(/\d+(\.\d+)?/g, "#")}`;
            if (key in this.problems || Object.keys(this.problems).length < MAX_DISTINCT_PROBLEMS) {
                increment(this.problems, key);
            }
        }
    }

    public snapshot(): StatsSnapshot {
        return {
            completed: this.completed,
            byStatus: { ...this.byStatus },
            byOutcome: { ...this.byOutcome },
            byCategory: { ...this.byCategory },
            synthesisLatencyMs: summarise(this.latencies),
            realTimeFactor: summarise(this.rtf),
            problems: { ...this.problems },
        };
    }
}

export function summarise(values: readonly number[]): LatencySummary {
    if (values.length === 0) {
        return { count: 0, p50: null, p95: null, p99: null, max: null };
    }
    const sorted = [...values].sort((a, b) => a - b);
    return {
        count: sorted.length,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        p99: percentile(sorted, 0.99),
        max: sorted[sorted.length - 1] ?? null,
    };
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: readonly number[], q: number): number {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[index] ?? 0;
}

export function failureCount(snapshot: StatsSnapshot): number {
    return snapshot.byOutcome.unexpectedStatus + snapshot.byOutcome.invalidResponse + snapshot.byOutcome.transportError;
}

function emptyOutcomes(): Record<Outcome, number> {
    return { ok: 0, backpressure: 0, unexpectedStatus: 0, invalidResponse: 0, transportError: 0 };
}

function increment(map: Record<string, number>, key: string): void {
    map[key] = (map[key] ?? 0) + 1;
}

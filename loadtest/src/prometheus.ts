import { MetricsConfig } from "./config.js";

export interface Sample {
    readonly name: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly value: number;
}

export interface HistogramSummary {
    readonly count: number;
    readonly mean: number | null;
    readonly p50: number | null;
    readonly p95: number | null;
    readonly p99: number | null;
}

export interface MetricsSnapshot {
    readonly errors: readonly string[];
    /** `target:name{labels}` → current value. */
    readonly gauges: Readonly<Record<string, number>>;
    /** `target:name{labels}` → increase since the previous scrape. */
    readonly counters: Readonly<Record<string, number>>;
    /** `target:name` → quantiles of observations since the previous scrape (all label sets merged). */
    readonly histograms: Readonly<Record<string, HistogramSummary>>;
}

const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/;
const LABEL_PAIR = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

export function parsePrometheusText(text: string): Sample[] {
    const samples: Sample[] = [];
    for (const line of text.split("\n")) {
        if (line.startsWith("#") || line.trim() === "") {
            continue;
        }
        const match = SAMPLE_LINE.exec(line);
        if (!match) {
            continue;
        }
        const value = parseValue(match[3] ?? "");
        if (value === undefined) {
            continue;
        }
        samples.push({ name: match[1] ?? "", labels: parseLabels(match[2] ?? ""), value });
    }
    return samples;
}

function parseValue(raw: string): number | undefined {
    if (raw === "+Inf") return Infinity;
    if (raw === "-Inf") return -Infinity;
    const value = Number(raw);
    return Number.isNaN(value) ? undefined : value;
}

function parseLabels(raw: string): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const match of raw.matchAll(LABEL_PAIR)) {
        labels[match[1] ?? ""] = (match[2] ?? "").replace(/\\(.)/g, "$1");
    }
    return labels;
}

export function seriesKey(name: string, labels: Readonly<Record<string, string>>): string {
    const parts = Object.keys(labels).sort().map((k) => `${k}="${labels[k]}"`);
    return parts.length > 0 ? `${name}{${parts.join(",")}}` : name;
}

/** Prometheus-style quantile from cumulative bucket counts (linear interpolation within a bucket). */
export function histogramQuantile(buckets: ReadonlyArray<readonly [number, number]>, q: number): number | null {
    const sorted = [...buckets].sort((a, b) => a[0] - b[0]);
    const total = sorted[sorted.length - 1]?.[1] ?? 0;
    if (total <= 0) {
        return null;
    }
    const rank = q * total;
    let previousBound = 0;
    let previousCount = 0;
    for (const [bound, count] of sorted) {
        if (count >= rank) {
            if (bound === Infinity) {
                return previousBound;
            }
            const inBucket = count - previousCount;
            return inBucket <= 0 ? bound : previousBound + (bound - previousBound) * ((rank - previousCount) / inBucket);
        }
        previousBound = bound;
        previousCount = count;
    }
    return previousBound;
}

type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Scrapes the configured /metrics endpoints and turns counters/histograms into per-interval values. */
export class MetricsScraper {
    private previous = new Map<string, number>();

    constructor(private readonly config: MetricsConfig, private readonly fetcher: Fetcher = fetch) {}

    public get enabled(): boolean {
        return this.config.targets.length > 0;
    }

    public async scrape(): Promise<MetricsSnapshot> {
        const errors: string[] = [];
        const gauges: Record<string, number> = {};
        const counters: Record<string, number> = {};
        const histograms: Record<string, HistogramSummary> = {};
        const current = new Map<string, number>();

        for (const target of this.config.targets) {
            let samples: Sample[];
            try {
                samples = await this.fetchSamples(target.url);
            } catch (err) {
                errors.push(`${target.name}: ${err instanceof Error ? err.message : String(err)}`);
                continue;
            }
            for (const sample of samples) {
                current.set(`${target.name}:${seriesKey(sample.name, sample.labels)}`, sample.value);
            }
            this.collectGauges(target.name, samples, gauges);
            this.collectCounters(target.name, samples, counters);
            this.collectHistograms(target.name, samples, histograms);
        }
        this.previous = current;
        return { errors, gauges, counters, histograms };
    }

    private async fetchSamples(url: string): Promise<Sample[]> {
        const response = await this.fetcher(url, { signal: AbortSignal.timeout(this.config.timeoutMs) });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        return parsePrometheusText(await response.text());
    }

    private collectGauges(target: string, samples: readonly Sample[], out: Record<string, number>): void {
        for (const sample of samples.filter((s) => this.config.gauges.includes(s.name))) {
            out[`${target}:${seriesKey(sample.name, sample.labels)}`] = sample.value;
        }
    }

    private collectCounters(target: string, samples: readonly Sample[], out: Record<string, number>): void {
        for (const sample of samples.filter((s) => this.config.counters.includes(s.name))) {
            const key = `${target}:${seriesKey(sample.name, sample.labels)}`;
            out[key] = this.delta(key, sample.value);
        }
    }

    private collectHistograms(target: string, samples: readonly Sample[], out: Record<string, HistogramSummary>): void {
        for (const name of this.config.histograms) {
            const buckets = new Map<number, number>();
            let countDelta = 0;
            let sumDelta = 0;
            for (const sample of samples) {
                const key = `${target}:${seriesKey(sample.name, sample.labels)}`;
                if (sample.name === `${name}_bucket` && sample.labels.le !== undefined) {
                    const le = parseValue(sample.labels.le) ?? Infinity;
                    buckets.set(le, (buckets.get(le) ?? 0) + this.delta(key, sample.value));
                } else if (sample.name === `${name}_count`) {
                    countDelta += this.delta(key, sample.value);
                } else if (sample.name === `${name}_sum`) {
                    sumDelta += this.delta(key, sample.value);
                }
            }
            if (buckets.size === 0) {
                continue;
            }
            const entries = [...buckets.entries()];
            out[`${target}:${name}`] = {
                count: countDelta,
                mean: countDelta > 0 ? sumDelta / countDelta : null,
                p50: histogramQuantile(entries, 0.5),
                p95: histogramQuantile(entries, 0.95),
                p99: histogramQuantile(entries, 0.99),
            };
        }
    }

    // A counter reset (process restart) shows as a drop; count from zero in that case.
    private delta(key: string, value: number): number {
        const before = this.previous.get(key);
        if (before === undefined || value < before) {
            return before === undefined ? 0 : value;
        }
        return value - before;
    }
}

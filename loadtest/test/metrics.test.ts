import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { MetricsScraper, histogramQuantile, parsePrometheusText } from "../src/prometheus.js";
import { percentile, summarise } from "../src/stats.js";

describe("parsePrometheusText", () => {
    it("parses labels, special values and skips comments", () => {
        const samples = parsePrometheusText([
            "# HELP x y",
            "cc_tts_queue_jobs{state=\"queued\"} 4",
            "cc_tts_piper_request_seconds_bucket{voice=\"a\",le=\"+Inf\"} 10",
            "plain 1.5e2",
            "inf +Inf",
            "bad NaN",
        ].join("\n"));
        expect(samples).toEqual([
            { name: "cc_tts_queue_jobs", labels: { state: "queued" }, value: 4 },
            { name: "cc_tts_piper_request_seconds_bucket", labels: { voice: "a", le: "+Inf" }, value: 10 },
            { name: "plain", labels: {}, value: 150 },
            { name: "inf", labels: {}, value: Infinity },
        ]);
    });
});

describe("histogramQuantile", () => {
    it("interpolates within buckets like Prometheus", () => {
        const buckets: [number, number][] = [[0.5, 50], [1, 90], [2, 100], [Infinity, 100]];
        expect(histogramQuantile(buckets, 0.5)).toBeCloseTo(0.5);
        expect(histogramQuantile(buckets, 0.95)).toBeCloseTo(1.5);
        expect(histogramQuantile([[1, 0], [Infinity, 0]], 0.5)).toBeNull();
    });
});

describe("MetricsScraper", () => {
    it("reports gauges, counter increases and interval histogram quantiles", async () => {
        const bodies = [
            "cc_tts_queue_jobs{state=\"queued\"} 1\ncc_tts_queue_rejected_total{reason=\"queue_full\"} 5\n"
            + "cc_tts_piper_request_seconds_bucket{le=\"1\"} 10\ncc_tts_piper_request_seconds_bucket{le=\"+Inf\"} 10\n"
            + "cc_tts_piper_request_seconds_count 10\ncc_tts_piper_request_seconds_sum 5\n",
            "cc_tts_queue_jobs{state=\"queued\"} 7\ncc_tts_queue_rejected_total{reason=\"queue_full\"} 8\n"
            + "cc_tts_piper_request_seconds_bucket{le=\"1\"} 10\ncc_tts_piper_request_seconds_bucket{le=\"+Inf\"} 20\n"
            + "cc_tts_piper_request_seconds_count 20\ncc_tts_piper_request_seconds_sum 25\n",
        ];
        let call = 0;
        const fetcher = async () => ({ ok: true, status: 200, text: async () => bodies[call++] ?? "" });
        const scraper = new MetricsScraper({ ...DEFAULT_CONFIG.metrics, targets: [{ name: "q", url: "http://x/metrics" }] }, fetcher);

        await scraper.scrape();
        const second = await scraper.scrape();

        expect(second.gauges).toEqual({ "q:cc_tts_queue_jobs{state=\"queued\"}": 7 });
        expect(second.counters).toEqual({ "q:cc_tts_queue_rejected_total{reason=\"queue_full\"}": 3 });
        expect(second.histograms["q:cc_tts_piper_request_seconds"]).toMatchObject({ count: 10, mean: 2, p50: 1 });
    });

    it("records scrape errors without throwing", async () => {
        const fetcher = async () => ({ ok: false, status: 503, text: async () => "" });
        const scraper = new MetricsScraper({ ...DEFAULT_CONFIG.metrics, targets: [{ name: "api", url: "http://x" }] }, fetcher);
        expect((await scraper.scrape()).errors).toEqual(["api: HTTP 503"]);
    });
});

describe("stats", () => {
    it("computes nearest-rank percentiles", () => {
        const values = Array.from({ length: 100 }, (_, i) => i + 1);
        expect(percentile(values, 0.5)).toBe(50);
        expect(percentile(values, 0.95)).toBe(95);
        expect(summarise([])).toEqual({ count: 0, p50: null, p95: null, p99: null, max: null });
    });
});

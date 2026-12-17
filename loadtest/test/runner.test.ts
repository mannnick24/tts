import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "../src/config.js";
import { createRandom } from "../src/random.js";
import { RunSink, runLoad, targetRpsAt } from "../src/runner.js";
import { RequestRecord } from "../src/stats.js";
import { makeWav, toneSamples } from "./helpers.js";

describe("targetRpsAt", () => {
    const stages = [{ durationSec: 10, rps: 0, rampToRps: 10 }, { durationSec: 5, rps: 3 }];
    it.each([[0, 0], [5, 5], [9.99, 9.99], [10, 3], [14.9, 3]])("at %fs is %f", (t, rps) => {
        expect(targetRpsAt(stages, t)).toBeCloseTo(rps);
    });
    it("is null after the last stage", () => {
        expect(targetRpsAt(stages, 15)).toBeNull();
    });
});

describe("validateConfig", () => {
    it("rejects valid-text ranges above the server limit", () => {
        expect(() => validateConfig(mergeConfig(DEFAULT_CONFIG, { textLength: { min: 10, max: 2000 } })))
            .toThrow(/must not exceed maxTextLength/);
    });
});

describe("runLoad", () => {
    it("sends at the target rate, validates and records every request", async () => {
        const config = mergeConfig(DEFAULT_CONFIG, {
            stages: [{ durationSec: 0.5, rps: 40 }],
            mix: { valid: 1, empty: 0, tooLong: 0, invalid: 0, edge: 0 },
            outputs: [{ format: "wav", encoding: "pcm16", sampleRate: 8000, weight: 1 }],
            textLength: { min: 20, max: 40 },
            validateSampleRate: 1,
            reportIntervalSec: 60,
        });
        const records: RequestRecord[] = [];
        const sink: RunSink = { onResult: (r) => records.push(r), onTick: async () => undefined };
        const sentKeys: (string | null)[] = [];
        const fetcher = async (_url: string, init: RequestInit) => {
            sentKeys.push(new Headers(init.headers).get("x-api-key"));
            return new Response(makeWav(toneSamples(16000)), {
                status: 200,
                headers: { "content-type": "audio/wav", "x-tts-voice": "v", "x-tts-sample-rate": "8000", "x-tts-encoding": "pcm16" },
            });
        };

        const state = await runLoad({ config, voices: [], apiKey: "k".repeat(20), random: createRandom(1), sink, fetcher });

        expect(state.sent).toBeGreaterThanOrEqual(10);
        expect(state.sent).toBeLessThanOrEqual(21);
        expect(records).toHaveLength(state.sent);
        expect(records.every((r) => r.outcome === "ok" && r.deepValidated)).toBe(true);
        expect(sentKeys.every((k) => k === "k".repeat(20))).toBe(true);
    });

    it("records transport errors and respects maxInFlight", async () => {
        const config = mergeConfig(DEFAULT_CONFIG, { stages: [{ durationSec: 0.3, rps: 100 }], maxInFlight: 2, reportIntervalSec: 60 });
        const records: RequestRecord[] = [];
        const sink: RunSink = { onResult: (r) => records.push(r), onTick: async () => undefined };
        const fetcher = () => new Promise<Response>((_, reject) => setTimeout(() => reject(new TypeError("fetch failed")), 400));

        const state = await runLoad({ config, voices: [], apiKey: "k", random: createRandom(2), sink, fetcher });

        expect(state.sent).toBe(2);
        expect(state.dropped).toBeGreaterThan(0);
        expect(records.map((r) => r.outcome)).toEqual(["transportError", "transportError"]);
    });
});

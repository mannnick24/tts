#!/usr/bin/env node
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ConfigOverrides, LoadTestConfig, loadConfig } from "./config.js";
import { MetricsScraper } from "./prometheus.js";
import { createRandom } from "./random.js";
import { Reporter } from "./report.js";
import { runLoad } from "./runner.js";

const USAGE = `cc-tts load test harness

Usage: TTS_API_KEY=<key> npm start -- [options]

Options:
  --config <file>        JSON config (see loadtest.config.example.json); CLI options override it
  --base-url <url>       cc-tts public API, e.g. http://tts-test:8080
  --rps <n>              Run a single stage at this request rate (replaces config stages)
  --duration <sec>       Duration of that single stage (default 60)
  --text-min <n>         Shortest valid text (characters)
  --text-max <n>         Longest valid text (characters, <= maxTextLength)
  --max-in-flight <n>    Client-side cap on concurrent requests
  --seed <n>             Random seed (same seed = same request sequence)
  --out <dir>            Results directory (a timestamped sub-directory is created)
  -h, --help             Show this help

Outputs: results.jsonl (every request), timeline.jsonl + timeline.csv (per interval, incl. scraped
server metrics), summary.json, samples/ (validated audio and failing responses).
Exit code: 0 passed, 1 thresholds failed, 2 configuration or startup error.`;

async function main(): Promise<number> {
    const { values } = parseArgs({
        options: {
            "config": { type: "string" },
            "base-url": { type: "string" },
            "rps": { type: "string" },
            "duration": { type: "string" },
            "text-min": { type: "string" },
            "text-max": { type: "string" },
            "max-in-flight": { type: "string" },
            "seed": { type: "string" },
            "out": { type: "string" },
            "help": { type: "boolean", short: "h" },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return 0;
    }
    const apiKey = process.env.TTS_API_KEY;
    if (!apiKey) {
        console.error("TTS_API_KEY environment variable is required");
        return 2;
    }

    const config = await loadConfig(values.config, cliOverrides(values));
    const outDir = join(config.outDir, new Date().toISOString().replace(/[:.]/g, "-"));
    const voices = config.voices.length > 0 ? config.voices : await fetchVoices(config, apiKey);
    console.log(`Target ${config.baseUrl}, lang ${config.lang}, voices: ${voices.join(", ") || "(server default)"}, seed ${config.seed}`);

    const reporter = new Reporter(config, outDir, new MetricsScraper(config.metrics));
    await reporter.init();
    const stop = new AbortController();
    process.once("SIGINT", () => {
        console.log("\nStopping: waiting for in-flight requests...");
        stop.abort();
    });

    const state = await runLoad({
        config, voices, apiKey, random: createRandom(config.seed), sink: reporter, stopSignal: stop.signal,
    });
    const summary = await reporter.finish(state);
    return summary.passed ? 0 : 1;
}

function cliOverrides(values: Record<string, string | boolean | undefined>): ConfigOverrides {
    const num = (key: string): number | undefined =>
        typeof values[key] === "string" ? Number(values[key]) : undefined;
    const overrides: { -readonly [K in keyof LoadTestConfig]?: unknown } = {};
    if (typeof values["base-url"] === "string") overrides.baseUrl = values["base-url"];
    if (num("rps") !== undefined) overrides.stages = [{ durationSec: num("duration") ?? 60, rps: num("rps") }];
    if (num("text-min") !== undefined || num("text-max") !== undefined) {
        overrides.textLength = { min: num("text-min"), max: num("text-max") };
    }
    if (num("max-in-flight") !== undefined) overrides.maxInFlight = num("max-in-flight");
    if (num("seed") !== undefined) overrides.seed = num("seed");
    if (typeof values.out === "string") overrides.outDir = values.out;
    return JSON.parse(JSON.stringify(overrides)) as ConfigOverrides;
}

async function fetchVoices(config: LoadTestConfig, apiKey: string): Promise<string[]> {
    const url = new URL("/v1/voices", config.baseUrl);
    url.searchParams.set("lang", config.lang);
    try {
        const response = await fetch(url, { headers: { "x-api-key": apiKey }, signal: AbortSignal.timeout(10000) });
        if (!response.ok) {
            console.warn(`GET /v1/voices returned ${response.status}; requests will use the server default voice`);
            return [];
        }
        const voices = (await response.json()) as unknown;
        return Array.isArray(voices)
            ? voices.flatMap((v) => (typeof v?.voice === "string" ? [v.voice as string] : []))
            : [];
    } catch (err) {
        console.warn(`Could not load voices (${err instanceof Error ? err.message : String(err)}); using the server default voice`);
        return [];
    }
}

main().then(
    (code) => { process.exitCode = code; },
    (err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
    },
);

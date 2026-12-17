import { describe, expect, it } from "vitest";
import { INVALID_CASES, buildRequest } from "../src/cases.js";
import { DEFAULT_CONFIG, LoadTestConfig, mergeConfig } from "../src/config.js";
import { createRandom } from "../src/random.js";

function config(overrides: Partial<LoadTestConfig> = {}): LoadTestConfig {
    return mergeConfig(DEFAULT_CONFIG, overrides);
}

function many(cfg: LoadTestConfig, count = 300) {
    const random = createRandom(11);
    return Array.from({ length: count }, () => buildRequest({ random, config: cfg, voices: ["de_DE-thorsten-medium"] }));
}

describe("cases", () => {
    it("valid requests stay within the text range and expect audio", () => {
        const cfg = config({ mix: { valid: 1, empty: 0, tooLong: 0, invalid: 0, edge: 0 }, textLength: { min: 30, max: 90 } });
        for (const request of many(cfg)) {
            const body = JSON.parse(request.body) as { text: string; encoding?: string; format: string };
            expect(body.text.trim().length).toBeGreaterThanOrEqual(30);
            expect(body.text.length).toBeLessThanOrEqual(90);
            expect(request.expect.statuses).toEqual([200]);
            expect(request.expect.audio).toBeDefined();
            if (body.format === "ogg") {
                expect(body.encoding).toBeUndefined();
            }
        }
    });

    it("too-long text is over maxTextLength and expects 413", () => {
        const cfg = config({ mix: { valid: 0, empty: 0, tooLong: 1, invalid: 0, edge: 0 }, maxTextLength: 500 });
        for (const request of many(cfg, 50)) {
            const body = JSON.parse(request.body) as { text: string };
            expect(body.text.trim().length).toBeGreaterThan(500);
            expect(request.expect).toMatchObject({ statuses: [413], errorCode: "text_too_long" });
        }
    });

    it("empty text expects 400", () => {
        const cfg = config({ mix: { valid: 0, empty: 1, tooLong: 0, invalid: 0, edge: 0 } });
        for (const request of many(cfg, 20)) {
            expect((JSON.parse(request.body) as { text: string }).text.trim()).toBe("");
            expect(request.expect.statuses).toEqual([400]);
        }
    });

    it("missingApiKey is off by default and every other invalid case can be produced", () => {
        const cfg = config({ mix: { valid: 0, empty: 0, tooLong: 0, invalid: 1, edge: 0 } });
        const names = new Set(many(cfg, 1000).map((r) => r.caseName));
        expect(names.has("missingApiKey")).toBe(false);
        for (const c of INVALID_CASES.filter((x) => x.weight > 0)) {
            expect(names.has(c.name)).toBe(true);
        }
    });

    it("invalidCases overrides enable or disable cases", () => {
        const cfg = config({
            mix: { valid: 0, empty: 0, tooLong: 0, invalid: 1, edge: 0 },
            invalidCases: Object.fromEntries(INVALID_CASES.map((c) => [c.name, c.name === "missingApiKey" ? 1 : 0])),
        });
        for (const request of many(cfg, 20)) {
            expect(request.caseName).toBe("missingApiKey");
            expect(request.includeApiKey).toBe(false);
        }
    });

    it("is repeatable for the same seed", () => {
        expect(many(config(), 50).map((r) => r.body)).toEqual(many(config(), 50).map((r) => r.body));
    });
});

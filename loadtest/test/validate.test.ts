import { describe, expect, it } from "vitest";
import { AudioExpectation, TestRequest } from "../src/cases.js";
import { validateResponse } from "../src/validate.js";
import { WavFormatError, parseWav } from "../src/wav.js";
import { headers, jsonBody, makeWav, toneSamples } from "./helpers.js";

const audio: AudioExpectation = { format: "wav", encoding: "pcm16", sampleRate: 8000, textLength: 40, speed: 1 };
const valid: TestRequest = {
    category: "valid", caseName: "valid", body: "{}", contentType: "application/json", includeApiKey: true,
    textLength: 40, expect: { statuses: [200], audio },
};
const wavHeaders = headers({ "content-type": "audio/wav", "x-tts-voice": "de_DE-thorsten-medium", "x-tts-sample-rate": "8000", "x-tts-encoding": "pcm16" });
const deep = { deep: true, acceptBackpressure: true };

describe("parseWav", () => {
    it("reads a canonical header", () => {
        const info = parseWav(makeWav(toneSamples(100)));
        expect(info).toMatchObject({ formatTag: 1, channels: 1, sampleRate: 8000, bitsPerSample: 16, dataOffset: 44, dataLength: 200 });
    });

    it("finds data after an extra chunk", () => {
        expect(parseWav(makeWav(toneSamples(10), { extraChunk: true })).chunkIds).toEqual(["fmt ", "LIST", "data"]);
    });

    it.each([
        ["too short", new Uint8Array(4)],
        ["not RIFF", new TextEncoder().encode("RIFX0000WAVEfmt ")],
        ["truncated data", makeWav(toneSamples(100)).subarray(0, 100)],
    ])("rejects %s", (_name, bytes) => {
        expect(() => parseWav(bytes)).toThrow(WavFormatError);
    });
});

describe("validateResponse", () => {
    it("accepts a correct 8 kHz PCM response (2 s of tone for 40 chars)", () => {
        const result = validateResponse(valid, { status: 200, headers: wavHeaders, body: makeWav(toneSamples(16000)) }, deep);
        expect(result).toMatchObject({ outcome: "ok", problems: [] });
        expect(result.audioSeconds).toBeCloseTo(2);
    });

    it("flags a non-canonical header, wrong rate and silence", () => {
        const body = makeWav(new Uint8Array(32000), { sampleRate: 16000, extraChunk: true });
        const result = validateResponse(valid, { status: 200, headers: wavHeaders, body }, deep);
        expect(result.outcome).toBe("invalidResponse");
        expect(result.problems.join("|")).toMatch(/sample rate 16000.*non-canonical header.*silent/);
    });

    it("flags implausible duration", () => {
        const result = validateResponse(valid, { status: 200, headers: wavHeaders, body: makeWav(toneSamples(80)) }, deep);
        expect(result.problems.join()).toMatch(/implausible/);
    });

    it("only checks content type when not deep", () => {
        const result = validateResponse(valid, { status: 200, headers: wavHeaders, body: new Uint8Array([1]) }, { ...deep, deep: false });
        expect(result.outcome).toBe("ok");
    });

    it("checks the error code of expected errors", () => {
        const request: TestRequest = { ...valid, expect: { statuses: [413], errorCode: "text_too_long" } };
        const ok = validateResponse(request, {
            status: 413, headers: headers({ "x-request-id": "r1" }), body: jsonBody({ error: "text_too_long", message: "too long" }),
        }, deep);
        const wrong = validateResponse(request, {
            status: 413, headers: headers({ "x-request-id": "r1" }), body: jsonBody({ error: "bad_request", message: "x" }),
        }, deep);
        expect(ok.outcome).toBe("ok");
        expect(wrong.problems).toEqual(["expected error 'text_too_long' got 'bad_request'"]);
    });

    it("treats 429/503 back-pressure as expected only with Retry-After", () => {
        const body = jsonBody({ error: "queue_full", message: "busy" });
        expect(validateResponse(valid, { status: 429, headers: headers({ "retry-after": "2" }), body }, deep).outcome).toBe("backpressure");
        expect(validateResponse(valid, { status: 429, headers: headers({}), body }, deep).outcome).toBe("invalidResponse");
        expect(validateResponse(valid, { status: 429, headers: headers({ "retry-after": "2" }), body }, { ...deep, acceptBackpressure: false }).outcome)
            .toBe("unexpectedStatus");
    });

    it("reports unexpected statuses with the error code", () => {
        const result = validateResponse(valid, { status: 502, headers: headers({}), body: jsonBody({ error: "worker_error", message: "x" }) }, deep);
        expect(result).toEqual({ outcome: "unexpectedStatus", problems: ["expected 200 got 502 (worker_error)"] });
    });
});

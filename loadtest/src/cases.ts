import { Category, Encoding, Format, LoadTestConfig } from "./config.js";
import { Random, pick, pickWeighted, randomInt } from "./random.js";
import { generateGermanText, generateTextInRange } from "./textGenerator.js";

export interface AudioExpectation {
    readonly format: Format;
    readonly encoding: Encoding;
    /** Undefined when the server picks the rate (voice native rate or Opus default). */
    readonly sampleRate?: number;
    readonly voice?: string;
    readonly textLength: number;
    readonly speed: number;
}

export interface Expectation {
    readonly statuses: readonly number[];
    readonly errorCode?: string;
    readonly audio?: AudioExpectation;
}

export interface TestRequest {
    readonly category: Category;
    readonly caseName: string;
    readonly body: string;
    readonly contentType: string;
    readonly includeApiKey: boolean;
    readonly textLength: number;
    readonly expect: Expectation;
}

interface CaseContext {
    readonly random: Random;
    readonly config: LoadTestConfig;
    readonly voices: readonly string[];
}

interface InvalidCase {
    readonly name: string;
    readonly weight: number;
    build(ctx: CaseContext): TestRequest;
}

const JSON_TYPE = "application/json";
// Edge texts have no agreed result in the cc-tts spec; anything except a server error is acceptable.
const EDGE_STATUSES = [200, 400, 422] as const;
const EDGE_TEXTS = [
    "😀👍 Hallo zusammen",
    "12.03.2026 um 14:30 Uhr, Raum 3b, Tel. 0800 123 456",
    "?!...",
    "<speak>Hallo Welt</speak>",
    "Ä Ö Ü ä ö ü ß",
    "Hallo\u0007Welt",
    "Zeile eins\nZeile zwei\tmit Tab",
    "&amp; &lt;b&gt; fett &lt;/b&gt;",
] as const;

export function buildRequest(ctx: CaseContext): TestRequest {
    const categories = (Object.entries(ctx.config.mix) as [Category, number][])
        .map(([category, weight]) => ({ category, weight }));
    const { category } = pickWeighted(ctx.random, categories);
    switch (category) {
        case "valid": return buildValid(ctx);
        case "empty": return buildEmpty(ctx);
        case "tooLong": return buildTooLong(ctx);
        case "invalid": return buildInvalid(ctx);
        case "edge": return buildEdge(ctx);
        default: return assertNever(category);
    }
}

function buildValid(ctx: CaseContext): TestRequest {
    const text = generateTextInRange(ctx.random, ctx.config.textLength.min, ctx.config.textLength.max);
    return synthesisRequest(ctx, "valid", "valid", text);
}

function buildEdge(ctx: CaseContext): TestRequest {
    const text = pick(ctx.random, EDGE_TEXTS);
    const request = synthesisRequest(ctx, "edge", "edgeText", text);
    return { ...request, expect: { ...request.expect, statuses: EDGE_STATUSES } };
}

function synthesisRequest(ctx: CaseContext, category: Category, caseName: string, text: string): TestRequest {
    const output = pickWeighted(ctx.random, ctx.config.outputs);
    const voice = ctx.voices.length > 0 ? pick(ctx.random, ctx.voices) : undefined;
    const speed = pick(ctx.random, ctx.config.speeds);
    const body: Record<string, unknown> = { text, lang: ctx.config.lang, format: output.format };
    if (voice) body.voice = voice;
    if (output.format === "wav" && output.encoding) body.encoding = output.encoding;
    if (output.sampleRate) body.sampleRate = output.sampleRate;
    if (speed !== 1) body.speed = speed;
    const encoding: Encoding = output.encoding ?? "pcm16";
    return {
        category,
        caseName,
        body: JSON.stringify(body),
        contentType: JSON_TYPE,
        includeApiKey: true,
        textLength: text.length,
        expect: {
            statuses: [200],
            audio: {
                format: output.format,
                encoding,
                sampleRate: output.sampleRate ?? (encoding === "pcm16" ? undefined : 8000),
                voice,
                textLength: text.length,
                speed,
            },
        },
    };
}

function buildEmpty(ctx: CaseContext): TestRequest {
    const text = pick(ctx.random, ["", "   "]);
    return errorRequest("empty", text === "" ? "emptyText" : "whitespaceText", { text, lang: ctx.config.lang }, 400, "bad_request");
}

function buildTooLong(ctx: CaseContext): TestRequest {
    const length = ctx.config.maxTextLength + randomInt(ctx.random, 1, ctx.config.tooLongExtra);
    const text = generateGermanText(ctx.random, length);
    return errorRequest("tooLong", "tooLong", { text, lang: ctx.config.lang }, 413, "text_too_long");
}

function buildInvalid(ctx: CaseContext): TestRequest {
    const cases = INVALID_CASES.map((c) => ({ ...c, weight: ctx.config.invalidCases[c.name] ?? c.weight }));
    return pickWeighted(ctx.random, cases).build(ctx);
}

function validText(ctx: CaseContext): string {
    return generateTextInRange(ctx.random, ctx.config.textLength.min, Math.min(ctx.config.textLength.max, 120));
}

function errorRequest(
    category: Category, caseName: string, body: Record<string, unknown>, status: number, errorCode: string,
): TestRequest {
    const text = typeof body.text === "string" ? body.text : "";
    return {
        category,
        caseName,
        body: JSON.stringify(body),
        contentType: JSON_TYPE,
        includeApiKey: true,
        textLength: text.length,
        expect: { statuses: [status], errorCode },
    };
}

function invalid(name: string, weight: number, body: (ctx: CaseContext) => Record<string, unknown>,
                 status: number, errorCode: string): InvalidCase {
    return { name, weight, build: (ctx) => errorRequest("invalid", name, body(ctx), status, errorCode) };
}

/** Invalid request catalogue; expected results follow cc-tts SPEC §4.4/§4.5. */
export const INVALID_CASES: readonly InvalidCase[] = [
    invalid("unknownVoice", 1, (c) => ({ text: validText(c), lang: c.config.lang, voice: "de_DE-nobody-medium" }), 422, "voice_unavailable"),
    invalid("unsupportedLang", 1, (c) => ({ text: validText(c), lang: "fr_fr" }), 422, "unsupported_language"),
    invalid("malformedLang", 1, (c) => ({ text: validText(c), lang: "deutsch" }), 400, "bad_request"),
    invalid("alawWrongRate", 1, (c) => ({ text: validText(c), lang: c.config.lang, encoding: "alaw", sampleRate: 16000 }), 400, "bad_request"),
    invalid("oggWithEncoding", 1, (c) => ({ text: validText(c), lang: c.config.lang, format: "ogg", encoding: "pcm16" }), 400, "bad_request"),
    invalid("badSampleRate", 1, (c) => ({ text: validText(c), lang: c.config.lang, sampleRate: 11025 }), 400, "bad_request"),
    invalid("speedOutOfRange", 1, (c) => ({ text: validText(c), lang: c.config.lang, speed: 5 }), 400, "bad_request"),
    invalid("unknownField", 1, (c) => ({ text: validText(c), lang: c.config.lang, pitch: 10 }), 400, "bad_request"),
    invalid("textNotString", 1, (c) => ({ text: 42, lang: c.config.lang }), 400, "bad_request"),
    invalid("missingLang", 1, (c) => ({ text: validText(c) }), 400, "bad_request"),
    {
        name: "notJson",
        weight: 1,
        build: (ctx) => ({
            ...errorRequest("invalid", "notJson", {}, 415, "unsupported_media_type"),
            body: validText(ctx),
            contentType: "text/plain",
        }),
    },
    {
        name: "malformedJson",
        weight: 1,
        build: () => ({ ...errorRequest("invalid", "malformedJson", {}, 400, "bad_request"), body: "{\"text\": " }),
    },
    {
        // Off by default: failed auth from one IP triggers the server's auth throttle for all requests from it.
        name: "missingApiKey",
        weight: 0,
        build: (ctx) => ({
            ...errorRequest("invalid", "missingApiKey", { text: validText(ctx), lang: ctx.config.lang }, 401, "unauthorized"),
            includeApiKey: false,
        }),
    },
];

function assertNever(value: never): never {
    throw new Error(`Unhandled category: ${String(value)}`);
}

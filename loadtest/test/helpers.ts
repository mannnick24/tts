export interface WavOptions {
    readonly sampleRate?: number;
    readonly formatTag?: number;
    readonly bitsPerSample?: number;
    readonly channels?: number;
    readonly extraChunk?: boolean;
}

/** Builds a WAV like cc-tts/Polly would, optionally with an extra LIST chunk before the data. */
export function makeWav(samples: Uint8Array, options: WavOptions = {}): Uint8Array {
    const sampleRate = options.sampleRate ?? 8000;
    const bits = options.bitsPerSample ?? 16;
    const channels = options.channels ?? 1;
    const blockAlign = channels * (bits / 8);
    const list = options.extraChunk ? listChunk() : Buffer.alloc(0);
    const header = Buffer.alloc(36);
    header.write("RIFF", 0);
    header.writeUInt32LE(28 + list.length + 8 + samples.length, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(options.formatTag ?? 1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * blockAlign, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bits, 34);
    const dataHeader = Buffer.alloc(8);
    dataHeader.write("data", 0);
    dataHeader.writeUInt32LE(samples.length, 4);
    return new Uint8Array(Buffer.concat([header, list, dataHeader, Buffer.from(samples)]));
}

export function toneSamples(count: number, amplitude = 8000): Uint8Array {
    const buffer = Buffer.alloc(count * 2);
    for (let i = 0; i < count; i++) {
        buffer.writeInt16LE(Math.round(amplitude * Math.sin(i / 5)), i * 2);
    }
    return new Uint8Array(buffer);
}

function listChunk(): Buffer {
    const payload = Buffer.from("INFOISFT\u000e\u0000\u0000\u0000Lavf61.7.100\u0000\u0000", "latin1");
    const head = Buffer.alloc(8);
    head.write("LIST", 0);
    head.writeUInt32LE(payload.length, 4);
    return Buffer.concat([head, payload]);
}

export function headers(values: Record<string, string>): { get(name: string): string | null } {
    const lower = Object.fromEntries(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
    return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

export function jsonBody(value: unknown): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(value));
}

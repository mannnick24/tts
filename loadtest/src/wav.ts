export interface WavInfo {
    readonly formatTag: number;
    readonly channels: number;
    readonly sampleRate: number;
    readonly byteRate: number;
    readonly blockAlign: number;
    readonly bitsPerSample: number;
    readonly dataOffset: number;
    readonly dataLength: number;
    readonly chunkIds: readonly string[];
}

export class WavFormatError extends Error {}

const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const FMT_MIN_BYTES = 16;

export function parseWav(bytes: Uint8Array): WavInfo {
    if (bytes.length < RIFF_HEADER_BYTES) {
        throw new WavFormatError("too short for a RIFF header");
    }
    if (readId(bytes, 0) !== "RIFF" || readId(bytes, 8) !== "WAVE") {
        throw new WavFormatError("not a RIFF/WAVE file");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunkIds: string[] = [];
    let fmt: Omit<WavInfo, "dataOffset" | "dataLength" | "chunkIds"> | undefined;
    let offset = RIFF_HEADER_BYTES;

    while (offset + CHUNK_HEADER_BYTES <= bytes.length) {
        const id = readId(bytes, offset);
        const size = view.getUint32(offset + 4, true);
        const body = offset + CHUNK_HEADER_BYTES;
        chunkIds.push(id);

        if (id === "fmt ") {
            if (size < FMT_MIN_BYTES || body + FMT_MIN_BYTES > bytes.length) {
                throw new WavFormatError("fmt chunk is too short");
            }
            fmt = {
                formatTag: view.getUint16(body, true),
                channels: view.getUint16(body + 2, true),
                sampleRate: view.getUint32(body + 4, true),
                byteRate: view.getUint32(body + 8, true),
                blockAlign: view.getUint16(body + 12, true),
                bitsPerSample: view.getUint16(body + 14, true),
            };
        } else if (id === "data") {
            if (!fmt) {
                throw new WavFormatError("data chunk before fmt chunk");
            }
            if (body + size > bytes.length) {
                throw new WavFormatError("data chunk is truncated");
            }
            return { ...fmt, dataOffset: body, dataLength: size, chunkIds };
        }
        offset = body + size + (size % 2);
    }
    throw new WavFormatError("no data chunk");
}

export function isOggOpus(bytes: Uint8Array): boolean {
    if (bytes.length < 4 || readId(bytes, 0) !== "OggS") {
        return false;
    }
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 128))).toString("latin1");
    return head.includes("OpusHead");
}

/** RMS of up to `maxSamples` 16-bit little-endian samples; ~0 means silence. */
export function pcm16Rms(bytes: Uint8Array, info: WavInfo, maxSamples = 16000): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = Math.min(Math.floor(info.dataLength / 2), maxSamples);
    if (count === 0) {
        return 0;
    }
    let sumSquares = 0;
    for (let i = 0; i < count; i++) {
        const sample = view.getInt16(info.dataOffset + i * 2, true);
        sumSquares += sample * sample;
    }
    return Math.sqrt(sumSquares / count);
}

function readId(bytes: Uint8Array, offset: number): string {
    return String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
}

export type Random = () => number;

/** Seeded PRNG (mulberry32) so a run can be repeated exactly with the same seed. */
export function createRandom(seed: number): Random {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function randomInt(random: Random, min: number, max: number): number {
    return min + Math.floor(random() * (max - min + 1));
}

export function pick<T>(random: Random, items: readonly T[]): T {
    if (items.length === 0) {
        throw new Error("Cannot pick from an empty list");
    }
    return items[Math.floor(random() * items.length)] as T;
}

export function pickWeighted<T extends { readonly weight: number }>(random: Random, items: readonly T[]): T {
    const total = items.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
    if (total <= 0) {
        throw new Error("Cannot pick from items whose weights sum to zero");
    }
    let target = random() * total;
    for (const item of items) {
        target -= Math.max(0, item.weight);
        if (target < 0) {
            return item;
        }
    }
    return items[items.length - 1] as T;
}

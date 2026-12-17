import { describe, expect, it } from "vitest";
import { createRandom, pickWeighted } from "../src/random.js";
import { generateGermanText, generateTextInRange } from "../src/textGenerator.js";

describe("random", () => {
    it("is repeatable for the same seed", () => {
        const a = createRandom(7);
        const b = createRandom(7);
        expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    });

    it("never picks zero-weight items", () => {
        const random = createRandom(1);
        const items = [{ id: "a", weight: 0 }, { id: "b", weight: 1 }];
        for (let i = 0; i < 200; i++) {
            expect(pickWeighted(random, items).id).toBe("b");
        }
    });
});

describe("textGenerator", () => {
    it.each([1, 2, 17, 300, 1000, 1200])("produces exactly %i characters with no edge whitespace", (length) => {
        const text = generateGermanText(createRandom(length), length);
        expect(text).toHaveLength(length);
        expect(text.trim()).toHaveLength(length);
    });

    it("stays inside the configured range", () => {
        const random = createRandom(3);
        for (let i = 0; i < 200; i++) {
            const text = generateTextInRange(random, 20, 60);
            expect(text.length).toBeGreaterThanOrEqual(20);
            expect(text.length).toBeLessThanOrEqual(60);
        }
    });
});

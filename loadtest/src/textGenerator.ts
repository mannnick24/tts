import { Random, pick, randomInt } from "./random.js";

const GERMAN_WORDS = [
    "Bitte", "haben", "Sie", "einen", "Moment", "Geduld", "Ihr", "Anruf", "ist", "uns", "wichtig",
    "wir", "verbinden", "gleich", "mit", "dem", "nächsten", "freien", "Mitarbeiter", "Kundenservice",
    "Öffnungszeiten", "sind", "Montag", "bis", "Freitag", "von", "acht", "achtzehn", "Uhr",
    "außerhalb", "dieser", "Zeiten", "erreichen", "telefonisch", "nicht", "Vielen", "Dank", "für",
    "Verständnis", "die", "Wartezeit", "beträgt", "etwa", "fünf", "Minuten", "drücken", "Taste",
    "eins", "zwei", "drei", "Rückruf", "Straße", "Grüße", "schönen", "Tag", "noch", "Willkommen",
    "bei", "unserem", "Service", "Anfrage", "wird", "bearbeitet", "Störung", "behoben", "später",
    "erneut", "versuchen", "Auftrag", "Rechnung", "Vertrag", "Kündigung", "Änderung", "Adresse",
] as const;

/** Builds German announcement-like text of exactly `length` characters with no leading/trailing space. */
export function generateGermanText(random: Random, length: number): string {
    if (length < 1) {
        throw new Error("Text length must be at least 1");
    }
    let text = "";
    while (text.length < length) {
        text += buildSentence(random) + " ";
    }
    const cut = text.slice(0, length);
    return replaceEdgeWhitespace(cut);
}

export function generateTextInRange(random: Random, min: number, max: number): string {
    return generateGermanText(random, randomInt(random, min, max));
}

function buildSentence(random: Random): string {
    const wordCount = randomInt(random, 4, 12);
    const words: string[] = [];
    for (let i = 0; i < wordCount; i++) {
        words.push(pick(random, GERMAN_WORDS));
    }
    const sentence = words.join(" ");
    return sentence.charAt(0).toUpperCase() + sentence.slice(1) + pick(random, [".", ".", ".", "!", "?"]);
}

// Keeps the exact length: trimmed text must be the same length as requested for too-long/limit cases.
function replaceEdgeWhitespace(text: string): string {
    let result = text;
    if (/\s$/.test(result)) {
        result = result.slice(0, -1) + ".";
    }
    if (/^\s/.test(result)) {
        result = "A" + result.slice(1);
    }
    return result;
}

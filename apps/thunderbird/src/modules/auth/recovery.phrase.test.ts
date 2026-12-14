import { describe, expect, it } from "bun:test";
import { generatePhraseWords, isValidPhrase, normalizePhrase } from "./recovery.phrase";

const VALID = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("recovery phrase", () => {
  it("normalizes case and whitespace", () => {
    expect(normalizePhrase("  ABANDON  abandon\nabandon ")).toBe("abandon abandon abandon");
  });

  it("accepts a valid BIP39 phrase", () => {
    expect(isValidPhrase(VALID)).toBe(true);
    expect(isValidPhrase(`  ${VALID.toUpperCase()}  `)).toBe(true);
  });

  it("rejects a bad checksum and a wrong word count", () => {
    expect(isValidPhrase("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon")).toBe(false);
    expect(isValidPhrase("abandon abandon")).toBe(false);
  });

  it("generates 12 distinct-word phrases that validate", () => {
    const words = generatePhraseWords();
    expect(words).toHaveLength(12);
    expect(isValidPhrase(words.join(" "))).toBe(true);
  });
});

import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

/** Words are case-insensitive and extra whitespace does not matter. */
export function normalizePhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

export function isValidPhrase(phrase: string): boolean {
  return validateMnemonic(normalizePhrase(phrase), wordlist);
}

/** 12 words = 128 bits. The words are shown once and never stored. */
export function generatePhraseWords(): string[] {
  return generateMnemonic(wordlist, 128).split(" ");
}

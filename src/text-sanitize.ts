/**
 * Strip invalid ASCII control chars except `\t`, `\n`, `\r`. Dependency-free, so the web
 * dashboard shares it with the daemon (SMS segment counting must agree on both sides).
 */
export function stripInvalidControlChars(text: string): string {
  if (!text) return "";
  return text.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F]/g, "");
}

/**
 * Characters that change how text is shown without being shown: C1 controls and DEL, the bidi
 * embeddings, overrides and isolates (U+202A–202E, U+2066–2069) that can put a link's or an amount's
 * characters in another order on screen, and the invisible zero-width space, word joiner and BOM
 * (U+200B, U+2060, U+FEFF). The joiners emoji and Persian need (U+200C, U+200D) and the plain
 * direction marks (U+200E, U+200F) stay.
 */
const DISPLAY_HAZARDS = /[\u007f-\u009f​‪-‮⁠⁦-⁩﻿]/g;

/** Text from someone else (a message, a contact's name) as it is shown: no control characters and no display hazards. */
export function stripDisplayHazards(text: string): string {
  return stripInvalidControlChars(text).replace(DISPLAY_HAZARDS, "");
}

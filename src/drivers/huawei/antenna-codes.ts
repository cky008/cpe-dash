import type { AntennaModeName } from "../../cpe-domain.ts";

/** The antenna modes FengSui writes on a HiLink router. */
export type WrittenAntennaMode = "auto" | "internal" | "external";
export type AntennaCodes = Readonly<Record<WrittenAntennaMode, "0" | "1" | "2">>;

/** Protocol notes, section 3.7. */
const USUAL: AntennaCodes = { auto: "0", internal: "1", external: "2" };
const SWAPPED: AntennaCodes = { auto: "0", internal: "2", external: "1" };

/**
 * What `antennasettype` means on this model. The B311-221, B312, B525s-65a and B618s-22d number internal
 * and external the other way round (public records only, never tried by FengSui on one of them); every
 * other model keeps the usual codes, and the read-back of the antenna in use shows one that differs.
 */
export function antennaCodes(model: string | null | undefined): AntennaCodes {
  return /^(?:B311-221|B312(?:-\w+)?|B525s-65a|B618s-22d)$/i.test(model?.trim() ?? "") ? SWAPPED : USUAL;
}

/** The mode a code stands for; `3` is mixed (one antenna inside, one outside) wherever it is on record. */
export function decodeAntennaCode(code: string | null | undefined, codes: AntennaCodes): AntennaModeName {
  if (code === "3") return "hybrid";
  if (code === codes.internal) return "internal";
  if (code === codes.external) return "external";
  return "auto";
}

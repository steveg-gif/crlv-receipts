/**
 * Money helpers. All amounts are integer cents. Never use floating point for
 * money arithmetic: parse decimal strings straight into cents.
 */

export type Cents = number;

/**
 * Parse a printed/typed amount into integer cents.
 * Accepts "228.40", "R228,40", "R 1 234.56", "1,234.56", "1.234,56", "-12.5".
 * Returns null for empty, unreadable or ambiguous input (never guesses).
 */
export function parseAmountToCents(input: string | number | null | undefined): Cents | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return null;
    // Numbers only arrive from trusted internal code; route through a string to avoid FP drift.
    return parseAmountToCents(input.toFixed(2));
  }
  let s = input.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/^(ZAR|R)\s*/i, "").replace(/[\s\u00a0\u202f']/g, "");
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  if (!/^[0-9.,]+$/.test(s)) return null;

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let intPart: string;
  let fracPart = "";
  if (lastDot >= 0 && lastComma >= 0) {
    // Both present: the later one is the decimal separator.
    const decIdx = Math.max(lastDot, lastComma);
    const groupSep = decIdx === lastDot ? "," : ".";
    intPart = s.slice(0, decIdx).split(groupSep).join("");
    fracPart = s.slice(decIdx + 1);
    if (intPart.includes(".") || intPart.includes(",")) return null;
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const parts = s.split(sep);
    if (parts.length === 2 && parts[1]!.length <= 2) {
      intPart = parts[0]!;
      fracPart = parts[1]!;
    } else if (sep === "." && parts.length === 2) {
      // "12.999" is ambiguous (decimal with 3dp, or 12 999 with dot grouping): refuse.
      return null;
    } else if (parts.length >= 2 && parts.slice(1).every((p) => p.length === 3)) {
      // "1,234" or "1.234.567": grouping only.
      intPart = parts.join("");
    } else {
      return null;
    }
  } else {
    intPart = s;
  }
  if (!/^\d*$/.test(intPart) || !/^\d{0,2}$/.test(fracPart)) return null;
  if (intPart === "" && fracPart === "") return null;
  const cents = Number(intPart || "0") * 100 + Number(fracPart.padEnd(2, "0") || "0");
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

/** Plain decimal string for APIs, e.g. 22840 -> "228.40". */
export function centsToDecimalString(cents: Cents): string {
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const s = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}

/** Decimal number for JSON APIs that require numbers (exactly representable to 2dp in practice). */
export function centsToApiNumber(cents: Cents): number {
  return Number(centsToDecimalString(cents));
}

const zar = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" });

/** South African rand display, e.g. "R 1 234,56". */
export function formatZAR(cents: Cents | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  // Intl works on numbers; cents/100 is only used for display, never arithmetic.
  return zar.format(cents / 100);
}

export function sumCents(values: Array<Cents | null | undefined>): Cents | null {
  let total = 0;
  for (const v of values) {
    if (v === null || v === undefined) return null;
    total += v;
  }
  return total;
}

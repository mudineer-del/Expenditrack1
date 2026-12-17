/** Comparable form of a well name, so the same well written several ways matches: "Uch WDW-01",
 *  "UCH WDW-1", "uch wdw 1" and "Pasakhi -15 (Slant)" / "PASAKHI-15" / "PASAKHI15" all become one key
 *  ("UCHWDW1", "PASAKHI15"). Letters and digits only, upper case, and leading zeros in digit runs dropped.
 *  Used to tie a DMR report's Well Name to a wells row. */
export function normalizeWellName(name: string): string {
  return name
    .toUpperCase()
    // Bracketed qualifiers name the hole type or job, not a different well: "(Slant)", "(W/O)", "(WO)".
    .replace(/\([^)]*\)/g, " ")
    // Reports name the operator in the well ("NAHIYOON-1 OGDCL", "Well OGDCL NAHIYOON-1"); the registry does not.
    .replace(/\bOGDCL\b/g, " ")
    .replace(/\bWELL\b/g, " ")
    // Reports write the field letter ("Sujawal South X-1"); the registry often leaves it out ("Sujawal South-1").
    .replace(/\bX\b/g, " ")
    // Hole-type and job words written after the well number ("Pasakhi-15 Slant", "Pasakhi-11 W/O", "Pasakhi-11 WO").
    .replace(/\b(SLANT|DEVIATED|WO|W\s*\/\s*O|WORKOVER)\b/g, " ")
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0+(\d)/g, "$1")
}

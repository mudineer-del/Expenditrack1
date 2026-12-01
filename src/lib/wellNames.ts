/** Comparable form of a well name, so the same well written two ways matches: "Uch WDW-01",
 *  "UCH WDW-1" and "uch wdw 1" all become "UCHWDW1". Letters and digits only, upper case, and
 *  leading zeros in digit runs dropped. Used to tie a DMR report's Well Name to a wells row. */
export function normalizeWellName(name: string): string {
  return name
    .toUpperCase()
    // Reports name the operator in the well ("NAHIYOON-1 OGDCL", "Well OGDCL NAHIYOON-1"); the registry does not.
    .replace(/\bOGDCL\b/g, " ")
    .replace(/\bWELL\b/g, " ")
    // Reports write the field letter ("Sujawal South X-1"); the registry often leaves it out ("Sujawal South-1").
    .replace(/\bX\b/g, " ")
    .replace(/[^A-Z0-9]/g, "")
    .replace(/0+(\d)/g, "$1")
}

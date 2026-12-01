/** Measured depth (MD) and true vertical depth (TVD) for one well on one report date. One
 *  row per well per date — see supabase/well_daily_depths_setup.sql. */
export interface WellDailyDepth {
  wellId: string
  entryDate: string
  depthMd: number | ""
  depthTvd: number | ""
  /** Hole or casing size in use that day, e.g. `12-1/4" hole` or `9-5/8" casing`. Optional so
   *  a DMR import, which has no hole size, leaves the value already saved for that day alone. */
  holeCasingSize?: string
  /** Deepest casing size run, e.g. `13.375 in`. Optional, like hole size. */
  casingSize?: string
  /** "manual" for the field entry form, "import" for a DMR report. */
  source: "manual" | "import"
}

export type WellDailyDepthRow = Record<string, unknown>

export function toWellDailyDepthRow(d: WellDailyDepth): WellDailyDepthRow {
  return {
    well_id: d.wellId,
    entry_date: d.entryDate,
    depth_md: d.depthMd === "" ? null : Number(d.depthMd),
    depth_tvd: d.depthTvd === "" ? null : Number(d.depthTvd),
    ...(d.holeCasingSize !== undefined ? { hole_casing_size: d.holeCasingSize || null } : {}),
    ...(d.casingSize !== undefined ? { casing_size: d.casingSize || null } : {}),
    source: d.source,
  }
}

/** The latest record for a well on or before a date that passes `has`. A depth or hole size stays
 *  in force until a later report or entry changes it, so a day with no reading of its own takes
 *  the last one. null when nothing qualifies. */
export function latestOnOrBefore(
  depths: WellDailyDepth[],
  wellId: string,
  date: string,
  has: (d: WellDailyDepth) => boolean
): WellDailyDepth | null {
  let best: WellDailyDepth | null = null
  for (const d of depths) {
    if (d.wellId !== wellId || d.entryDate > date || !has(d)) continue
    if (!best || d.entryDate >= best.entryDate) best = d
  }
  return best
}

/** The hole size in force on a date. "" when none has been recorded. */
export function holeSizeOnDate(depths: WellDailyDepth[], wellId: string, date: string): string {
  return latestOnOrBefore(depths, wellId, date, (d) => !!d.holeCasingSize)?.holeCasingSize ?? ""
}

/** The casing size in force on a date. "" when none has been recorded. */
export function casingSizeOnDate(depths: WellDailyDepth[], wellId: string, date: string): string {
  return latestOnOrBefore(depths, wellId, date, (d) => !!d.casingSize)?.casingSize ?? ""
}

/** The depth in force on a date (its own reading, or the last one before it). null when none. */
export function depthOnDate(depths: WellDailyDepth[], wellId: string, date: string): WellDailyDepth | null {
  return latestOnOrBefore(depths, wellId, date, (d) => d.depthMd !== "")
}

export function fromWellDailyDepthRow(row: WellDailyDepthRow): WellDailyDepth {
  return {
    wellId: String(row.well_id),
    entryDate: String(row.entry_date),
    depthMd: row.depth_md === null || row.depth_md === undefined ? "" : Number(row.depth_md),
    depthTvd: row.depth_tvd === null || row.depth_tvd === undefined ? "" : Number(row.depth_tvd),
    holeCasingSize: row.hole_casing_size ? String(row.hole_casing_size) : "",
    casingSize: row.casing_size ? String(row.casing_size) : "",
    source: row.source === "import" ? "import" : "manual",
  }
}

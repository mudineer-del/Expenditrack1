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

/** The hole drilled below each casing string once it is set, when the report does not give a hole
 *  size. It is the hole for the next string down, as in HOLE_FOR_CASING: 9-5/8" casing is followed
 *  by 8-1/2" hole. */
const HOLE_BELOW_CASING: Record<string, string> = {
  "30": "26 in",
  "20": "17-1/2 in",
  "13.375": "12-1/4 in",
  "9.625": "8-1/2 in",
  "7": "6 in",
}

/** The hole size in force on a date. An explicit hole size from a report or entry counts only if it
 *  is dated on or after the latest casing registered by then; otherwise the hole below that casing
 *  applies (e.g. 9-5/8" set, no hole given: 8-1/2"). A hole size from before the casing is stale and
 *  is not used. "" when neither gives a size. A casing registered on the same day as a report's hole
 *  size is overridden by that report's hole size. */
export function holeInForce(depths: WellDailyDepth[], wellId: string, date: string, milestones: CasingMilestone[] = []): string {
  const explicit = latestOnOrBefore(depths, wellId, date, (d) => !!d.holeCasingSize)
  const row = depthOnDate(depths, wellId, date)
  const depth = row && row.depthMd !== "" ? Number(row.depthMd) : NaN
  const casing = casingInForce([...milestones, ...casingEventsForWell(depths, wellId)], date, depth)
  if (explicit && (!casing || explicit.entryDate >= casing.date) && holeFitsBelow(explicit.holeCasingSize ?? "", casing)) {
    return holeAsFraction(explicit.holeCasingSize ?? "")
  }
  return casing ? (HOLE_BELOW_CASING[casing.size] ?? "") : ""
}

/** The casing the bit is below on a date: the deepest run set on or before that date whose shoe is at or
 *  above the depth drilled. A run registered later but set shallower does not count. Without a depth, the
 *  run most recently registered applies. */
export function casingInForce(runs: CasingMilestone[], date: string, depth: number): CasingMilestone | null {
  if (Number.isFinite(depth)) {
    let best: CasingMilestone | null = null
    for (const r of runs) {
      if (r.date <= date && r.depth <= depth && (!best || r.depth > best.depth)) best = r
    }
    if (best) return best
  }
  return latestCasingOnOrBefore(runs, date)
}

/** A hole size shown in the field's fraction form: "8.5 in" -> "8-1/2 in". Sizes already in fraction form, and
 *  anything that cannot be read, are returned as they are. */
export function holeAsFraction(text: string): string {
  const m = text.trim().match(/^(\d+)\.(\d+)\s*(in|")?$/i)
  if (!m) return text
  const n = Number(`${m[1]}.${m[2]}`)
  const whole = Math.floor(n)
  const eighths = Math.round((n - whole) * 8)
  if (eighths === 0) return `${whole} in`
  const g = [8, 4, 2, 1].find((d) => eighths % d === 0) ?? 1
  return `${whole}-${eighths / g}/${8 / g} in`
}

/** Hole size in inches from text such as `17-1/2 in` or `8-1/2"`. NaN when it cannot be read. */
export function holeInches(text: string): number {
  const m = text.match(/(\d+(?:\.\d+)?)(?:\s*-\s*(\d+)\/(\d+))?/)
  if (!m) return NaN
  return Number(m[1]) + (m[2] && m[3] ? Number(m[2]) / Number(m[3]) : 0)
}

/** A hole drilled below a casing shoe is smaller than that casing's outside diameter, because the next
 *  string has to pass through it. A hole at or above the casing size cannot be right, so an explicit hole
 *  size like that is not used (e.g. a 17-1/2" hole below a 9-5/8" shoe). Unreadable sizes are kept. */
export function holeFitsBelow(hole: string, casing: CasingMilestone | null): boolean {
  if (!casing) return true
  const inches = holeInches(hole)
  return Number.isNaN(inches) || inches < Number(casing.size)
}

/** Each casing run of a well with the first date it was registered on a saved schedule. */
export function casingEventsForWell(depths: WellDailyDepth[], wellId: string): CasingMilestone[] {
  const first = new Map<string, CasingMilestone>()
  for (const d of depths) {
    if (d.wellId !== wellId || !d.casingSize) continue
    for (const r of parseCasingSchedule(d.casingSize)) {
      const key = `${r.size}@${r.depth}`
      const prev = first.get(key)
      if (!prev || d.entryDate < prev.date) first.set(key, { size: r.size, depth: r.depth, date: d.entryDate })
    }
  }
  return [...first.values()]
}

/** The casing registered most recently on or before a date. On the same date, the deeper shoe counts. */
export function latestCasingOnOrBefore(runs: CasingMilestone[], date: string): CasingMilestone | null {
  let best: CasingMilestone | null = null
  for (const r of runs) {
    if (r.date > date) continue
    if (!best || r.date > best.date || (r.date === best.date && r.depth > best.depth)) best = r
  }
  return best
}

export interface CasingRun {
  size: string
  depth: number
}

/** Casing runs from a saved schedule such as "20 in @594 m; 13.375 in @1458 m". */
export function parseCasingSchedule(text: string): CasingRun[] {
  const runs: CasingRun[] = []
  for (const part of text.split(";")) {
    const m = part.match(/(\d+(?:\.\d+)?)\s*in\s*@\s*(\d+(?:\.\d+)?)/i)
    if (m) runs.push({ size: m[1], depth: Number(m[2]) })
  }
  return runs
}

/** Every casing run known for a well from all its saved schedules, shallowest first. */
export function wellCasingRuns(depths: WellDailyDepth[], wellId: string): CasingRun[] {
  const seen = new Map<string, CasingRun>()
  for (const d of depths) {
    if (d.wellId !== wellId || !d.casingSize) continue
    for (const r of parseCasingSchedule(d.casingSize)) seen.set(`${r.size}@${r.depth}`, r)
  }
  return [...seen.values()].sort((a, b) => a.depth - b.depth)
}

/** The hole each casing string is run in. */
const HOLE_FOR_CASING: Record<string, string> = {
  "30": "36 in",
  "20": "26 in",
  "13.375": "17-1/2 in",
  "9.625": "12-1/4 in",
  "7": "8-1/2 in",
  "5": "6 in",
  "4.5": "6 in",
}

/** The hole drilled to a casing shoe of this size, e.g. "17-1/2 in" for 13-3/8". "" when not known. */
export function holeBelowCasing(size: string): string {
  return HOLE_FOR_CASING[size] ?? ""
}

/** Hole and casing in use at a depth, from where each casing string ends. The hole being drilled is
 *  the one for the next shoe at or below the depth; the casing in place is the last shoe above it.
 *  "" where the schedule does not cover the depth (e.g. below the deepest shoe, the hole is unknown). */
export function sectionAtDepth(runs: CasingRun[], depth: number): { hole: string; casing: string } {
  let next: CasingRun | null = null
  let last: CasingRun | null = null
  for (const r of runs) {
    if (r.depth >= depth && (!next || r.depth < next.depth)) next = r
    if (r.depth <= depth && (!last || r.depth > last.depth)) last = r
  }
  return {
    hole: next ? (HOLE_FOR_CASING[next.size] ?? "") : "",
    casing: last ? `${last.size} in` : "",
  }
}

/** A casing or liner run taken from the Well Data milestones: its size, shoe depth, and the date it was set. */
export interface CasingMilestone {
  size: string
  depth: number
  date: string
}

/** The casing size in inches from a Well Data label such as `20" casing`, `13-3/8" Casing` or `7" iner`
 *  ("20", "13.375", "9.625", "7"). null when the label is not a casing or liner run. */
export function casingSizeFromLabel(label: string): string | null {
  // "iner" is accepted too: the field milestones are written that way ("7" iner").
  if (!/casing|\bl?iner\b/i.test(label)) return null
  const m = label.match(/(\d+)(?:\s*-\s*(\d+)\s*\/\s*(\d+))?\s*(?:"|in\b|inch)/i)
  if (!m) return null
  const whole = Number(m[1])
  const size = m[2] && m[3] ? whole + Number(m[2]) / Number(m[3]) : whole
  return String(size)
}

/** Hole and casing for a day from the Well Data casing runs. The casing in place is the deepest shoe at
 *  or above the depth that was set on or before the day. The hole is the one for the next shoe at or below
 *  the depth, whenever it was set. "" for a part the runs do not cover. */
export function sectionFromMilestones(runs: CasingMilestone[], depth: number, date: string): { hole: string; casing: string } {
  let casing: CasingMilestone | null = null
  let next: CasingMilestone | null = null
  for (const r of runs) {
    if (r.date <= date && r.depth <= depth && (!casing || r.depth > casing.depth)) casing = r
    if (r.depth >= depth && (!next || r.depth < next.depth)) next = r
  }
  return {
    hole: next ? (HOLE_FOR_CASING[next.size] ?? "") : "",
    casing: casing ? `${casing.size} in` : "",
  }
}

/** The deepest casing run in a saved schedule, as "13.375 in". "" when there is none. */
export function deepestCasing(text: string): string {
  const runs = parseCasingSchedule(text)
  if (!runs.length) return ""
  const deepest = runs.reduce((a, b) => (b.depth > a.depth ? b : a))
  return `${deepest.size} in`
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

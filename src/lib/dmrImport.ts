/** Bulk-imports daily cost figures out of daily report workbooks into WellCostTransaction
 *  entries. Two source formats are supported, auto-detected per file by which sheet it has:
 *
 *  1. "WBM" or "OBM" sheet (the DMR/mud-cost template vendors deliver one .xlsm/.xlsx per day;
 *  OBM is the same cost layout under a different sheet name, and its rows are tagged in remarks) —
 *  carries THREE separate daily cost figures, not one: the "M-I Engineer / Daily cost /
 *  Cumulative Cost" block breaks the day's mud cost down by who it's billed to — the mud
 *  contractor's own line (immediately below that header, e.g. "SLB COST" — Schlumberger),
 *  an "OGDCL ..." line, and a "MIDGARD ..." line. An earlier version of this importer read
 *  only the "Daily Cost" sheet's single "Total Daily Cost" figure, which turned out to just
 *  be the mud contractor's own number — posting everything to one cost centre and silently
 *  dropping the OGDCL/second-contractor split. Verified against all 54 sample reports:
 *  contractor + OGDCL + second-contractor sums reconcile to the sheet's own "Cummulative
 *  Cost" cross-check row to the penny in 50/54 files (the other 4 just have that one
 *  cross-check cell itself left blank/0 in the source file — the three individual figures
 *  were still present and correct). Label-driven rather than fixed cell references, since
 *  the sheet's own column layout shifts slightly between files (hand-edited daily) — only
 *  the "Daily cost"/"Cumulative Cost" header cells and the row immediately below them
 *  (always the mud contractor's own line, whether or not it carries its own text label)
 *  stayed reliably in place.
 *
 *  2. "DATE WISE CONSUMPTION" sheet (the "DATE WISE CHEMICAL CONSUMPTION SHEET.xlsx" a
 *  different reporting template produces) — a single workbook covers a WHOLE MONTH, one row
 *  per chemical with a column per day-of-month, and two roll-up rows ("DAILY COST OGDCL
 *  CHEMICALS" / "DAILY COST SHLUMBERGER (MI SWACO)" — exact wording varies) giving that
 *  day's two-way split directly, so no per-chemical summing is needed. Only a two-way split
 *  (OGDCL / one mud contractor, no second contractor), unlike the WBM format's three. Since
 *  the field team re-saves this same file daily with that day's column freshly filled in,
 *  every file for a given month carries the FULL month-to-date grid — selecting more than
 *  one file for the same month is redundant, not additive; when duplicates are selected the
 *  existing "duplicate-in-batch" plan check (below) collapses them, keeping whichever file
 *  sorts first. To avoid relying on that, prefer selecting just each month's LAST dated
 *  file. A day whose cell is blank (not yet reported) is skipped; a day whose cell reads
 *  "0" is a real reported zero and is still skipped too, but only because the import
 *  dialog's own plan already drops every zero-amount row regardless of source format. */

export type DmrContractor = "OGDCL" | "MUD_CONTRACTOR" | "SECOND_CONTRACTOR"

import type { WellCostTransaction } from "@/types/wellCost"
import { normalizeWellName } from "./wellNames.ts"

export type DmrRowStatus = "new" | "duplicate-in-batch" | "already-logged" | "remarks-update" | "unmapped"

/** Key for "this exact amount is already logged on this date under some cost centre" —
 *  see loggedAmountKeys(). Amounts are compared to the cent. */
export function loggedAmountKey(entryDate: string, amount: number): string {
  return `${entryDate}|${amount.toFixed(2)}`
}

/** `loggedAmounts` holds every date+amount already logged across all the well's cost
 *  centres (see loggedAmountKey). A row whose target cost centre has no entry for that date
 *  is still treated as already logged when the same amount is on file under another cost
 *  centre — that's how a re-import under a different mapping used to double-post. */
export function buildDmrImportPlan(
  rows: DmrImportRow[],
  mapping: Record<DmrContractor, string>,
  existingByKey: Map<string, WellCostTransaction>,
  loggedAmounts: Set<string> = new Set()
) {
  const seen = new Set<string>()
  return rows.filter((r) => r.amount > 0)
    .slice().sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.contractor.localeCompare(b.contractor))
    .map((r) => {
      const key = `${r.entryDate}|${r.contractor}`
      const target = mapping[r.contractor]
      const existing = existingByKey.get(`${target}|${r.entryDate}`)
      const status: DmrRowStatus = seen.has(key) ? "duplicate-in-batch" : !target ? "unmapped" :
        !existing ? (loggedAmounts.has(loggedAmountKey(r.entryDate, r.amount)) ? "already-logged" : "new") :
        !existing.remarks && r.remarks ? "remarks-update" : "already-logged"
      seen.add(key)
      return { ...r, status }
    })
}

export interface DmrImportRow {
  fileName: string
  entryDate: string
  contractor: DmrContractor
  /** Whatever label the source row itself carried (e.g. "SLB COST", "MIDGARD", or "" when
   *  the mud-contractor row had no text label of its own) — shown in the import preview so
   *  a human can sanity-check the OGDCL_MUD_CONTRACTOR/SECOND_CONTRACTOR tagging. */
  sourceLabel: string
  amount: number
  wellName: string
  /** The day's drilling-operations/mud-treatment narrative, when the source format carries
   *  one (WBM sheet only — see extractRemarks()) — same text attached to all of that day's
   *  contractor rows, since it describes the day/activity, not one contractor's billing. */
  remarks: string
  /** This report's own Cumulative Cost figure for this contractor, when the source format
   *  carries one (WBM sheet only) — kept alongside the daily amount (not just for gap rows)
   *  so a run of missing report files can be bracketed by two real cumulative readings and
   *  reconciled with one lump-sum delta — see computeReconciliations(). Never used to
   *  reconstruct a single day's own figure (that's the unreliable use of this column the
   *  DmrGap warning exists to avoid). */
  cumulative: number | null
  /** The report's own running total for this contractor, when the morning report carries one.
   *  Kept apart from `cumulative`: that field starts the day-to-day chain, which is not run on this
   *  layout. Used only to check the daily figure (see applyReportedCumulative). */
  reportedCumulative?: number | null
}

export interface DmrImportError {
  fileName: string
  error: string
}

/** A contractor's row was properly labeled but its Daily cost cell was left blank that
 *  day — only the Cumulative cell had anything in it. Deliberately NOT backfilled from
 *  the Cumulative figure: spot-checking these across real reports found the Cumulative
 *  column itself going backwards day to day (e.g. one report's OGDCL cumulative was
 *  exactly the previous report's cumulative minus that day's own daily figure), so it
 *  isn't reliable enough to reconstruct a missing day's number from. Surfaced instead so
 *  a human can decide whether to chase the real figure down. */
export interface DmrGap {
  fileName: string
  entryDate: string
  contractor: DmrContractor
  /** Whatever the Cumulative cell showed that day, for context — not used as the amount. */
  cumulativeOnFile: string
}

/** A run of missing report files (the source folder simply has no file for those dates)
 *  bracketed by two reports that DO exist — proposes ONE lump-sum entry, dated the last
 *  day of the gap, equal to (next report's Cumulative) − (last known report's Cumulative)
 *  − (next report's own daily amount, already counted separately so it isn't double-
 *  posted). Always a suggestion the import dialog shows unchecked for explicit review,
 *  never auto-applied — bracketing two real Cumulative readings is safer than trusting a
 *  single one (the thing DmrGap explicitly avoids), but not risk-free if either endpoint
 *  reading is itself off, so a human still confirms it before anything is posted. */
export interface DmrReconciliation {
  contractor: DmrContractor
  gapStartDate: string
  /** Also the date this entry would be posted under, per the user's own choice: reads as
   *  "catching up the shortfall" right before the next real report resumes. */
  gapEndDate: string
  lastKnownDate: string
  lastKnownCumulative: number
  nextKnownDate: string
  nextKnownCumulative: number
  nextKnownDaily: number
  amount: number
  missingDays: number
  /** False when this amount, spread across missingDays, implies a per-day rate wildly
   *  above anything this contractor's own real daily figures in this batch ever showed —
   *  caught for real on Sujawal South X-1's Second Contractor: one report's Cumulative
   *  briefly spiked from ~$80K to ~$611K then back down to ~$90K three reports later (an
   *  impossible shape for a genuine running total, clearly a typo in that one file), which
   *  a plain "is the delta positive" check doesn't catch — only a negative delta does. The
   *  UI should never let an implausible suggestion be pre-checked. */
  plausible: boolean
}

function findLabelValue(rows: unknown[][], labelRegex: RegExp): string | null {
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const cell = String(row[i] ?? "").trim()
      if (labelRegex.test(cell)) {
        for (let j = i + 1; j < row.length; j++) {
          const v = String(row[j] ?? "").trim()
          if (v !== "") return v
        }
      }
    }
  }
  return null
}

function dateFromFileName(fileName: string): string | null {
  const iso = fileName.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  // The OGDCL morning reports are named day-first, e.g. "DMR 01-07-2026.xlsx" or "DMR -154 Kal-04 01-12-2026.xlsx".
  const dmy = fileName.match(/(?<!\d)(\d{2})-(\d{2})-(\d{4})(?!\d)/)
  if (!dmy) return null
  const day = Number(dmy[1])
  const month = Number(dmy[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${dmy[3]}-${dmy[2]}-${dmy[1]}`
}

const MONTH_ABBR: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

/** The sheet's own "Date :" cell on real Sujawal South X-1 reports is always written as
 *  "D-Mon-YY" (e.g. "20-Aug-26", "1-Sep-26") — unambiguous, since the month is a name, not a
 *  number. Checked across all 75 real report files in that well's folder: this parses every
 *  one, and where a file's filename also carries its own leading YYYY-MM-DD, the two agree
 *  in every case but one (a report saved under the following day's filename date by
 *  mistake — the sheet's own Date cell is what's still right there). Tried first, before the
 *  filename, for exactly that reason. */
function parseDayMonthYear(s: string): string | null {
  // The OGDCL morning report writes its Date cell as "1/Jul/26", so either separator is accepted.
  const m = s.trim().match(/^(\d{1,2})[-/]([a-zA-Z]{3,})[-/](\d{2,4})$/)
  if (!m) return null
  const day = Number(m[1])
  const month = MONTH_ABBR[m[2].slice(0, 3).toLowerCase()]
  if (!month || day < 1 || day > 31) return null
  const year = m[3].length === 2 ? `20${m[3]}` : m[3]
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/** Last-resort fallback for report templates whose "Date :" cell is a locale-formatted
 *  numeric M/D/YY string instead — genuinely ambiguous (no reliable way to tell "8/7" (Aug
 *  7) apart from a DD/MM reading of Jul 8), so only reached when neither the unambiguous
 *  text-month cell format above nor the filename's own leading date parsed. */
function parseMonthDayYear(s: string): string | null {
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
  if (!m) return null
  const month = Number(m[1])
  const day = Number(m[2])
  const year = m[3].length === 2 ? `20${m[3]}` : m[3]
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

function parseAmount(s: string | undefined | null): number | null {
  if (s == null) return null
  const cleaned = String(s).replace(/[$,\s]/g, "")
  if (cleaned === "" || cleaned === "-") return 0
  const n = Number(cleaned)
  return isNaN(n) ? null : n
}

/** Finds the "M-I Engineer / ... / Daily cost / ... / Cumulative Cost" header row and
 *  reads the three contractor lines below it. The mud-contractor's own row is always
 *  immediately below the header (its text label is unreliable — sometimes blank/"0" —
 *  so it's identified by position, not text); OGDCL's and the second contractor's rows
 *  are identified by their own label text within the next several rows, since their
 *  relative order isn't consistent across files. */
interface ExtractedRow {
  contractor: DmrContractor
  sourceLabel: string
  amount: number
  cumulative: number | null
}
interface ExtractedGap {
  contractor: DmrContractor
  cumulativeOnFile: string
}

function extractThreeWayCost(rows: unknown[][]): { rows: ExtractedRow[]; gaps: ExtractedGap[] } | { error: string } {
  let headerRow = -1
  let dailyCol = -1
  let cumCol = -1
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    let dc = -1
    let cc = -1
    for (let c = 0; c < row.length; c++) {
      const v = String(row[c] ?? "").trim().toLowerCase()
      if (/^daily\s*cost$/.test(v)) dc = c
      if (/^cum(ulative)?\s*cost$/.test(v)) cc = c
    }
    if (dc >= 0 && cc >= 0) {
      headerRow = r
      dailyCol = dc
      cumCol = cc
      break
    }
  }
  if (headerRow < 0) return extractVerticalCost(rows)

  const gaps: ExtractedGap[] = []
  const mudExtras: { amount: number; cumulative: number | null }[] = []

  const mudContractorRow = rows[headerRow + 1]
  const mudDailyCell = String(mudContractorRow?.[dailyCol] ?? "").trim()
  const mudCumCell = String(mudContractorRow?.[cumCol] ?? "").trim()
  if (!mudDailyCell && mudCumCell) gaps.push({ contractor: "MUD_CONTRACTOR", cumulativeOnFile: mudCumCell })
  const mudAmount = mudDailyCell ? parseAmount(mudDailyCell) : 0
  if (mudAmount === null) return { error: "Could not read the mud contractor's daily cost figure." }
  const mudCumulative = mudCumCell ? parseAmount(mudCumCell) : null
  // The cell immediately to the left of the amount (not just "first non-empty cell in
  // the row") — that row also carries the on-duty engineer's name/phone further left,
  // which isn't the contractor label.
  let mudLabel = ""
  for (let c = dailyCol - 1; c >= 0; c--) {
    const v = String(mudContractorRow?.[c] ?? "").trim()
    if (v) {
      mudLabel = v
      break
    }
  }

  // OGDCL's row is identified by its own label text; the second contractor's row is
  // whatever OTHER labeled, amount-bearing row shows up in this window that isn't OGDCL,
  // the cross-check "Cumulative" row, or the mud-contractor row already captured above —
  // deliberately not hardcoded to "Midgard" so this generalizes to any well's actual
  // second contractor name. Requires the amount cell itself to be non-blank (not just
  // "parses to a number", since a blank cell also parses to 0) — a stray leftover
  // character in an otherwise-empty row (seen in real samples) would otherwise read as a
  // spurious $0 "contractor" row and silently overwrite the real match found earlier.
  let ogdclAmount: number | null = null
  let ogdclCumulative: number | null = null
  let secondAmount: number | null = null
  let secondCumulative: number | null = null
  let secondLabel = ""
  for (let r = headerRow + 2; r < Math.min(rows.length, headerRow + 12); r++) {
    const row = rows[r]

    // Some report templates (seen on Uch WDW-1's WBM sheet) don't put a contractor's row
    // directly beneath the one shared header — they repeat their own "Daily cost OGDCL" /
    // "Cumulative Cost OGDCL" sub-header in the SAME dailyCol/cumCol columns, with that
    // contractor's actual figures on the row immediately below the sub-header rather than
    // beside a text label. Detected by the dailyCol cell holding "daily cost" text instead
    // of a number; the sheet's own "TOTAL Daily cost" cross-check row matches the same
    // pattern and is explicitly excluded so it's never read as a contractor.
    const dailyColText = String(row[dailyCol] ?? "").trim()
    if (/daily\s*cost/i.test(dailyColText) && parseAmount(dailyColText) === null) {
      if (/total/i.test(dailyColText)) continue
      const valueRow = rows[r + 1]
      const amt = parseAmount(String(valueRow?.[dailyCol] ?? "").trim())
      const cumCellText = String(valueRow?.[cumCol] ?? "").trim()
      const subLabel = row
        .slice(0, dailyCol)
        .map((c) => String(c ?? ""))
        .join(" ")
        .trim()
      const isOgdcl = /ogdcl/i.test(dailyColText) || /ogdcl/i.test(subLabel)
      const contractor: DmrContractor = isOgdcl ? "OGDCL" : "SECOND_CONTRACTOR"
      if (amt === null) {
        if (cumCellText) gaps.push({ contractor, cumulativeOnFile: cumCellText })
        continue
      }
      const cum = cumCellText ? parseAmount(cumCellText) : null
      if (isOgdcl) {
        ogdclAmount = amt
        ogdclCumulative = cum
      } else {
        secondAmount = amt
        secondCumulative = cum
        secondLabel = subLabel || dailyColText
      }
      continue
    }

    const rawLabel = row
      .slice(0, dailyCol)
      .map((c) => String(c ?? ""))
      .join(" ")
      .trim()
    if (rawLabel.length < 3) continue
    if (/cumm?ulative/i.test(rawLabel)) continue
    // "Slb + Ogdcl Chem" is a roll-up of the two lines above it (seen on DMR-06 Kunnar Deep-12).
    // It names both contractors, so classifying it by its "ogdc" text would overwrite OGDCL's own
    // figure with the combined total. Skip it.
    if (/\bslb\b/i.test(rawLabel) && /ogdc/i.test(rawLabel)) continue
    const owner = classifyCostOwner(rawLabel)
    if (owner === "TOTAL") continue
    // "SLB COST" is the Schlumberger total line (seen on DMR-17). When the engineer row already
    // carries SLB's daily figure, this line repeats it, so adding it counts the day twice and pushes
    // the cumulative past the next report's, which then gets rejected. When the engineer row is blank
    // (DMR-06 carries SLB on its "Slb Chemical" line instead), this line is the only SLB figure.
    if (/\bslb\b/i.test(rawLabel) && owner !== "OGDCL" && owner !== "SECOND" && mudDailyCell) continue
    const contractor: DmrContractor = owner === "OGDCL" ? "OGDCL" : owner === "SECOND" ? "SECOND_CONTRACTOR" : "MUD_CONTRACTOR"
    const amountCell = String(row[dailyCol] ?? "").trim()
    const cumCell = String(row[cumCol] ?? "").trim()
    if (!amountCell) {
      if (cumCell) gaps.push({ contractor, cumulativeOnFile: cumCell })
      continue
    }
    const amt = parseAmount(amountCell)
    if (amt === null) continue
    const cum = cumCell ? parseAmount(cumCell) : null
    if (contractor === "OGDCL") {
      ogdclAmount = amt
      ogdclCumulative = cum
    } else if (contractor === "MUD_CONTRACTOR") {
      mudExtras.push({ amount: amt, cumulative: cum })
    } else {
      secondAmount = amt
      secondCumulative = cum
      secondLabel = rawLabel
    }
  }

  let mudTotal = mudAmount
  // With the engineer row blank, the SLB line's own cumulative is the whole SLB cumulative, so the base is 0.
  let mudTotalCumulative: number | null = mudCumulative ?? (mudDailyCell === "" && mudCumCell === "" ? 0 : null)
  for (const x of mudExtras) {
    mudTotal += x.amount
    mudTotalCumulative = mudTotalCumulative !== null && x.cumulative !== null ? mudTotalCumulative + x.cumulative : null
  }
  const result: ExtractedRow[] = [{ contractor: "MUD_CONTRACTOR", sourceLabel: mudLabel, amount: mudTotal, cumulative: mudTotalCumulative }]
  if (ogdclAmount !== null) result.push({ contractor: "OGDCL", sourceLabel: "OGDCL", amount: ogdclAmount, cumulative: ogdclCumulative })
  if (secondAmount !== null) result.push({ contractor: "SECOND_CONTRACTOR", sourceLabel: secondLabel, amount: secondAmount, cumulative: secondCumulative })
  return { rows: result, gaps }
}

type CostOwner = "OGDCL" | "MUD" | "SECOND" | "TOTAL"

function classifyCostOwner(label: string): CostOwner {
  if (/total/i.test(label)) return "TOTAL"
  if (/ogdc/i.test(label)) return "OGDCL"
  if (!/[a-z]/i.test(label) || /slb|sc?hlumberger|swaco|saeco/i.test(label)) return "MUD"
  return "SECOND"
}

/** Vertical layout used by some WBM templates instead of a single "Daily cost / Cumulative
 *  Cost" column pair: each cost is its own labelled line ("Daily SLB Cost", "Cumulative OGDC
 *  Cost", "Dialy Cost ogdcl", …) with the amount in the cell to the right of the label.
 *  Only the mud contractor and OGDCL appear in this layout. */
function extractVerticalCost(rows: unknown[][]): { rows: ExtractedRow[]; gaps: ExtractedGap[] } | { error: string } {
  const headerRow = rows.findIndex((row) => row.some((c) => /^m-i engineer$/i.test(String(c ?? "").trim())))
  if (headerRow < 0) return { error: 'Could not find the "Daily cost / Cumulative Cost" breakdown on the WBM sheet.' }

  const daily: Partial<Record<"MUD_CONTRACTOR" | "OGDCL", number>> = {}
  const cumulative: Partial<Record<"MUD_CONTRACTOR" | "OGDCL", number>> = {}
  for (let r = headerRow + 1; r < Math.min(rows.length, headerRow + 12); r++) {
    const row = rows[r] ?? []
    let labelCol = -1
    for (let c = 5; c <= 7; c++) {
      if (/[a-z]/i.test(String(row[c] ?? ""))) {
        labelCol = c
        break
      }
    }
    if (labelCol < 0) continue
    const label = String(row[labelCol]).trim()
    if (/total/i.test(label)) continue
    const kind = /cumm?ulative/i.test(label) ? "cumulative" : /daily|dialy/i.test(label) ? "daily" : null
    if (!kind) continue
    let amount: number | null = null
    for (let c = labelCol + 1; c < row.length; c++) {
      const text = String(row[c] ?? "").trim()
      if (text) {
        amount = parseAmount(text)
        break
      }
    }
    if (amount === null) continue
    const owner = /ogdc/i.test(label) ? "OGDCL" : "MUD_CONTRACTOR"
    if (kind === "daily") daily[owner] = amount
    else cumulative[owner] = amount
  }

  if (daily.MUD_CONTRACTOR === undefined && daily.OGDCL === undefined) {
    return { error: "Could not read the daily cost lines on the WBM sheet." }
  }
  return {
    rows: [
      { contractor: "MUD_CONTRACTOR", sourceLabel: "SLB", amount: daily.MUD_CONTRACTOR ?? 0, cumulative: cumulative.MUD_CONTRACTOR ?? null },
      { contractor: "OGDCL", sourceLabel: "OGDCL", amount: daily.OGDCL ?? 0, cumulative: cumulative.OGDCL ?? null },
    ],
    gaps: [],
  }
}

/** The DMR sheet's "Eng / Prod cost" block carries an "Ogdcl Cost" line: its daily figure sits in
 *  the column under "Eng / Prod cost" and its cumulative under "Daily/Cum Cost". Reports whose OBM
 *  sheet has no OGDCL line for the day still show the day's OGDCL figure here, so this is the
 *  fallback source for OGDCL. Returns null when the line has no daily figure (cumulative only). */
function extractDmrSheetOgdcl(rows: unknown[][]): { amount: number; cumulative: number | null } | null {
  for (const row of rows) {
    const idx = row.findIndex((c) => /^ogdcl\s*cost$/i.test(String(c ?? "").trim()))
    if (idx < 0) continue
    const amount = parseAmount(String(row[idx + 1] ?? "").trim())
    if (amount === null || String(row[idx + 1] ?? "").trim() === "") return null
    const cumText = String(row[idx + 3] ?? "").trim()
    return { amount, cumulative: cumText ? parseAmount(cumText) : null }
  }
  return null
}

/** The DMR sheet's cost block for reports that have no WBM/OBM sheet: the "Eng / Prod cost"
 *  (daily) and "Daily/Cum Cost" (cumulative) columns, with the mud (SLB) figure on the engineer
 *  rows, then an "Ogdcl Cost" line and a "Midgard Cost" line (cumulative only in these reports). */
interface DmrSheetCost {
  mud: { amount: number; cumulative: number | null } | null
  ogdcl: { amount: number | null; cumulative: number | null } | null
  midgardCumulative: string | null
}

function extractDmrSheetCostBlock(rows: unknown[][]): DmrSheetCost | null {
  const isEngHeader = (c: unknown) => /^eng\s*\/\s*prod\s*cost$/i.test(String(c ?? "").trim())
  const headerRow = rows.findIndex((row) => row.some(isEngHeader))
  if (headerRow < 0) return null
  const engCol = rows[headerRow].findIndex(isEngHeader)
  const cumCol = rows[headerRow].findIndex((c, i) => i > engCol && /cum/i.test(String(c ?? "")))
  if (cumCol < 0) return null
  const cell = (r: number, c: number) => String(rows[r]?.[c] ?? "").trim()
  const lineRow = (re: RegExp) => rows.findIndex((row, r) => r > headerRow && row.some((c) => re.test(String(c ?? "").trim())))

  const endOfEngineers = (() => {
    const ogdclLine = lineRow(/^(ogdcl|midgard)\s*cost$|^total\s*cost$/i)
    return ogdclLine > 0 ? ogdclLine : Math.min(rows.length, headerRow + 6)
  })()
  let daily = 0
  let cumulative: number | null = null
  let engineers = 0
  for (let r = headerRow + 1; r < endOfEngineers; r++) {
    if (!rows[r].some((c) => String(c ?? "").trim() !== "")) continue
    engineers++
    daily += parseAmount(cell(r, engCol)) ?? 0
    const cum = parseAmount(cell(r, cumCol))
    if (cum !== null && cum !== 0) cumulative = Math.max(cumulative ?? 0, cum)
  }
  const mud = engineers > 0 ? { amount: Math.round(daily * 100) / 100, cumulative } : null

  let ogdcl: DmrSheetCost["ogdcl"] = null
  const ogdclRow = lineRow(/^ogdcl\s*cost$/i)
  if (ogdclRow >= 0) {
    const d = cell(ogdclRow, engCol)
    const c = cell(ogdclRow, cumCol)
    if (d || c) ogdcl = { amount: d ? parseAmount(d) : null, cumulative: c ? parseAmount(c) : null }
  }
  const midgardRow = lineRow(/^midgard\s*cost$/i)
  const midgardCumulative = midgardRow >= 0 ? cell(midgardRow, cumCol) || null : null
  return { mud, ogdcl, midgardCumulative }
}

/** Day to day for the cumulative-carrying series (SLB and OGDCL). Each report's amount is the change
 *  in its cumulative since the previous kept report of the same well and contractor. The first kept
 *  report is the baseline and posts its own daily figure, not its running total, because the history
 *  before it is not in the batch. A report whose cumulative reads 0 or goes back, or that shares a
 *  date with a different cumulative, is left out and reported, so one bad cell cannot reset the chain. */
/** The running total spent before the first report of a series in this batch (its cumulative less its own
 *  daily figure), offered as an optional entry dated the day before that report. Nothing is posted unless
 *  the importer chooses to add it. */
export interface DmrBaseline {
  contractor: DmrContractor
  wellName: string
  /** The day before the series' first report in this batch. */
  entryDate: string
  /** The first report's own daily figure, which is posted on its date. */
  dailyAmount: number
  /** The running total on the first report's date, as the report shows it. */
  cumulative: number
  /** The amount of the baseline: cumulative less the daily figure. */
  amount: number
  fileName: string
}

function applyDayToDay(rows: DmrImportRow[]): { rows: DmrImportRow[]; skipped: DmrImportError[]; baselines: DmrBaseline[] } {
  const skipped: DmrImportError[] = []
  const baselines: DmrBaseline[] = []
  const groups = new Map<string, DmrImportRow[]>()
  for (const r of rows) {
    const key = normalizeWellName(r.wellName)
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const isSeries = (r: DmrImportRow) => (r.contractor === "OGDCL" || r.contractor === "MUD_CONTRACTOR") && r.cumulative !== null
  const out: DmrImportRow[] = []
  for (const group of groups.values()) {
    const others = group.filter((r) => !isSeries(r))
    const series = new Map<DmrContractor, DmrImportRow[]>()
    for (const r of group.filter(isSeries)) series.set(r.contractor, [...(series.get(r.contractor) ?? []), r])
    for (const [contractor, reports] of series) {
      const label = contractor === "OGDCL" ? "OGDCL" : "SLB"
      const sorted = [...reports].sort((a, b) => a.entryDate.localeCompare(b.entryDate) || (a.cumulative as number) - (b.cumulative as number))
      const chain: DmrImportRow[] = []
      for (const r of sorted) {
        const cum = r.cumulative as number
        // A zero cumulative is not a reading of the running total (it is a blank or unfilled cell). Letting
        // it become the baseline would post the whole running total as the next day's spend.
        if (cum <= 0.005) {
          skipped.push({ fileName: r.fileName, error: `${label} cumulative reads 0, so this report is left out of the day-to-day ${label} figures.` })
          continue
        }
        const prev = chain[chain.length - 1]
        if (prev && prev.entryDate === r.entryDate) {
          if (Math.abs(cum - (prev.cumulative as number)) > 0.005)
            skipped.push({ fileName: r.fileName, error: `${label} cumulative for ${r.entryDate} differs from another report on the same date, so this report is left out of the day-to-day ${label} figures.` })
          continue
        }
        if (prev && cum < (prev.cumulative as number) - 0.005) {
          skipped.push({ fileName: r.fileName, error: `${label} cumulative (${cum}) is lower than the previous report's (${prev.cumulative}), so this report is left out of the day-to-day ${label} figures.` })
          continue
        }
        // The first kept report is the baseline. It posts its own daily figure, not its running total:
        // the history before it is not in this batch, so the total would be counted as one day's spend.
        // Every later report posts the change in cumulative since the previous kept report.
        const amount = prev ? Math.round((cum - (prev.cumulative as number)) * 100) / 100 : r.amount
        if (!prev) {
          const baseline = Math.round((cum - r.amount) * 100) / 100
          if (baseline > 0.005)
            baselines.push({ contractor, wellName: r.wellName, entryDate: addDays(r.entryDate, -1), dailyAmount: r.amount, cumulative: cum, amount: baseline, fileName: r.fileName })
        }
        chain.push({ ...r, amount })
      }
      out.push(...chain)
    }
    out.push(...others)
  }
  return { rows: out, skipped, baselines }
}

/** One-off catch-ups for wells whose early daily reports can't be read. Each is a cost the rig's
 *  cumulative figures show but no daily report carries, posted as a single entry on the date given.
 *  Keyed by the well name (matched with normalizeWellName, so spelling and leading zeros don't
 *  matter). Posted only when that well is in the batch. OGDCL history no longer needs a catch-up:
 *  the day-to-day OGDCL figures carry it (see applyDayToDay). */
const CATCH_UP_ENTRIES: { well: string; entryDate: string; contractor: DmrContractor; sourceLabel: string; amount: number; note: string }[] = [
  {
    well: "CHAKAR DEEP-01",
    entryDate: "2026-10-08",
    contractor: "SECOND_CONTRACTOR",
    sourceLabel: "Midgard catch-up",
    amount: 11315.37,
    note: "Midgard catch-up, posted on 8 Oct 2026. Midgard Cost cumulative on the DMR sheet has no daily figure (DMR#1-12 sheets could not be read).",
  },
]

/** The WBM sheet carries two free-text narrative blocks, one row apart from their own
 *  labels in the same column ("REMARKS AND TREATMENT" — the mud engineer's chemical
 *  treatment log — and a separate "REMARKS" block — the rig's own operations/activity
 *  summary, e.g. "CONTINUED WORK ON STUCK STRING..."). Both are attached to every
 *  contractor row for that day (not just one), since they describe the day/activity as a
 *  whole rather than any single contractor's billing — this is what lets a later reader
 *  see WHY a day's cost was high, not just what it was. Neither block is guaranteed to be
 *  present in every report template, so an empty string means "not found," not an error. */
function extractRemarks(rows: unknown[][]): string {
  let treatment = ""
  let operations = ""
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    for (let c = 0; c < row.length; c++) {
      const label = String(row[c] ?? "").trim().toUpperCase()
      if (label === "REMARKS AND TREATMENT") treatment = String(rows[r + 1]?.[c] ?? "").trim()
      else if (label === "REMARKS") operations = String(rows[r + 1]?.[c] ?? "").trim()
    }
  }
  const parts: string[] = []
  if (operations) parts.push(operations)
  if (treatment) parts.push(`Mud Treatment: ${treatment}`)
  return parts.join("\n\n")
}

const MONTH_NUMBERS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

/** Reads the whole-month grid out of a "DATE WISE CONSUMPTION" sheet — one row per
 *  chemical, a column per day-of-month, and two roll-up rows giving that day's OGDCL and
 *  contractor cost directly. See the file-level comment above for the shape. */
function extractMonthlyChemicalCosts(
  rows: unknown[][]
):
  | {
      wellLabel: string
      contractorLabel: string
      year: number
      monthNum: number
      monthLabel: string
      days: { entryDate: string; ogdcl: number | null; contractor: number | null }[]
    }
  | { error: string } {
  const titleRow = rows.find((row) => row.some((c) => /for the month of/i.test(String(c ?? ""))))
  if (!titleRow) return { error: 'Could not find the "FOR THE MONTH OF ..." title on this sheet.' }
  const titleText = titleRow.map((c) => String(c ?? "")).join(" ")
  const monthMatch = titleText.match(/for the month of\s+([a-z]+)-(\d{4})/i)
  const monthNum = monthMatch ? MONTH_NUMBERS[monthMatch[1].toLowerCase()] : undefined
  if (!monthMatch || !monthNum) return { error: 'Could not read the month/year out of this sheet\'s "FOR THE MONTH OF ..." title.' }
  const year = Number(monthMatch[2])
  const wellMatch = titleText.match(/at well\s+([a-z0-9-]+)/i)
  const wellLabel = wellMatch ? wellMatch[1] : ""

  let headerRow = -1
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    const hasChemicals = row.some((c) => String(c ?? "").trim().toLowerCase() === "chemicals")
    const hasUnit = row.some((c) => String(c ?? "").trim().toLowerCase() === "unit")
    if (hasChemicals && hasUnit) {
      headerRow = r
      break
    }
  }
  if (headerRow < 0) return { error: "Could not find the CHEMICALS/Unit header row on this sheet." }

  const DAY_START_COL = 3 // S.No., CHEMICALS, Unit, then day 1..N
  const daysInMonth = new Date(year, monthNum, 0).getDate()

  let ogdclRow = -1
  let contractorRow = -1
  let contractorLabel = ""
  for (let r = headerRow + 1; r < rows.length; r++) {
    const label = String(rows[r]?.[1] ?? "").trim()
    if (!label) continue
    const up = label.toUpperCase()
    // Stop before the "TOTAL DAILY COST OF OGDCL + <contractor> (...)" combined row — it
    // contains both "DAILY COST" and "OGDCL" too, and would otherwise overwrite the real
    // OGDCL-only row above it since it's encountered later in the same scan.
    if (up.startsWith("TOTAL")) break
    if (!up.includes("DAILY COST")) continue
    if (up.includes("OGDCL")) ogdclRow = r
    else if (/SCHL?UMBERGER|SWAC?O/i.test(up)) {
      contractorRow = r
      contractorLabel = label
    }
  }
  if (ogdclRow < 0 && contractorRow < 0) {
    return { error: 'Could not find a "DAILY COST OGDCL ..." or contractor daily-cost roll-up row on this sheet.' }
  }

  const days: { entryDate: string; ogdcl: number | null; contractor: number | null }[] = []
  for (let d = 1; d <= daysInMonth; d++) {
    const col = DAY_START_COL + d - 1
    const ogdclCell = ogdclRow >= 0 ? String(rows[ogdclRow]?.[col] ?? "").trim() : ""
    const contractorCell = contractorRow >= 0 ? String(rows[contractorRow]?.[col] ?? "").trim() : ""
    if (!ogdclCell && !contractorCell) continue
    days.push({
      entryDate: `${year}-${String(monthNum).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      ogdcl: ogdclCell ? parseAmount(ogdclCell) : null,
      contractor: contractorCell ? parseAmount(contractorCell) : null,
    })
  }
  return { wellLabel, contractorLabel, year, monthNum, monthLabel: monthMatch[1], days }
}

/** One day's measured depth and TVD for the well, read from the report's "Depth/TVD" line
 *  (OBM sheet: "400 m/400 m"; a bare "2450" is taken as both MD and TVD). */
export interface DmrDepth {
  fileName: string
  entryDate: string
  wellName: string
  depthMd: number
  depthTvd: number
  /** Bit size in use that day from the drilling assembly, e.g. "12-1/4 in"; "" when the report has none. */
  holeSize: string
  /** Deepest casing run in the CASING block, e.g. "13.375 in" (the current shoe); "" when none. */
  casingSize: string
}

/** Pulls the MD and TVD numbers from the depth cell on a WBM or OBM sheet. The label is "Depth/TVD :"
 *  on most templates and "MD/TVD/BIT:" on others. A label whose next cell has no number (the "m" unit
 *  under the mud-properties "Depth/TVD" row) is skipped, and the search goes on to the next label. */
export function extractDepth(rows: unknown[][]): { md: number; tvd: number } | null {
  const label = /^(depth(\s*\/\s*tvd)?|md\s*\/\s*tvd|total\s*depth)(\s*\/\s*bit)?\s*:?$/i
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      if (!label.test(String(row[i] ?? "").trim())) continue
      for (let j = i + 1; j < row.length; j++) {
        const v = String(row[j] ?? "").trim()
        if (v === "") continue
        const numbers = (v.replace(/,/g, "").match(/\d+(\.\d+)?/g) ?? []).map(Number)
        if (numbers.length) return { md: numbers[0], tvd: numbers[1] ?? numbers[0] }
        break
      }
    }
  }
  return null
}

/** Bit size in use from a WBM or OBM sheet's drilling assembly, e.g. "26 in Bit" or "Bit: 26in".
 *  Only the short cells in the first two columns are read, so a bit named in the long remarks
 *  text is ignored. The bit sits at the bottom of the assembly, so the last match wins. */
export function extractHoleSize(rows: unknown[][]): string {
  // The Activity line names the hole being drilled ("Drilling 12-1/4\" in Progress", "Drilling 17 1/2\" Hole").
  const activity = findLabelValue(rows, /^activity\s*:?$/i) ?? ""
  const drilling = activity.match(/\b(?:drilling|drilled|drill|ream(?:ing)?|reamed|section)\s+(\d+(?:\.\d+)?(?:\s*-\s*\d+\/\d+|\s+\d+\/\d+)?)\s*(?:"|”|″|in\b|inch)/i)
  if (drilling) return `${drilling[1].replace(/\s+/g, "-")} in`
  const afterSize = /(\d+(?:\s*-\s*\d+\/\d+|\.\d+)?)\s*(?:in\b|”|"|″)\s*bit\b/i
  const beforeSize = /\bbit\s*:?\s*(\d+(?:\s*-\s*\d+\/\d+|\.\d+)?)\s*(?:in\b|”|"|″)/i
  let found = ""
  for (const row of rows) {
    for (const cell of row.slice(0, 2)) {
      const text = String(cell ?? "").trim()
      if (!text || text.length > 60) continue
      const m = text.match(afterSize) ?? text.match(beforeSize)
      if (m) found = `${m[1].replace(/\s+/g, "")} in`
    }
  }
  return found || extractAssemblyBitSize(rows)
}

/** Bit size from the DRILLING ASSEMBLY block on the daily morning report: the bit is the last line of
 *  the block and reads on its own, e.g. "17.5in" or "12 1/4in". Only that column is read, so the
 *  CASING and MUD VOLUME columns beside it are ignored, and lines such as "5 in HWDP" or
 *  "9.5 in Drill Collar" do not match because they carry more text than the size. */
function extractAssemblyBitSize(rows: unknown[][]): string {
  const isHeader = (c: unknown) => /^drilling\s*assembly\s*:?$/i.test(String(c ?? "").trim())
  const h = rows.findIndex((row) => row.some(isHeader))
  if (h < 0) return ""
  const col = rows[h].findIndex(isHeader)
  const bitLine = /^(\d+(?:\.\d+)?(?:\s*-\s*\d+\/\d+|\s+\d+\/\d+)?)\s*(?:in|inch|inches|"|”|″)\.?$/i
  // A bit with its type after the size, e.g. "8.5in RR PDC (616)". Drill collars and pipe do not match.
  const bitWithType = /^(\d+(?:\.\d+)?(?:\s*-\s*\d+\/\d+|\s+\d+\/\d+)?)\s*(?:in|inch|inches|"|”|″)\s+.*\b(?:pdc|bit|rr|tri-?cone|roller|core|mill|bi-?center)\b/i
  let found = ""
  for (let r = h + 1; r < Math.min(rows.length, h + 30); r++) {
    const row = rows[r] ?? []
    if (row.some((c) => /^(casing|mud\s*volume|circulation\s*data)\b/i.test(String(c ?? "").trim()))) break
    for (const line of String(row[col] ?? "").split(/\r?\n/)) {
      const m = line.trim().match(bitLine) ?? line.trim().match(bitWithType)
      if (m) found = `${m[1].replace(/\s*-\s*/g, "-").replace(/\s+/g, "-")} in`
    }
  }
  return found
}

/** Every casing run listed in the CASING block with its shoe depth, e.g.
 *  "20 in @594 m; 13.375 in @1458 m". The hole sections are worked out from these shoes. */
export function extractCasingSchedule(rows: unknown[][]): string {
  const runs: string[] = []
  for (const row of rows) {
    for (const cell of row.slice(0, 4)) {
      const text = String(cell ?? "").trim()
      if (!text || text.length > 80) continue
      // A casing ("csg" or "casing") or a liner, e.g. "20 in csg @300 m (300 TVD)" or "7 in liner @2690 m (2690 TVD)".
      const m = text.match(/(\d+(?:\.\d+)?)\s*(?:in|"|”|″)\s*(?:csg|casing|liner)\b[^@]*@\s*(\d+(?:\.\d+)?)/i)
      if (!m) continue
      const run = `${m[1]} in @${m[2]} m`
      if (!runs.includes(run)) runs.push(run)
    }
  }
  return runs.join("; ")
}

/** OGDCL "DAILY MORNING REPORT" layout (the DMR sheet of Kal-04 reports from October on): the cost
 *  lines are chemical costs, "SLB. CHEM DAILY COST $" and "OGDCL CHEM. DAILY COST $", with the amount
 *  in the cell to the right of the label. Its cumulatives are chemical-only, so they are not used to
 *  chain the day-to-day figures; each day's amount is imported as it stands. */
function isMorningReport(rows: unknown[][]): boolean {
  return rows.some((row) => row.some((c) => /^slb\.?\s*chem\.?\s*daily\s*cost/i.test(String(c ?? "").trim())))
}

function morningCostLine(rows: unknown[][], re: RegExp): number | null {
  for (const row of rows) {
    const idx = row.findIndex((c) => re.test(String(c ?? "").trim()))
    if (idx < 0) continue
    for (let j = idx + 1; j < row.length; j++) {
      const text = String(row[j] ?? "").trim()
      if (text === "") continue
      return parseAmount(text)
    }
  }
  return null
}

/** The casing table on the daily morning report: "SIZE (INCH)" beside "SHOE AT (M)", one size per
 *  row. Mixed sizes ("13 3/8") are read as decimals, and a liner's shoe/top range ("2350-2688") uses
 *  its deepest figure. Returns the same schedule text as extractCasingSchedule. */
export function extractMorningCasing(rows: unknown[][]): string {
  const h = rows.findIndex((row) => row.some((c) => /^size\s*\(inch\)$/i.test(String(c ?? "").trim())))
  if (h < 0) return ""
  const sizeCol = rows[h].findIndex((c) => /^size\s*\(inch\)$/i.test(String(c ?? "").trim()))
  const shoeCol = rows[h].findIndex((c, i) => i > sizeCol && /^shoe\s*at/i.test(String(c ?? "").trim()))
  if (shoeCol < 0) return ""
  const runs: string[] = []
  for (let r = h + 1; r < Math.min(rows.length, h + 9); r++) {
    const sizeText = String(rows[r]?.[sizeCol] ?? "").trim()
    const shoeText = String(rows[r]?.[shoeCol] ?? "").trim()
    const mixed = sizeText.match(/^(\d+)\s+(\d+)\/(\d+)$/)
    const plain = sizeText.match(/^(\d+(?:\.\d+)?)/)
    const size = mixed ? Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]) : plain ? Number(plain[1]) : null
    const depths = (shoeText.replace(/,/g, "").match(/\d+(\.\d+)?/g) ?? []).map(Number)
    if (size === null || !depths.length) continue
    const run = `${size} in @${Math.max(...depths)} m`
    if (!runs.includes(run)) runs.push(run)
  }
  return runs.join("; ")
}

/** The BIT line of the daily morning report, e.g. "BIT | 26" (the bit in use, in inches). The hole size
 *  on this layout is not in an Activity line or a drilling-assembly block, so this is the source for it. */
function extractMorningBitSize(rows: unknown[][]): string {
  for (const row of rows) {
    const idx = row.findIndex((c) => /^bit$/i.test(String(c ?? "").trim()))
    if (idx < 0) continue
    const text = String(row.slice(idx + 1).find((c) => String(c ?? "").trim() !== "") ?? "").trim()
    const m = text.match(/^(\d+(?:\.\d+)?(?:\s+\d+\/\d+)?)/)
    // A bit above 36 in is not a bit: the field team has typed the day's depth (124) in this cell on some reports.
    if (m && Number(m[1].split(/\s+/)[0]) <= 36) return `${m[1].replace(/\s+/g, "-")} in`
    return ""
  }
  return ""
}

/** Reads one day from the daily morning report layout: the cost rows and the depth/casing reading.
 *  Each contractor's amount is its DAILY cost cell. The sheet's CUMMULATIVE cell for the same
 *  contractor is carried as reportedCumulative and checked against the daily figure in
 *  applyReportedCumulative. The depth is the TOTAL DEPTH block, not the "DEPTH (M)" row beneath the
 *  drilling data, which the field team does not always update (it stayed at 54 m while the total
 *  depth was 124 m and then 206 m). */
function parseMorningReport(fileName: string, entryDate: string, rows: unknown[][]): { rows: DmrImportRow[]; gaps: DmrGap[]; depths: DmrDepth[] } {
  const wellName = findLabelValue(rows, /^well\s*name\s*:?$/i) ?? ""
  const mud = morningCostLine(rows, /^slb\.?\s*chem\.?\s*daily\s*cost/i) ?? 0
  const ogdcl = morningCostLine(rows, /^ogdcl\s*chem\.?\s*daily\s*cost/i) ?? 0
  const mudReported = morningCostLine(rows, /^slb\.?\s*chem\.?\s*cumm?\.?\s*cost/i)
  const ogdclReported = morningCostLine(rows, /^ogdcl\s*chem\.?\s*cumm?ulative\s*cost/i)
  const base = { fileName, entryDate, wellName, remarks: "", cumulative: null }
  const out: DmrImportRow[] = [
    { ...base, contractor: "MUD_CONTRACTOR", sourceLabel: "SLB", amount: mud, reportedCumulative: mudReported },
    { ...base, contractor: "OGDCL", sourceLabel: "OGDCL", amount: ogdcl, reportedCumulative: ogdclReported },
  ]
  const depth = extractDepth(rows)
  const depths: DmrDepth[] = depth
    ? [{
        fileName, entryDate, wellName, depthMd: depth.md, depthTvd: depth.tvd,
        holeSize: extractHoleSize(rows) || extractMorningBitSize(rows),
        casingSize: extractMorningCasing(rows),
      }]
    : []
  return { rows: out, gaps: [], depths }
}

/** On the daily morning report a contractor's running total only moves when it spends. So when a
 *  report's running total is the same as the previous report's for the same well and contractor,
 *  its daily figure is a stale copy of an earlier day and is left out (amount set to 0, reported in
 *  the errors list). A day whose running total moved keeps its own daily figure, so that a real
 *  mismatch is shown by computeCumulativeChecks rather than overwritten. A running total of 0 is a
 *  blank cell and is not compared. The first report in the batch has nothing to compare with and
 *  keeps its daily figure. */
function applyReportedCumulative(rows: DmrImportRow[]): { rows: DmrImportRow[]; skipped: DmrImportError[] } {
  const skipped: DmrImportError[] = []
  const stale = new Set<DmrImportRow>()
  const groups = new Map<string, DmrImportRow[]>()
  for (const r of rows) {
    if (r.cumulative !== null || !r.reportedCumulative || r.reportedCumulative <= 0.005) continue
    const key = `${normalizeWellName(r.wellName)}|${r.contractor}`
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  for (const group of groups.values()) {
    const byDate = new Map<string, DmrImportRow>()
    for (const r of group) if (!byDate.has(r.entryDate)) byDate.set(r.entryDate, r)
    const sorted = Array.from(byDate.values()).sort((a, b) => a.entryDate.localeCompare(b.entryDate))
    const label = group[0].contractor === "OGDCL" ? "OGDCL" : "SLB"
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]
      const cur = sorted[i]
      const moved = (cur.reportedCumulative as number) - (prev.reportedCumulative as number)
      if (Math.abs(moved) > 0.005 || cur.amount <= 0.005) continue
      stale.add(cur)
      skipped.push({
        fileName: cur.fileName,
        error: `${label} running total is ${cur.reportedCumulative} on ${cur.entryDate}, the same as the previous report, so the daily ${label} figure of ${cur.amount} is treated as a stale copy and left out. Check the source report.`,
      })
    }
  }
  return { rows: rows.map((r) => (stale.has(r) ? { ...r, amount: 0 } : r)), skipped }
}

async function parseOneFile(file: File): Promise<{ rows: DmrImportRow[]; gaps: DmrGap[]; depths: DmrDepth[] } | DmrImportError> {
  try {
    const XLSX = await import("xlsx")
    const buf = await file.arrayBuffer()
    const wb = XLSX.read(buf, { type: "array" })
    // "OBM" is the same per-day cost layout as "WBM" (same "Daily cost / Cumulative Cost"
    // header and "OGDCL Cost" row), just a different sheet name in the OBM-template reports
    // (seen from 26-Jul onward on Gurgalot X-1).
    const wbmSheetName = wb.SheetNames.find((s) => /^(wbm|obm)$/i.test(s))
    // From 19-Nov some reports drop the WBM sheet and keep the same "Daily cost / Cumulative Cost"
    // block on the DMR sheet. Read that block with the WBM parser when the DMR sheet carries it.
    const dmrSheetForCost = wb.SheetNames.find((s) => /^dmr$/i.test(s))
    const dmrRowsForCost = !wbmSheetName && dmrSheetForCost
      ? (XLSX.utils.sheet_to_json(wb.Sheets[dmrSheetForCost], { header: 1, raw: false, defval: "" }) as unknown[][])
      : []
    const dmrHasCostBlock = dmrRowsForCost.some((row) => row.some((c) => /^daily cost$/i.test(String(c ?? "").trim())))
    const costSheetName = wbmSheetName ?? (dmrHasCostBlock ? dmrSheetForCost : undefined)

    if (costSheetName) {
      const isObm = /^obm$/i.test(costSheetName)
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[costSheetName], { header: 1, raw: false, defval: "" }) as unknown[][]
      const wellName = findLabelValue(rows, /well name/i) ?? ""

      const dateCell = findLabelValue(rows, /^date\s*:?$/i) ?? ""
      const entryDate = dateFromFileName(file.name) ?? parseDayMonthYear(dateCell) ?? parseMonthDayYear(dateCell)
      if (!entryDate) return { fileName: file.name, error: "Could not determine a report date from the sheet or the filename." }

      const extracted = extractThreeWayCost(rows)
      if ("error" in extracted) return { fileName: file.name, error: extracted.error }
      // The mud cost line is always SLB, the first contractor, whatever text sits beside its amount.
      for (const r of extracted.rows) if (r.contractor === "MUD_CONTRACTOR") r.sourceLabel = "SLB"
      // The OBM sheet can leave OGDCL out for a day that the DMR sheet still reports; fall back to it.
      const dmrSheetName = wb.SheetNames.find((s) => /^dmr$/i.test(s))
      const extractedRows = [...extracted.rows]
      if (!extractedRows.some((r) => r.contractor === "OGDCL") && dmrSheetName) {
        const dmrRows = XLSX.utils.sheet_to_json(wb.Sheets[dmrSheetName], { header: 1, raw: false, defval: "" }) as unknown[][]
        const ogdcl = extractDmrSheetOgdcl(dmrRows)
        if (ogdcl) extractedRows.push({ contractor: "OGDCL", sourceLabel: "OGDCL", amount: ogdcl.amount, cumulative: ogdcl.cumulative })
      }
      // Tag OBM-sourced rows so anyone who later needs the individual OBM cost can see where
      // it came from. The OBM sheet only carries contractor-level totals, not per-product
      // costs, so the product breakdown has to be read from the source file itself.
      const obmTag = isObm ? `[Source: OBM sheet in ${file.name} — per-product costs are not itemised here]` : ""
      const baseRemarks = extractRemarks(rows)
      const remarks = [obmTag, baseRemarks].filter(Boolean).join("\n\n")

      const depth = extractDepth(rows)
      const depths: DmrDepth[] = depth
        ? [{ fileName: file.name, entryDate, wellName, depthMd: depth.md, depthTvd: depth.tvd, holeSize: extractHoleSize(rows), casingSize: extractCasingSchedule(rows) }]
        : []

      return {
        depths,
        rows: extractedRows.map((r) => ({
          fileName: file.name,
          entryDate,
          contractor: r.contractor,
          sourceLabel: r.sourceLabel,
          amount: r.amount,
          wellName,
          remarks,
          cumulative: r.cumulative,
        })),
        gaps: extracted.gaps.map((g) => ({
          fileName: file.name,
          entryDate,
          contractor: g.contractor,
          cumulativeOnFile: g.cumulativeOnFile,
        })),
      }
    }

    // DMR-sheet layout: a report with no WBM/OBM sheet keeps its cost block on the DMR sheet.
    const dmrSheetName = wb.SheetNames.find((s) => /^dmr$/i.test(s))
    const dmrRows = dmrSheetName
      ? (XLSX.utils.sheet_to_json(wb.Sheets[dmrSheetName], { header: 1, raw: false, defval: "" }) as unknown[][])
      : []
    if (isMorningReport(dmrRows)) {
      const dateCell = findLabelValue(dmrRows, /^date\s*:?$/i) ?? ""
      const morningDate = dateFromFileName(file.name) ?? parseDayMonthYear(dateCell) ?? parseMonthDayYear(dateCell)
      if (!morningDate) return { fileName: file.name, error: "Could not determine a report date from the sheet or the filename." }
      return parseMorningReport(file.name, morningDate, dmrRows)
    }
    const dmrCost = dmrRows.length ? extractDmrSheetCostBlock(dmrRows) : null
    if (dmrCost) {
      const rows = dmrRows
      const wellName = findLabelValue(rows, /well name/i) ?? ""
      const dateCell = findLabelValue(rows, /^date\s*:?$/i) ?? ""
      const entryDate = dateFromFileName(file.name) ?? parseDayMonthYear(dateCell) ?? parseMonthDayYear(dateCell)
      if (!entryDate) return { fileName: file.name, error: "Could not determine a report date from the sheet or the filename." }
      const base = { fileName: file.name, entryDate, wellName, remarks: "" }
      const out: DmrImportRow[] = []
      const gaps: DmrGap[] = []
      if (dmrCost.mud) out.push({ ...base, contractor: "MUD_CONTRACTOR", sourceLabel: "SLB", amount: dmrCost.mud.amount, cumulative: dmrCost.mud.cumulative })
      // OGDCL with a cumulative is kept even without a daily figure: the day-to-day pass sets its amount.
      if (dmrCost.ogdcl && (dmrCost.ogdcl.amount !== null || dmrCost.ogdcl.cumulative !== null))
        out.push({ ...base, contractor: "OGDCL", sourceLabel: "OGDCL", amount: dmrCost.ogdcl.amount ?? 0, cumulative: dmrCost.ogdcl.cumulative })
      if (dmrCost.midgardCumulative) gaps.push({ fileName: file.name, entryDate, contractor: "SECOND_CONTRACTOR", cumulativeOnFile: dmrCost.midgardCumulative })
      const depth = extractDepth(rows)
      const depths: DmrDepth[] = depth ? [{ fileName: file.name, entryDate, wellName, depthMd: depth.md, depthTvd: depth.tvd, holeSize: extractHoleSize(rows), casingSize: extractCasingSchedule(rows) }] : []
      return { rows: out, gaps, depths }
    }

    const monthlySheetName = wb.SheetNames.find((s) => /date\s*wise\s*consumption/i.test(s))
    if (monthlySheetName) {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[monthlySheetName], { header: 1, raw: false, defval: "" }) as unknown[][]
      const extracted = extractMonthlyChemicalCosts(rows)
      if ("error" in extracted) return { fileName: file.name, error: extracted.error }

      // The field team re-saves this same monthly-grid file daily without always updating
      // its own "FOR THE MONTH OF ..." title when the calendar rolls into a new month — seen
      // for real in a batch of Kal-04 files where every file from day 11 through day 30 of
      // July still read "JUNE-2026", silently posting three weeks of July spend under June
      // dates (and double-counting it against the correctly-titled month-end file). Caught
      // here by cross-checking the title's claimed month against the filename's own date
      // (±2 days' grace for legitimate month-boundary saves) instead of trusting the title
      // blindly — a stale title fails the whole file rather than importing under a silently
      // wrong month.
      const fnDate = dateFromFileName(file.name)
      if (fnDate) {
        const fn = new Date(`${fnDate}T00:00:00Z`).getTime()
        const monthStart = Date.UTC(extracted.year, extracted.monthNum - 1, 1)
        const monthEnd = Date.UTC(extracted.year, extracted.monthNum, 0)
        const GRACE_MS = 2 * 24 * 60 * 60 * 1000
        if (fn < monthStart - GRACE_MS || fn > monthEnd + GRACE_MS) {
          return {
            fileName: file.name,
            error: `Sheet title says "FOR THE MONTH OF ${extracted.monthLabel}-${extracted.year}" but the filename date is ${fnDate} — looks like a stale title in this source file. Skipped rather than importing under the wrong month; fix the sheet's title before retrying.`,
          }
        }
      }

      const outRows: DmrImportRow[] = []
      for (const d of extracted.days) {
        if (d.ogdcl !== null) {
          outRows.push({
            fileName: file.name,
            entryDate: d.entryDate,
            contractor: "OGDCL",
            sourceLabel: "OGDCL",
            amount: d.ogdcl,
            wellName: extracted.wellLabel,
            remarks: "",
            cumulative: null,
          })
        }
        if (d.contractor !== null) {
          outRows.push({
            fileName: file.name,
            entryDate: d.entryDate,
            contractor: "MUD_CONTRACTOR",
            sourceLabel: extracted.contractorLabel,
            amount: d.contractor,
            wellName: extracted.wellLabel,
            remarks: "",
            cumulative: null,
          })
        }
      }
      return { rows: outRows, gaps: [], depths: [] }
    }

    return { fileName: file.name, error: 'No "WBM", "OBM" or "DATE WISE CONSUMPTION" sheet found in this workbook.' }
  } catch (e) {
    return { fileName: file.name, error: e instanceof Error ? e.message : "Could not read this file." }
  }
}

/** Depth alone, for a report whose cost could not be read: the first sheet with a "Depth/TVD" line,
 *  dated from the filename. Returns null when the file has no such line or no date in its name. */
async function depthOnlyFromFile(file: File): Promise<DmrDepth | null> {
  try {
    const entryDate = dateFromFileName(file.name)
    if (!entryDate) return null
    const XLSX = await import("xlsx")
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" })
    for (const sheetName of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: "" }) as unknown[][]
      const depth = extractDepth(rows)
      if (!depth) continue
      const wellName = findLabelValue(rows, /well name/i) ?? ""
      return { fileName: file.name, entryDate, wellName, depthMd: depth.md, depthTvd: depth.tvd, holeSize: extractHoleSize(rows), casingSize: extractCasingSchedule(rows) }
    }
    return null
  } catch {
    return null
  }
}

function addDays(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

function daysBetween(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86400000)
}

/** A reconciliation whose per-missing-day rate exceeds this multiple of the contractor's
 *  own highest real single-day figure in the batch gets flagged implausible rather than
 *  offered as a clean suggestion — see DmrReconciliation.plausible. */
const PLAUSIBILITY_MULTIPLIER = 5

/** The running total a report gives for its contractor: the chained cumulative where the layout has one,
 *  otherwise the report's own running total (the morning report). A running total of 0 is a blank. */
function runningTotalOf(r: DmrImportRow): number | null {
  return r.cumulative ?? (r.reportedCumulative && r.reportedCumulative > 0.005 ? r.reportedCumulative : null)
}

/** Finds runs of missing report files per contractor (a gap of more than 1 calendar day
 *  between two dates this batch actually has data for) and proposes a lump-sum
 *  reconciliation for each — see DmrReconciliation's own doc comment for the math and why
 *  it's a suggestion, never auto-applied. Only proposed when both bracketing dates have a
 *  parsed Cumulative figure and the computed amount comes out positive — a non-positive
 *  result means the Cumulative column itself is inconsistent across that gap (the same
 *  unreliability DmrGap exists to avoid), so no suggestion is better than a wrong one. A
 *  positive amount can still be implausible (see PLAUSIBILITY_MULTIPLIER) — flagged, not
 *  dropped, so the human reviewing it can see it was considered and rejected on purpose. */
function computeReconciliations(rows: DmrImportRow[]): DmrReconciliation[] {
  // Never infer a gap from unrelated wells selected in the same file batch.
  if (new Set(rows.map((r) => r.wellName.trim().toLowerCase())).size > 1) return []
  const byContractor = new Map<DmrContractor, DmrImportRow[]>()
  for (const r of rows) {
    if (runningTotalOf(r) === null) continue
    const list = byContractor.get(r.contractor) ?? []
    list.push(r)
    byContractor.set(r.contractor, list)
  }

  const results: DmrReconciliation[] = []
  for (const [contractor, list] of byContractor) {
    // Use the first report for a date, matching the import preview's duplicate policy.
    const byDate = new Map<string, DmrImportRow>()
    for (const r of list) if (!byDate.has(r.entryDate)) byDate.set(r.entryDate, r)
    const sorted = Array.from(byDate.values()).sort((a, b) => a.entryDate.localeCompare(b.entryDate))

    // A reading that's followed by a LOWER cumulative is the untrustworthy one, not the
    // one after it (which is what returns the series to its real trend) — caught for real
    // on Sujawal's Second Contractor, where one report's cumulative spiked from ~$80K to
    // ~$611K then back down to ~$90K three reports later; the $611K reading fails this
    // check and gets excluded from being used as a bracket endpoint at all, rather than
    // letting a magnitude check alone try to catch whatever delta it produces (a spike
    // just large enough to clear that threshold would otherwise slip through).
    const untrustworthy = new Set<string>()
    for (let i = 0; i < sorted.length - 1; i++) {
      if ((runningTotalOf(sorted[i]) as number) > (runningTotalOf(sorted[i + 1]) as number)) untrustworthy.add(sorted[i].entryDate)
    }

    const maxObservedDaily = Math.max(0, ...sorted.map((r) => r.amount))

    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]
      const next = sorted[i]
      if (untrustworthy.has(prev.entryDate) || untrustworthy.has(next.entryDate)) continue
      const gapDays = daysBetween(prev.entryDate, next.entryDate)
      if (gapDays <= 1) continue // consecutive calendar days — no missing file between them

      const amount = (runningTotalOf(next) as number) - (runningTotalOf(prev) as number) - next.amount
      if (!(amount >= 0.005)) continue // inconsistent Cumulative across this gap (or nothing to recover) — don't guess

      const missingDays = gapDays - 1
      const impliedDailyRate = amount / missingDays
      const plausible = maxObservedDaily === 0 || impliedDailyRate <= maxObservedDaily * PLAUSIBILITY_MULTIPLIER

      results.push({
        contractor,
        gapStartDate: addDays(prev.entryDate, 1),
        gapEndDate: addDays(next.entryDate, -1),
        lastKnownDate: prev.entryDate,
        lastKnownCumulative: runningTotalOf(prev) as number,
        nextKnownDate: next.entryDate,
        nextKnownCumulative: runningTotalOf(next) as number,
        nextKnownDaily: next.amount,
        amount,
        missingDays,
        plausible,
      })
    }
  }
  return results
}

/** A report whose own Cumulative Cost moved by a different amount than its Daily Cost
 *  figure (between it and the previous report on the day before). The import posts the
 *  Daily figure, so when they disagree one of the two cells in the source file is wrong —
 *  the import shows these for a human to check rather than deciding which is right. */
export interface DmrCumulativeCheck {
  contractor: DmrContractor
  entryDate: string
  fileName: string
  dailyAmount: number
  cumulativeChange: number
  difference: number
}

/** Only consecutive calendar days are compared: across a missing report the cumulative
 *  change also contains the missing day's spend, so that case is left to the reconciliation
 *  suggestions instead of being reported as a mismatch. */
function computeCumulativeChecks(rows: DmrImportRow[]): DmrCumulativeCheck[] {
  if (new Set(rows.map((r) => r.wellName.trim().toLowerCase())).size > 1) return []
  const byContractor = new Map<DmrContractor, DmrImportRow[]>()
  for (const r of rows) {
    if (runningTotalOf(r) === null) continue
    const list = byContractor.get(r.contractor) ?? []
    list.push(r)
    byContractor.set(r.contractor, list)
  }
  const checks: DmrCumulativeCheck[] = []
  for (const [contractor, list] of byContractor) {
    const byDate = new Map<string, DmrImportRow>()
    for (const r of list) if (!byDate.has(r.entryDate)) byDate.set(r.entryDate, r)
    const sorted = Array.from(byDate.values()).sort((a, b) => a.entryDate.localeCompare(b.entryDate))
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]
      const next = sorted[i]
      if (daysBetween(prev.entryDate, next.entryDate) !== 1) continue
      const cumulativeChange = +((runningTotalOf(next) as number) - (runningTotalOf(prev) as number)).toFixed(2)
      const difference = +(cumulativeChange - next.amount).toFixed(2)
      if (Math.abs(difference) <= 0.05) continue
      checks.push({ contractor, entryDate: next.entryDate, fileName: next.fileName, dailyAmount: next.amount, cumulativeChange, difference })
    }
  }
  return checks.sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.contractor.localeCompare(b.contractor))
}

export async function parseDmrFiles(
  files: File[]
): Promise<{
  rows: DmrImportRow[]
  gaps: DmrGap[]
  errors: DmrImportError[]
  reconciliations: DmrReconciliation[]
  cumulativeChecks: DmrCumulativeCheck[]
  depths: DmrDepth[]
  baselines: DmrBaseline[]
}> {
  const results = await Promise.all(files.map(async (file) => ({ file, result: await parseOneFile(file) })))
  const rows: DmrImportRow[] = []
  const gaps: DmrGap[] = []
  const errors: DmrImportError[] = []
  const depths: DmrDepth[] = []
  for (const { file, result: r } of results) {
    if ("error" in r) {
      errors.push(r)
      // A report whose cost can't be read still has its depth; keep that so the depth is not lost.
      const depth = await depthOnlyFromFile(file)
      if (depth) depths.push(depth)
    } else {
      rows.push(...r.rows)
      gaps.push(...r.gaps)
      depths.push(...r.depths)
    }
  }
  // OGDCL and SLB are posted day to day from their cumulatives (see applyDayToDay).
  const dayToDay = applyDayToDay(rows)
  rows.splice(0, rows.length, ...dayToDay.rows)
  errors.push(...dayToDay.skipped)
  // Morning-report days: a stale daily copy (running total unchanged) is left out; see applyReportedCumulative.
  const reported = applyReportedCumulative(rows)
  rows.splice(0, rows.length, ...reported.rows)
  errors.push(...reported.skipped)
  // Catch-up entries (see CATCH_UP_ENTRIES) join the batch when their well is in it. They carry no
  // cumulative, so the reconciliation and cumulative checks below leave them out.
  for (const entry of CATCH_UP_ENTRIES) {
    const match = rows.find((r) => normalizeWellName(r.wellName) === normalizeWellName(entry.well))
    if (!match) continue
    rows.push({
      fileName: "Catch-up (not a daily report)",
      entryDate: entry.entryDate,
      contractor: entry.contractor,
      sourceLabel: entry.sourceLabel,
      amount: entry.amount,
      wellName: match.wellName,
      remarks: entry.note,
      cumulative: null,
    })
  }
  return { rows, gaps, errors, reconciliations: computeReconciliations(rows), cumulativeChecks: computeCumulativeChecks(rows), depths, baselines: dayToDay.baselines }
}

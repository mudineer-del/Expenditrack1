import { AlertTriangle, Upload } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  parseDmrFiles,
  buildDmrImportPlan,
  loggedAmountKey,
  type DmrContractor,
  type DmrGap,
  type DmrImportError,
  type DmrImportRow,
  type DmrCumulativeCheck,
  type DmrBaseline,
  type DmrDepth,
  type DmrReconciliation,
} from "@/lib/dmrImport"
import { fmtCurrency } from "@/lib/wellCost"
import { cn, errorMessage } from "@/lib/utils"
import type { WellCostCentre, WellCostTransaction } from "@/types/wellCost"
import { deepestCasing } from "@/types/wellDailyDepth"

const CONTRACTOR_LABELS: Record<DmrContractor, string> = {
  MUD_CONTRACTOR: "Mud Contractor",
  OGDCL: "OGDCL",
  SECOND_CONTRACTOR: "Second Contractor",
}
const CONTRACTORS: DmrContractor[] = ["OGDCL", "MUD_CONTRACTOR", "SECOND_CONTRACTOR"]

const IMPORT_STEPS = ["Choose files", "Review issues", "Map and confirm"]
const SKIP = "__skip__"


const STOP_WORDS = new Set(["cost", "the", "and"])

/** Source labels and cost centre Vendor fields spell the same names inconsistently across
 *  reports ("Shlumberger" missing the first C, "SWACO" vs. "SAECO" for the same Schlumberger
 *  business unit) — normalized to one spelling on both sides before matching so those
 *  variants don't silently defeat the auto-suggestion below. */
function normalizeVendorWord(w: string): string {
  if (/^sc?hlumberger$/.test(w)) return "schlumberger"
  if (/^swaco$|^saeco$/.test(w)) return "saeco"
  return w
}

/** Turns a batch of parsed rows' free-text source labels (e.g. "HARIS IMTIAZ 03305349738
 *  MIDGARD COST") into keywords a cost centre's Vendor field might match, so the mapping
 *  can be pre-filled — always just a suggestion, never trusted silently (the picker below
 *  is what actually decides). */
function keywordsFrom(rows: DmrImportRow[], contractor: DmrContractor): string[] {
  const words = new Set<string>()
  for (const r of rows) {
    if (r.contractor !== contractor) continue
    for (const w of r.sourceLabel.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/)) {
      if (w.length >= 3 && !STOP_WORDS.has(w)) words.add(normalizeVendorWord(w))
    }
  }
  return Array.from(words)
}

/** "3437 / 3373.3" (MD / TVD, in metres), or "—" when the report had no Depth/TVD cell. */
function fmtDepth(d: DmrDepth | undefined): string {
  if (!d) return "—"
  const f = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 })
  return `${f(d.depthMd)} / ${f(d.depthTvd)}`
}

function guessCostCentreId(costCentres: WellCostCentre[], keywords: string[]): string {
  if (!keywords.length) return ""
  const match = costCentres.find((c) => {
    const vendor = (c.vendor || "")
      .toLowerCase()
      .split(/[^a-z]+/)
      .map(normalizeVendorWord)
      .join(" ")
    return keywords.some((k) => vendor.includes(k))
  })
  return match?.id ?? ""
}

export function DmrImportDialog({
  open,
  onOpenChange,
  costCentres,
  wellName,
  wellCode,
  existingEntries,
  createdByName,
  onImport,
  onImportDepths,
  submitting = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Candidate targets for the three contractor slots — every cost centre in the service
   *  category this import was launched from. */
  costCentres: WellCostCentre[]
  wellName: string
  /** The "DATE WISE CONSUMPTION" format's title only carries a short well code/label (e.g.
   *  "KAL-04"), not the well's full display name — checked as an alternative match so that
   *  format doesn't flag every file as a well mismatch. */
  wellCode?: string
  /** Entries already logged for any of `costCentres` (so a re-import doesn't double-post a
   *  day already logged). */
  existingEntries: WellCostTransaction[]
  createdByName: string
  onImport: (rows: WellCostTransaction[]) => void
  /** Each report's Depth/TVD reading, with the Well Name written in that report. The page
   *  decides which well each one belongs to, so depth follows the report, not the cost
   *  centre this dialog was opened for. */
  onImportDepths?: (rows: DmrDepth[]) => void
    /** True while the bulk import request is in flight — blocks a second submit. */
  submitting?: boolean
}) {
  const [parsedRows, setParsedRows] = useState<DmrImportRow[]>([])
  const [gaps, setGaps] = useState<DmrGap[]>([])
  const [errors, setErrors] = useState<DmrImportError[]>([])
  const [reconciliations, setReconciliations] = useState<DmrReconciliation[]>([])
  const [cumulativeChecks, setCumulativeChecks] = useState<DmrCumulativeCheck[]>([])
  const [parsedDepths, setParsedDepths] = useState<DmrDepth[]>([])
  const [baselines, setBaselines] = useState<DmrBaseline[]>([])
  const [includeBaselines, setIncludeBaselines] = useState(false)
  const [acceptedReconciliations, setAcceptedReconciliations] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [fileCount, setFileCount] = useState(0)
  const [mapping, setMapping] = useState<Record<DmrContractor, string>>({ OGDCL: "", MUD_CONTRACTOR: "", SECOND_CONTRACTOR: "" })
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Pre-fill the mapping once from Vendor-field keyword matches, the first time a batch
  // parses — after that the user's own choices (including deliberately clearing one) win.
  useEffect(() => {
    if (!parsedRows.length) return
    setMapping((prev) => {
      if (prev.OGDCL || prev.MUD_CONTRACTOR || prev.SECOND_CONTRACTOR) return prev
      return {
        OGDCL: guessCostCentreId(costCentres, ["ogdcl"]),
        MUD_CONTRACTOR: guessCostCentreId(costCentres, keywordsFrom(parsedRows, "MUD_CONTRACTOR")),
        SECOND_CONTRACTOR: guessCostCentreId(costCentres, keywordsFrom(parsedRows, "SECOND_CONTRACTOR")),
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedRows])

  // Keyed by "costCentreId|entryDate" -> the existing entry, so a re-import can tell a
  // true duplicate (same day already logged, skip it) apart from a day that's already
  // logged but is missing the remarks a newer parse now carries — the source reports don't
  // change their own cost figures between passes, so this never touches amount/notes,
  // only backfills remarks that weren't captured the first time.
  const existingByKey = useMemo(() => {
    const m = new Map<string, WellCostTransaction>()
    for (const e of existingEntries) if (e.kind === "actual") m.set(`${e.costCentreId}|${e.entryDate}`, e)
    return m
  }, [existingEntries])

  const nonZeroRows = useMemo(() => parsedRows.filter((r) => r.amount > 0), [parsedRows])

  // Every date+amount already logged under any of the well's cost centres, so a row isn't
  // re-posted just because it's being mapped to a different one this time.
  const loggedAmounts = useMemo(
    () => new Set(existingEntries.filter((e) => e.kind === "actual").map((e) => loggedAmountKey(e.entryDate, Number(e.amount) || 0))),
    [existingEntries]
  )

  const plan = useMemo(
    () => buildDmrImportPlan(nonZeroRows, mapping, existingByKey, loggedAmounts),
    [nonZeroRows, mapping, existingByKey, loggedAmounts]
  )

  const importable = plan.filter((r) => r.status === "new" || r.status === "remarks-update")

  function reconciliationKey(r: DmrReconciliation): string {
    return `${r.contractor}|${r.gapEndDate}`
  }

  // Same already-logged check as the main plan, keyed by the lump-sum's own posting date
  // (gapEndDate) — re-opening this dialog after a reconciliation was already accepted
  // shouldn't offer to post it a second time.
  const reconciliationRows = useMemo(
    () =>
      reconciliations
        .filter((r) => mapping[r.contractor])
        .map((r) => ({
          ...r,
          alreadyLogged: existingByKey.has(`${mapping[r.contractor]}|${r.gapEndDate}`),
        }))
        .sort((a, b) => a.gapEndDate.localeCompare(b.gapEndDate)),
    [reconciliations, mapping, existingByKey]
  )
  const acceptedReconciliationRows = reconciliationRows.filter(
    (r) => !r.alreadyLogged && acceptedReconciliations.has(reconciliationKey(r))
  )

  // The optional cumulative baseline per mapped contractor (the running total before the batch's first
  // report). Listed always, posted only when the importer ticks the option.
  const baselineRows = useMemo(
    () =>
      baselines
        .filter((b) => mapping[b.contractor])
        .map((b) => ({ ...b, alreadyLogged: loggedAmounts.has(loggedAmountKey(b.entryDate, b.amount)) })),
    [baselines, mapping, loggedAmounts]
  )
  const baselinesToAdd = includeBaselines ? baselineRows.filter((b) => !b.alreadyLogged) : []

  // Latest report cumulative per mapped contractor, beside what the app already holds for
  // that cost centre. The gap is what this import would still need to account for.
  const reconciliationSummary = useMemo(
    () =>
      CONTRACTORS.filter((c) => mapping[c]).flatMap((c) => {
        const latest = parsedRows
          .filter((r) => r.contractor === c && r.cumulative !== null)
          .sort((a, b) => a.entryDate.localeCompare(b.entryDate))
          .at(-1)
        if (!latest) return []
        const appTotal = existingEntries
          .filter((e) => e.kind === "actual" && e.costCentreId === mapping[c])
          .reduce((s, e) => s + (Number(e.amount) || 0), 0)
        const reportCumulative = latest.cumulative as number
        return [{ contractor: c, latestDate: latest.entryDate, reportCumulative, appTotal: +appTotal.toFixed(2), difference: +(reportCumulative - appTotal).toFixed(2) }]
      }),
    [parsedRows, mapping, existingEntries]
  )

  function reset() {
    setParsedRows([])
    setGaps([])
    setErrors([])
    setReconciliations([])
    setCumulativeChecks([])
    setParsedDepths([])
    setBaselines([])
    setIncludeBaselines(false)
    setAcceptedReconciliations(new Set())
    setFileCount(0)
    setMapping({ OGDCL: "", MUD_CONTRACTOR: "", SECOND_CONTRACTOR: "" })
  }

  async function handleFiles(files: File[]) {
    setBusy(true)
    setFileCount(files.length)
    try {
      const {
        rows,
        gaps: parsedGaps,
        errors: parseErrors,
        reconciliations: parsedReconciliations,
        cumulativeChecks: parsedChecks,
        depths: parsedDepthRows,
        baselines: parsedBaselines,
      } = await parseDmrFiles(files)
      setBaselines(parsedBaselines)
      setParsedRows(rows)
      setGaps(parsedGaps)
      setErrors(parseErrors)
      setReconciliations(parsedReconciliations)
      setCumulativeChecks(parsedChecks)
      setParsedDepths(parsedDepthRows)
    } catch (e) {
      setErrors([{ fileName: "", error: errorMessage(e, "Could not read the selected files.") }])
    } finally {
      setBusy(false)
    }
  }

  function toggleReconciliation(key: string) {
    setAcceptedReconciliations((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function handleConfirm() {
    if (submitting) return
    const toImport: WellCostTransaction[] = importable.map((r) => {
      if (r.status === "remarks-update") {
        // Same id/amount/notes/creator as the entry already on file — only remarks changes,
        // via the same upsert-by-id path useBulkUpsertWellCostTransactions already uses.
        const existing = existingByKey.get(`${mapping[r.contractor]}|${r.entryDate}`)!
        return { ...existing, remarks: r.remarks }
      }
      return {
        id: crypto.randomUUID(),
        costCentreId: mapping[r.contractor],
        entryDate: r.entryDate,
        kind: "actual",
        amount: r.amount,
        notes: `Imported from ${r.fileName} (${CONTRACTOR_LABELS[r.contractor]}${r.sourceLabel ? `: ${r.sourceLabel}` : ""})`,
        remarks: r.remarks,
        createdByName,
      }
    })
    for (const r of acceptedReconciliationRows) {
      toImport.push({
        id: crypto.randomUUID(),
        costCentreId: mapping[r.contractor],
        entryDate: r.gapEndDate,
        kind: "actual",
        amount: r.amount,
        notes: `Reconciliation for ${r.missingDays} missing report(s), ${r.gapStartDate} to ${r.gapEndDate} — computed as (Cumulative Cost on ${r.nextKnownDate}: ${fmtCurrency(r.nextKnownCumulative, "USD")}) minus (Cumulative Cost on ${r.lastKnownDate}: ${fmtCurrency(r.lastKnownCumulative, "USD")}) minus (${r.nextKnownDate}'s own daily figure: ${fmtCurrency(r.nextKnownDaily, "USD")}), from ${CONTRACTOR_LABELS[r.contractor]}'s reports. Not a per-day figure — the true day-by-day split within this range is unknown.`,
        remarks: "",
        createdByName,
      })
    }
    for (const b of baselinesToAdd) {
      toImport.push({
        id: crypto.randomUUID(),
        costCentreId: mapping[b.contractor],
        entryDate: b.entryDate,
        kind: "actual",
        amount: b.amount,
        notes: `Cumulative baseline: ${CONTRACTOR_LABELS[b.contractor]} running total ${fmtCurrency(b.cumulative, "USD")} on the first report (${b.fileName}) less that day's daily figure ${fmtCurrency(b.dailyAmount, "USD")}. Spend before these reports.`,
        remarks: "",
        createdByName,
      })
    }
    if (parsedDepths.length && onImportDepths) onImportDepths(parsedDepths)
    onImport(toImport)
    reset()
  }

  const mismatchedFiles = parsedRows.filter((r) => {
    if (!r.wellName) return false
    const label = r.wellName.trim().toLowerCase()
    if (label === wellName.trim().toLowerCase()) return false
    if (wellCode && label === wellCode.trim().toLowerCase()) return false
    return true
  })
  const mappedCount = CONTRACTORS.filter((c) => mapping[c]).length
  // Step 1 choose files, 2 review what was read, 3 map and confirm.
  const currentStep = !parsedRows.length && !errors.length ? 0 : mappedCount === 0 || !importable.length ? 1 : 2
  const newCount = plan.filter((r) => r.status === "new").length
  const remarksUpdateCount = plan.filter((r) => r.status === "remarks-update").length
  // Depth comes per report file. Reports whose cost couldn't be read have no cost rows, so they
  // get their own depth-only rows here, otherwise their depth would be imported but never shown.
  const planFileNames = new Set(plan.map((r) => r.fileName))
  const depthOnlyRows = parsedDepths.filter((d) => !planFileNames.has(d.fileName))
  const depthByFile = new Map(parsedDepths.map((d) => [d.fileName, d]))
  const reviewTableRows: (
    | { kind: "cost"; entryDate: string; key: string; row: (typeof plan)[number] }
    | { kind: "depth"; entryDate: string; key: string; depth: DmrDepth }
    | { kind: "baseline"; entryDate: string; key: string; baseline: (typeof baselineRows)[number] }
  )[] = [
    ...plan.map((row) => ({ kind: "cost" as const, entryDate: row.entryDate, key: `${row.fileName}-${row.entryDate}-${row.contractor}`, row })),
    ...depthOnlyRows.map((depth) => ({ kind: "depth" as const, entryDate: depth.entryDate, key: `depth-${depth.fileName}`, depth })),
    ...baselineRows.map((baseline) => ({ kind: "baseline" as const, entryDate: baseline.entryDate, key: `baseline-${baseline.fileName}-${baseline.contractor}`, baseline })),
  ].sort((a, b) => a.entryDate.localeCompare(b.entryDate))

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset()
        onOpenChange(v)
      }}
    >
      <DialogContent className="max-h-[85vh] w-full overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Import Daily Costs from Excel</DialogTitle>
          <DialogDescription>
            Select daily report workbook(s) (.xlsx/.xlsm) — either a "WBM" or "OBM" per-day report (cost figures per
            day: the mud contractor's own line, OGDCL's, and for WBM a second contractor's; OBM rows are tagged in
            their remarks as the source template) or a "DATE WISE CONSUMPTION"
            monthly chemical sheet (two figures per day: OGDCL and the mud contractor). Logged as separate Actual
            entries against whichever cost centre you map each one to below.
          </DialogDescription>
        </DialogHeader>

        <ol className="flex items-center gap-2 text-xs" aria-label="Import steps">
          {IMPORT_STEPS.map((label, i) => {
            const done = i < currentStep
            const active = i === currentStep
            return (
              <li key={label} className="flex items-center gap-2">
                <span
                  className={cn(
                    "flex size-5 items-center justify-center rounded-full border text-[11px] font-semibold",
                    done && "border-status-cleared bg-status-cleared text-white",
                    active && "border-primary bg-primary text-primary-foreground",
                    !done && !active && "text-muted-foreground"
                  )}
                >
                  {i + 1}
                </span>
                <span className={cn(active ? "font-medium text-foreground" : "text-muted-foreground")}>{label}</span>
                {i < IMPORT_STEPS.length - 1 && <span className="mx-1 h-px w-6 bg-border" />}
              </li>
            )
          })}
        </ol>

        {!parsedRows.length && !errors.length ? (
          <div className="grid gap-3">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              className="justify-self-start"
            >
              <Upload /> {busy ? "Reading files…" : "Browse for files…"}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xlsm"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? [])
                e.target.value = ""
                if (files.length) handleFiles(files)
              }}
            />
          </div>
        ) : (
          <div className="grid gap-4 text-sm">
            <div>
              <p className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Which cost centre is each figure billed to?
              </p>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                {CONTRACTORS.map((c) => (
                  <div key={c} className="grid gap-1.5 min-w-0">
                    <Label className="text-xs sm:text-sm truncate">{CONTRACTOR_LABELS[c]}</Label>
                    <Select
                      value={mapping[c] || SKIP}
                      onValueChange={(v) => setMapping((prev) => ({ ...prev, [c]: v === SKIP ? "" : v }))}
                    >
                      <SelectTrigger className="w-full min-w-0 [&>span]:truncate">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SKIP}>Skip this contractor</SelectItem>
                        {costCentres.map((cc) => (
                          <SelectItem key={cc.id} value={cc.id}>
                            {cc.costCentre}
                            {cc.vendor ? ` — ${cc.vendor}` : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
              {mappedCount === 0 && (
                <p className="mt-1.5 flex items-center gap-1.5 text-status-under">
                  <AlertTriangle className="size-3.5" /> Nothing is mapped yet — pick a cost centre for at least one
                  contractor to import anything.
                </p>
              )}
            </div>

            <div className="rounded-lg border bg-muted/40 p-3">
              <p>
                {fileCount} file{fileCount !== 1 ? "s" : ""} read — {newCount} new entr{newCount !== 1 ? "ies" : "y"}
                {remarksUpdateCount > 0 && <> and {remarksUpdateCount} remarks-only update{remarksUpdateCount !== 1 ? "s" : ""}</>}
                {acceptedReconciliationRows.length > 0 && (
                  <>
                    {" "}and {acceptedReconciliationRows.length} reconciliation entr{acceptedReconciliationRows.length !== 1 ? "ies" : "y"}
                  </>
                )}{" "}
                {baselinesToAdd.length > 0 && (
                  <>
                    {" "}and {baselinesToAdd.length} cumulative baseline entr{baselinesToAdd.length !== 1 ? "ies" : "y"}
                  </>
                )}{" "}
                will be logged.
              </p>
              {mismatchedFiles.length > 0 && (
                <p className="mt-1.5 flex items-center gap-1.5 text-status-under">
                  <AlertTriangle className="size-3.5" /> {mismatchedFiles.length} file{mismatchedFiles.length !== 1 ? "s" : ""}{" "}
                  reference a different well name than "{wellName}" — double-check before importing.
                </p>
              )}
            </div>

            {gaps.length > 0 && (
              <div className="rounded-lg border border-status-under/30 bg-status-under/5 p-3">
                <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-status-under">
                  <AlertTriangle className="size-3.5" /> {gaps.length} day{gaps.length !== 1 ? "s" : ""} had no Daily figure recorded
                  for a contractor — not imported (not guessed from the file's own Cumulative column, which isn't reliable
                  enough to reconstruct a missing day from):
                </p>
                <div className="max-h-32 overflow-y-auto">
                  <ul className="grid gap-0.5 text-xs text-muted-foreground">
                    {gaps
                      .slice()
                      .sort((a, b) => a.entryDate.localeCompare(b.entryDate))
                      .map((g) => (
                        <li key={`${g.fileName}-${g.contractor}`}>
                          {g.entryDate} — {CONTRACTOR_LABELS[g.contractor]} (file showed cumulative {g.cumulativeOnFile})
                        </li>
                      ))}
                  </ul>
                </div>
              </div>
            )}

            {cumulativeChecks.length > 0 && (
              <div className="rounded-lg border border-status-under/30 bg-status-under/5 p-3">
                <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-status-under">
                  <AlertTriangle className="size-3.5" /> {cumulativeChecks.length} day{cumulativeChecks.length !== 1 ? "s" : ""} where the
                  report's Cumulative change doesn't match its Daily figure — the import posts the Daily figure, so check the source sheet:
                </p>
                <div className="max-h-32 overflow-y-auto">
                  <ul className="grid gap-0.5 text-xs text-muted-foreground">
                    {cumulativeChecks.map((c) => (
                      <li key={`${c.fileName}-${c.contractor}`}>
                        {c.entryDate} — {CONTRACTOR_LABELS[c.contractor]}: daily {fmtCurrency(c.dailyAmount, "USD")}, cumulative moved{" "}
                        {fmtCurrency(c.cumulativeChange, "USD")} (difference {fmtCurrency(c.difference, "USD")}) · {c.fileName}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {reconciliationSummary.length > 0 && (
              <div className="rounded-lg border p-3">
                <p className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  Reports vs app totals (before this import)
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {reconciliationSummary.map((s) => (
                    <div key={s.contractor} className="rounded-md border bg-background p-2.5 text-xs">
                      <div className="font-medium">{CONTRACTOR_LABELS[s.contractor]}</div>
                      <div className="mt-1 text-muted-foreground">Latest report ({s.latestDate})</div>
                      <div className="font-semibold tabular-nums">{fmtCurrency(s.reportCumulative, "USD")}</div>
                      <div className="mt-1 text-muted-foreground">App total</div>
                      <div className="font-semibold tabular-nums">{fmtCurrency(s.appTotal, "USD")}</div>
                      <div className={cn("mt-1 font-medium tabular-nums", Math.abs(s.difference) > 0.05 ? "text-status-under" : "text-status-cleared")}>
                        {Math.abs(s.difference) > 0.05 ? `Difference ${fmtCurrency(s.difference, "USD")}` : "Matches"}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {reconciliationRows.length > 0 && (
              <div className="rounded-lg border p-3">
                <p className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  Reconciliation for missing reports — unchecked by default, review before including
                </p>
                <div className="grid gap-2">
                  {reconciliationRows.map((r) => {
                    const key = reconciliationKey(r)
                    const target = costCentres.find((c) => c.id === mapping[r.contractor])
                    return (
                      <label
                        key={key}
                        className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-xs ${
                          r.alreadyLogged ? "opacity-50" : "cursor-pointer hover:bg-muted"
                        }`}
                      >
                        <Checkbox
                          className="mt-0.5"
                          checked={r.alreadyLogged || acceptedReconciliations.has(key)}
                          disabled={r.alreadyLogged}
                          onCheckedChange={() => toggleReconciliation(key)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">{CONTRACTOR_LABELS[r.contractor]}</span>
                            {target && <span className="text-muted-foreground">→ {target.costCentre}</span>}
                            <span className="tabular-nums font-semibold text-foreground">
                              {fmtCurrency(r.amount, target?.currency || "USD")}
                            </span>
                            {r.alreadyLogged && <Badge variant="outline">Already logged</Badge>}
                            {!r.plausible && !r.alreadyLogged && (
                              <Badge variant="outline" className="border-destructive/40 text-destructive">
                                <AlertTriangle className="size-3" /> Implausibly large — likely a bad Cumulative reading
                              </Badge>
                            )}
                          </div>
                          <p className="mt-0.5 text-muted-foreground">
                            {r.missingDays} missing report{r.missingDays !== 1 ? "s" : ""} ({r.gapStartDate} to {r.gapEndDate}), posted as
                            one entry dated {r.gapEndDate}. Computed as {fmtCurrency(r.nextKnownCumulative, "USD")} (cumulative on{" "}
                            {r.nextKnownDate}) − {fmtCurrency(r.lastKnownCumulative, "USD")} (cumulative on {r.lastKnownDate}) −{" "}
                            {fmtCurrency(r.nextKnownDaily, "USD")} ({r.nextKnownDate}'s own daily figure).
                          </p>
                        </div>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            {errors.length > 0 && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                <p className="mb-1 text-xs font-medium text-destructive">{errors.length} file(s) could not be read:</p>
                <ul className="grid gap-0.5 text-xs text-destructive">
                  {errors.map((e) => (
                    <li key={e.fileName}>
                      {e.fileName}: {e.error}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {baselineRows.length > 0 && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-xs hover:bg-muted">
                <Checkbox className="mt-0.5" checked={includeBaselines} onCheckedChange={(v) => setIncludeBaselines(v === true)} />
                <span>
                  <span className="font-medium text-foreground">Add cumulative baseline entries</span>
                  <span className="text-muted-foreground">
                    {" "}— the running total spent before the first report of each contractor in this batch, dated the day before
                    that report. Off by default: tick only when the history before these reports is not already in the app.
                  </span>
                </span>
              </label>
            )}

            {reviewTableRows.length > 0 && (
              <div className="max-h-64 overflow-y-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date</TableHead>
                      <TableHead className="text-right">Depth/TVD (m)</TableHead>
                      <TableHead>Hole size</TableHead>
                      <TableHead>Casing</TableHead>
                      <TableHead>Contractor</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead className="text-right">Cumulative</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {reviewTableRows.map((item) => {
                      if (item.kind === "depth") {
                        return (
                          <TableRow key={item.key}>
                            <TableCell>{item.entryDate}</TableCell>
                            <TableCell className="text-right tabular-nums">{fmtDepth(item.depth)}</TableCell>
                            <TableCell className="text-muted-foreground">{item.depth.holeSize || "—"}</TableCell>
                            <TableCell className="text-muted-foreground">{deepestCasing(item.depth.casingSize) || "—"}</TableCell>
                            <TableCell className="text-muted-foreground">—</TableCell>
                            <TableCell className="text-right text-muted-foreground">—</TableCell>
                            <TableCell className="text-right text-muted-foreground">—</TableCell>
                            <TableCell>
                              <Badge variant="outline">Depth only — cost not read</Badge>
                            </TableCell>
                          </TableRow>
                        )
                      }
                      if (item.kind === "baseline") {
                        const b = item.baseline
                        const btarget = costCentres.find((c) => c.id === mapping[b.contractor])
                        return (
                          <TableRow key={item.key}>
                            <TableCell>{b.entryDate}</TableCell>
                            <TableCell className="text-right text-muted-foreground">—</TableCell>
                            <TableCell className="text-muted-foreground">—</TableCell>
                            <TableCell className="text-muted-foreground">—</TableCell>
                            <TableCell>
                              {CONTRACTOR_LABELS[b.contractor]} baseline
                              {btarget && <span className="text-muted-foreground"> → {btarget.costCentre}</span>}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{fmtCurrency(b.amount, btarget?.currency || "USD")}</TableCell>
                            <TableCell className="text-right tabular-nums">{fmtCurrency(b.cumulative, btarget?.currency || "USD")}</TableCell>
                            <TableCell>
                              {b.alreadyLogged && <Badge variant="outline">Already logged — skipped</Badge>}
                              {!b.alreadyLogged && includeBaselines && <Badge variant="secondary">Baseline — will be added</Badge>}
                              {!b.alreadyLogged && !includeBaselines && <Badge variant="outline">Baseline — not added</Badge>}
                            </TableCell>
                          </TableRow>
                        )
                      }
                      const r = item.row
                      const target = costCentres.find((c) => c.id === mapping[r.contractor])
                      return (
                        <TableRow key={item.key}>
                          <TableCell>{r.entryDate}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmtDepth(depthByFile.get(r.fileName))}</TableCell>
                          <TableCell className="text-muted-foreground">{depthByFile.get(r.fileName)?.holeSize || "—"}</TableCell>
                          <TableCell className="text-muted-foreground">{deepestCasing(depthByFile.get(r.fileName)?.casingSize ?? "") || "—"}</TableCell>
                          <TableCell>
                            {CONTRACTOR_LABELS[r.contractor]}
                            {target && <span className="text-muted-foreground"> → {target.costCentre}</span>}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{fmtCurrency(r.amount, target?.currency || "USD")}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {r.cumulative === null ? "—" : fmtCurrency(r.cumulative, target?.currency || "USD")}
                          </TableCell>
                          <TableCell>
                            {r.status === "new" && <Badge variant="secondary">New</Badge>}
                            {r.status === "remarks-update" && <Badge variant="secondary">Remarks will be added</Badge>}
                            {r.status === "duplicate-in-batch" && <Badge variant="outline">Duplicate report — skipped</Badge>}
                            {r.status === "already-logged" && <Badge variant="outline">Already logged — skipped</Badge>}
                            {r.status === "unmapped" && <Badge variant="outline">Not mapped — skipped</Badge>}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}

            <Button variant="outline" size="sm" onClick={reset} className="justify-self-start">
              Choose different files
            </Button>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={submitting || (!importable.length && !acceptedReconciliationRows.length && !baselinesToAdd.length)}
          >
            <Upload />{" "}
            {importable.length + acceptedReconciliationRows.length + baselinesToAdd.length
              ? `Import ${importable.length + acceptedReconciliationRows.length + baselinesToAdd.length} entr${
                  importable.length + acceptedReconciliationRows.length + baselinesToAdd.length !== 1 ? "ies" : "y"
                }`
              : "Nothing to import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

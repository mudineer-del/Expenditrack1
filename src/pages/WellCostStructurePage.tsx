import { Copy, Download, Drill, Eye, FileText, History, Pencil, Plus, Search, Trash2, Upload, LayoutList } from "lucide-react"
import { Fragment, Suspense, lazy, useEffect, useMemo, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { HoverPreview } from "@/components/shared/HoverPreview"
import { CostCentrePreview } from "@/components/wells/WellHoverPreviews"
import { CopyWellCostDialog } from "@/components/wells/CopyWellCostDialog"
import { CostSummaryCards, MiniBudgetBar, UtilizationBar } from "@/components/wells/CostSummary"
// Loaded on demand: recharts is large and only this panel needs it.
const WellCostProjection = lazy(() => import("@/components/wells/WellCostProjection").then((m) => ({ default: m.WellCostProjection })))
import { exportCostCentreCsv } from "@/lib/costCentreExport"
import { DmrImportDialog } from "@/components/wells/DmrImportDialog"
import { NameDialog } from "@/components/wells/NameDialog"
import { WellAfeDialog } from "@/components/wells/WellAfeDialog"
import { WellCostCentreDrawer } from "@/components/wells/WellCostCentreDrawer"
import { WellDataDialog } from "@/components/wells/WellDataDialog"
import { WellDrawer } from "@/components/wells/WellDrawer"
import { WellSelector } from "@/components/wells/WellSelector"
import {
  buildCostCentreTotals,
  fmtCurrency,
  groupByServiceCategory,
  MUD_ENGINEERING_SCHEDULES,
  milestoneDateForWell,
  mudEngineeringDatesForWell,
  rollup,
  ZERO_TOTALS,
} from "@/lib/wellCost"
import type { MudEngineeringEdit } from "@/components/wells/WellCostCentreDrawer"
import { errorMessage } from "@/lib/utils"
import { useAuth } from "@/hooks/useAuth"
import {
  useAddServiceCategory,
  useAddWellCostDepartment,
  useWellCostDepartmentsQuery,
  useWellCostServiceCategoriesQuery,
  useWellDepartmentsQuery,
} from "@/hooks/useWellCostCatalog"
import { useCopyWellCostStructure, useDeleteWellCostCentre, useUpsertWellCostCentre, useBudgetedWellCostCentres } from "@/hooks/useWellCostCentres"
import { useBulkUpsertWellCostTransactions, useWellCostTransactionsQuery } from "@/hooks/useWellCostTransactions"
import { useDeleteWellMilestone, useUpsertWellMilestone, useWellMilestonesQuery } from "@/hooks/useWellMilestones"
import { useDeleteWellAfe, useUpsertWellAfe, useWellAfesQuery } from "@/hooks/useWellAfes"
import type { WellAfe } from "@/types/wellAfe"
import { useUpsertWellDailyDepths, useWellDailyDepthsQuery } from "@/hooks/useWellDailyDepths"
import { normalizeWellName } from "@/lib/wellNames"
import { afeCodeFor, groupCostCentres, wbsBreakupRows, wbsCodeOf } from "@/lib/wellCostBudgets"
import type { DmrDepth } from "@/lib/dmrImport"
import type { WellDailyDepth } from "@/types/wellDailyDepth"
import { useUpsertWell, useWellsQuery } from "@/hooks/useWells"
import type { Well } from "@/types/well"
import type { WellCostCentre, WellCostTransaction } from "@/types/wellCost"
import { blankWellMilestone, type WellMilestone } from "@/types/wellMilestone"

interface CostCentreDrawerState {
  open: boolean
  item: WellCostCentre | null
  departmentId: string
  serviceCategoryId: string
  readOnly: boolean
}

const BLANK_DRAWER_STATE: CostCentreDrawerState = { open: false, item: null, departmentId: "", serviceCategoryId: "", readOnly: false }

/** Display order only: Waste Management sits directly beneath Drilling Fluids on the Structure tab. */
function placeWasteManagementUnderDrillingFluids<T extends { name: string }>(list: T[]): T[] {
  const isFluids = (s: T) => /^drilling fluids?$/i.test(s.name.trim())
  const waste = list.find((s) => s.name.trim().toLowerCase() === "waste management")
  const fluids = list.find(isFluids)
  if (!waste || !fluids) return list
  const rest = list.filter((s) => s !== waste)
  rest.splice(rest.indexOf(fluids) + 1, 0, waste)
  return rest
}

/** The Well Cost workspace: pick a well, see its budget/actual/commitments/available roll
 *  up at the well level, then drill into one department tab at a time down to individual
 *  Cost/Fund Centre rows grouped by service category. */
export default function WellCostStructurePage() {
  const { can, user } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const wellsQuery = useWellsQuery()
  const costCentresQuery = useBudgetedWellCostCentres()
  const departmentsQuery = useWellCostDepartmentsQuery()
  const serviceCategoriesQuery = useWellCostServiceCategoriesQuery()
  const wellDepartmentsQuery = useWellDepartmentsQuery()
  const transactionsQuery = useWellCostTransactionsQuery()
  const milestonesQuery = useWellMilestonesQuery()
  const afesQuery = useWellAfesQuery()
  const depthsQuery = useWellDailyDepthsQuery()
  const upsertDepths = useUpsertWellDailyDepths()

  const upsertWell = useUpsertWell()
  const upsertCostCentre = useUpsertWellCostCentre()
  const deleteCostCentre = useDeleteWellCostCentre()
  const addDepartment = useAddWellCostDepartment()
  const addServiceCategory = useAddServiceCategory()
  const bulkImportTransactions = useBulkUpsertWellCostTransactions()
  const copyWellCostStructure = useCopyWellCostStructure()
  const upsertMilestone = useUpsertWellMilestone()
  const deleteMilestone = useDeleteWellMilestone()
  const upsertAfe = useUpsertWellAfe()
  const deleteAfe = useDeleteWellAfe()

  const [selectedWellId, setSelectedWellId] = useState<string | null>(
    () => (location.state as { wellId?: string } | null)?.wellId ?? null
  )
  const [activeDeptId, setActiveDeptId] = useState<string>("")
  const [search, setSearch] = useState("")
  const [wellDrawerOpen, setWellDrawerOpen] = useState(false)
  const [deptDialogOpen, setDeptDialogOpen] = useState(false)
  const [serviceDialogOpen, setServiceDialogOpen] = useState(false)
  const [centreDrawer, setCentreDrawer] = useState<CostCentreDrawerState>(BLANK_DRAWER_STATE)
  const [deleteTarget, setDeleteTarget] = useState<WellCostCentre | null>(null)
  const [importServiceCategoryId, setImportServiceCategoryId] = useState<string | null>(null)
  const [copyServiceCategoryId, setCopyServiceCategoryId] = useState<string | null>(null)
  const [wellDataDialogOpen, setWellDataDialogOpen] = useState(false)
  const [afeDialogOpen, setAfeDialogOpen] = useState(false)

  const wells = wellsQuery.data ?? []
  const costCentres = costCentresQuery.data ?? []
  const departments = departmentsQuery.data ?? []
  const serviceCategories = serviceCategoriesQuery.data ?? []
  const wellDepartments = wellDepartmentsQuery.data ?? []
  const transactions = transactionsQuery.data ?? []
  const milestones = milestonesQuery.data ?? []
  const afes = afesQuery.data ?? []
  const costCentreTotals = useMemo(() => buildCostCentreTotals(transactions), [transactions])

  useEffect(() => {
    if (!selectedWellId && wells.length) setSelectedWellId(wells.find((w) => !w.archived)?.id ?? wells[0].id)
  }, [wells, selectedWellId])

  const selectedWell = wells.find((w) => w.id === selectedWellId) ?? null

  const tabs = useMemo(() => {
    if (!selectedWell) return []
    const deptIds = new Set(wellDepartments.filter((wd) => wd.wellId === selectedWell.id).map((wd) => wd.departmentId))
    return departments.filter((d) => deptIds.has(d.id)).sort((a, b) => a.sortOrder - b.sortOrder)
  }, [selectedWell, wellDepartments, departments])

  useEffect(() => {
    if (tabs.length && !tabs.some((t) => t.id === activeDeptId)) setActiveDeptId(tabs[0].id)
  }, [tabs, activeDeptId])

  const wellCostCentres = useMemo(
    () => (selectedWell ? costCentres.filter((c) => c.wellId === selectedWell.id) : []),
    [costCentres, selectedWell]
  )
  const wellCurrency = wellCostCentres[0]?.currency || "USD"
  // The well's budget is the total of its AFEs (the WBS table's total) when it has any. Otherwise
  // it falls back to the cost centres' budgets. Actuals and commitments are unchanged.
  const wellRollup = useMemo(() => {
    const base = rollup(wellCostCentres, costCentreTotals)
    if (!selectedWell) return base
    const afeBudget = wbsBreakupRows(afes, selectedWell.id, wellCurrency).reduce((s, r) => s + r.total, 0)
    if (afeBudget <= 0) return base
    const overspendBefore = Math.max(0, base.actual - base.budget)
    const commitments = base.commitments - overspendBefore + Math.max(0, base.actual - afeBudget)
    return {
      budget: afeBudget,
      actual: base.actual,
      commitments,
      available: Math.max(0, afeBudget - base.actual),
      utilizationPct: ((base.actual + commitments) / afeBudget) * 100,
    }
  }, [wellCostCentres, costCentreTotals, selectedWell, afes, wellCurrency])
  // Each centre's WBS code (its fund centre, once the AFE has filled it in) and the AFE budget per
  // WBS code, for the S-curves that compare budget with actual by code.
  const wbsCentres = useMemo(() => new Map(wellCostCentres.map((c) => [c.id, wbsCodeOf(c.fundCentre)])), [wellCostCentres])
  const wbsBudgets = useMemo(
    () => Object.fromEntries(selectedWell ? wbsBreakupRows(afes, selectedWell.id, wellCurrency).map((r) => [r.code, r.total]) : []),
    [afes, selectedWell, wellCurrency]
  )
  const wellCostCentreIds = useMemo(() => new Set(wellCostCentres.map((c) => c.id)), [wellCostCentres])

  /** Candidate wells to copy FROM, scoped to one service category's own cost centres —
   *  each section's own "Copy from Well" button only offers wells that actually have
   *  something in that same section, and only counts that section's centres. */
  function copyCandidatesFor(serviceCategoryId: string) {
    if (!selectedWell) return []
    return wells
      .filter((w) => w.id !== selectedWell.id)
      .map((well) => ({
        well,
        costCentreCount: costCentres.filter((c) => c.wellId === well.id && c.serviceCategoryId === serviceCategoryId).length,
      }))
      .filter((c) => c.costCentreCount > 0)
  }

  function openAddWell() {
    setWellDrawerOpen(true)
  }
  function handleSaveWell(record: Well) {
    upsertWell.mutate(record, {
      onSuccess: () => {
        toast.success("Well added.")
        setWellDrawerOpen(false)
        setSelectedWellId(record.id)
      },
      onError: (e) => toast.error(errorMessage(e, "Could not save well.")),
    })
  }

  function handleAddDepartment(name: string) {
    addDepartment.mutate(name, {
      onSuccess: (dept) => {
        toast.success(`Department "${dept.name}" added.`)
        setDeptDialogOpen(false)
        setActiveDeptId(dept.id)
      },
      onError: (e) => toast.error(errorMessage(e, "Could not add department.")),
    })
  }

  function handleAddServiceCategory(name: string) {
    addServiceCategory.mutate(
      { departmentId: activeDeptId, name },
      {
        onSuccess: () => {
          toast.success(`Service description "${name}" added.`)
          setServiceDialogOpen(false)
        },
        onError: (e) => toast.error(errorMessage(e, "Could not add service description.")),
      }
    )
  }

  function openAddCostCentre(departmentId: string, serviceCategoryId: string) {
    setCentreDrawer({ open: true, item: null, departmentId, serviceCategoryId, readOnly: false })
  }
  function openEditCostCentre(item: WellCostCentre) {
    setCentreDrawer({ open: true, item, departmentId: item.departmentId, serviceCategoryId: item.serviceCategoryId, readOnly: !can("edit", "well") })
  }
  function openViewCostCentre(item: WellCostCentre) {
    setCentreDrawer({ open: true, item, departmentId: item.departmentId, serviceCategoryId: item.serviceCategoryId, readOnly: true })
  }

  function saveWellMilestoneDate(wellId: string, side: { label: string; pattern: RegExp }, date: string) {
    if (date === (milestoneDateForWell(wellId, milestones, side.pattern) ?? "")) return
    const existing = milestones.find((m) => m.wellId === wellId && side.pattern.test(m.label))
    if (!date && !existing) return
    upsertMilestone.mutate(
      existing
        ? { ...existing, actualDate: date }
        : { ...blankWellMilestone(wellId, milestones.length), label: side.label, actualDate: date }
    )
  }

  function handleSaveCostCentre(input: WellCostCentre, edit: MudEngineeringEdit | null) {
    // A centre with no fund centre takes the WBS code from the well's AFE when one fits its cost
    // code (e.g. DRFC01 -> ...-DRFC01), for drilling and completion alike. The budget and
    // description then follow from the AFE unless overridden.
    let record = input
    if (!input.fundCentre) {
      const code = afeCodeFor(afes, input.wellId, input.costCentre, "")
      if (code) {
        record = { ...input, fundCentre: code }
        toast.info(`WBS code ${code} picked up from the AFE.`)
      }
    }
    const dupe = wellCostCentres.some(
      (c) => c.id !== record.id && c.costCentre.trim().toLowerCase() === record.costCentre.trim().toLowerCase()
    )
    if (dupe) toast.warning(`Heads up: Cost Centre "${record.costCentre}" is already used elsewhere on this well.`)
    if (edit && MUD_ENGINEERING_SCHEDULES[edit.code]) {
      const schedule = MUD_ENGINEERING_SCHEDULES[edit.code]
      saveWellMilestoneDate(record.wellId, schedule.start, edit.startDate)
      saveWellMilestoneDate(record.wellId, schedule.end, edit.endDate)
    }
    upsertCostCentre.mutate(record, {
      onSuccess: () => {
        toast.success(centreDrawer.item ? "Cost / Fund Centre updated." : "Cost / Fund Centre added.")
        setCentreDrawer(BLANK_DRAWER_STATE)
      },
      onError: (e) => toast.error(errorMessage(e, "Could not save cost / fund centre.")),
    })
  }

  function handleDeleteConfirm() {
    if (!deleteTarget) return
    deleteCostCentre.mutate(deleteTarget, {
      onSuccess: () => toast.success("Cost / Fund Centre deleted."),
      onError: (e) => toast.error(errorMessage(e, "Could not delete cost / fund centre.")),
    })
    setDeleteTarget(null)
  }

  function handleCopyWellCost(sourceWellId: string) {
    if (!selectedWell || !copyServiceCategoryId) return
    copyWellCostStructure.mutate(
      { sourceWellId, targetWellId: selectedWell.id, serviceCategoryId: copyServiceCategoryId },
      {
        onSuccess: ({ count }) => {
          toast.success(`Copied ${count} cost / fund centre${count === 1 ? "" : "s"} into ${selectedWell.name}.`)
          setCopyServiceCategoryId(null)
        },
        onError: (e) => toast.error(errorMessage(e, "Could not copy cost structure.")),
      }
    )
  }

  function handleImportTransactions(rows: WellCostTransaction[]) {
    bulkImportTransactions.mutate(rows, {
      onSuccess: () => {
        toast.success(`Imported ${rows.length} cost entr${rows.length !== 1 ? "ies" : "y"}.`)
        setImportServiceCategoryId(null)
      },
      onError: (e) => toast.error(errorMessage(e, "Could not import entries.")),
    })
  }

  // Depth follows the well named in each report. Names and codes are matched to the Well Registry
  // by normalised form. A report whose well isn't registered is skipped and listed, not saved
  // against the wrong well.
  function handleImportDepths(reports: DmrDepth[]) {
    // A report can name its well by the registry name or by its code (e.g. "Uch WDW-1" is code
    // "Uch WDW-01"), so both are accepted.
    const wellByName = new Map<string, string>()
    for (const w of wells) {
      wellByName.set(normalizeWellName(w.name), w.id)
      if (w.code) wellByName.set(normalizeWellName(w.code), w.id)
    }
    const byWellDate = new Map<string, WellDailyDepth>()
    const unmatched = new Set<string>()
    for (const r of reports) {
      const wellId = wellByName.get(normalizeWellName(r.wellName))
      if (!wellId) {
        unmatched.add(r.wellName || "(no well name)")
        continue
      }
      const key = `${wellId}|${r.entryDate}`
      // A report with no bit line leaves any hole size already saved for that day untouched.
      if (!byWellDate.has(key))
        byWellDate.set(key, { wellId, entryDate: r.entryDate, depthMd: r.depthMd, depthTvd: r.depthTvd, holeCasingSize: r.holeSize || undefined, casingSize: r.casingSize || undefined, source: "import" })
    }
    if (unmatched.size) toast.warning(`Depth not saved for well name(s) not in the Wells list: ${Array.from(unmatched).join(", ")}`)
    const rows = Array.from(byWellDate.values())
    if (!rows.length) return
    upsertDepths.mutate(rows, {
      onSuccess: () => toast.success(`Saved depth for ${rows.length} day${rows.length !== 1 ? "s" : ""}.`),
      onError: (e) => toast.error(errorMessage(e, "Could not save daily depth.")),
    })
  }

  function handleSaveMilestone(record: WellMilestone) {
    upsertMilestone.mutate(record, {
      onSuccess: () => toast.success("Well data saved."),
      onError: (e) => toast.error(errorMessage(e, "Could not save well data.")),
    })
  }

  function handleDeleteMilestone(record: WellMilestone) {
    deleteMilestone.mutate(record, {
      onSuccess: () => toast.success("Well data row deleted."),
      onError: (e) => toast.error(errorMessage(e, "Could not delete well data row.")),
    })
  }

  // Rethrows on failure so the AFE dialog keeps the draft open for another try.
  async function handleSaveAfe(afe: WellAfe) {
    try {
      await upsertAfe.mutateAsync(afe)
      toast.success(`AFE ${afe.afeNo} saved.`)
    } catch (e) {
      toast.error(errorMessage(e, "Could not save AFE."))
      throw e
    }
  }

  async function handleDeleteAfe(afe: WellAfe) {
    try {
      await deleteAfe.mutateAsync(afe)
      toast.success(`AFE ${afe.afeNo} deleted.`)
    } catch (e) {
      toast.error(errorMessage(e, "Could not delete AFE."))
    }
  }

  const anyLoading =
    wellsQuery.isLoading ||
    costCentresQuery.isLoading ||
    departmentsQuery.isLoading ||
    serviceCategoriesQuery.isLoading ||
    wellDepartmentsQuery.isLoading ||
    transactionsQuery.isLoading
  const anyError =
    wellsQuery.isError ||
    costCentresQuery.isError ||
    departmentsQuery.isError ||
    serviceCategoriesQuery.isError ||
    wellDepartmentsQuery.isError ||
    transactionsQuery.isError

  if (anyLoading) {
    return (
      <div className="grid grid-cols-1 gap-4">
        <Skeleton className="h-72 w-full" />
      </div>
    )
  }

  if (anyError) {
    const firstError =
      wellsQuery.error ??
      costCentresQuery.error ??
      departmentsQuery.error ??
      serviceCategoriesQuery.error ??
      wellDepartmentsQuery.error ??
      transactionsQuery.error
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-6 text-sm text-destructive">
        <p>
          Could not load well cost data. Check your connection to Supabase in Settings → Cloud Sync, and that
          supabase/well_cost_setup.sql has been run.
        </p>
        {firstError && <p className="mt-2 font-mono text-xs opacity-80">{errorMessage(firstError)}</p>}
      </div>
    )
  }

  /** One row's money figures, the same way the row itself shows them. */
  function figuresFor(item: WellCostCentre) {
    const totals = costCentreTotals[item.id] ?? ZERO_TOTALS
    const budget = Number(item.plannedBudget) || 0
    const difference = budget - totals.actual
    return {
      budget,
      actual: totals.actual,
      commitment: totals.commitment + Math.max(0, -difference),
      available: Math.max(0, difference),
    }
  }

  /** Bottom line under a WBS group (DRFD01, DRFD01/01, DRFD01/02 ...). */
  function renderGroupSubtotal(key: string, groupItems: WellCostCentre[]) {
    const sum = groupItems.reduce(
      (acc, item) => {
        const f = figuresFor(item)
        return {
          budget: acc.budget + f.budget,
          actual: acc.actual + f.actual,
          commitment: acc.commitment + f.commitment,
          available: acc.available + f.available,
        }
      },
      { budget: 0, actual: 0, commitment: 0, available: 0 }
    )
    const currency = groupItems[0].currency
    return (
      <TableRow className="bg-muted/50 font-semibold">
        <TableCell>{key} subtotal</TableCell>
        <TableCell className="text-muted-foreground">{groupItems.length} centres</TableCell>
        <TableCell />
        <TableCell className="text-right tabular-nums">{fmtCurrency(sum.budget, currency)}</TableCell>
        <TableCell className="text-right tabular-nums">{fmtCurrency(sum.actual, currency)}</TableCell>
        <TableCell className="text-right tabular-nums">{fmtCurrency(sum.commitment, currency)}</TableCell>
        <TableCell>
          <MiniBudgetBar spent={sum.actual + sum.commitment} budget={sum.budget} currency={currency} />
        </TableCell>
        <TableCell className="text-right tabular-nums">{fmtCurrency(sum.available, currency)}</TableCell>
        <TableCell />
      </TableRow>
    )
  }

  const canAdd = can("add", "well")
  const canEdit = can("edit", "well")
  const canDelete = can("delete", "well")
  const canLogEntry = can("add", "wellCostEntry")

  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <WellSelector wells={wells} selectedWellId={selectedWellId} onSelect={setSelectedWellId} onAddNew={openAddWell} />
        {selectedWell && (
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" title="Authorization for Expenditure for this well" onClick={() => setAfeDialogOpen(true)}>
              <FileText /> AFE
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!canAdd}
              title={canAdd ? "Add department" : "Only Admins can add departments"}
              onClick={() => setDeptDialogOpen(true)}
            >
              <Plus /> Add Department
            </Button>
          </div>
        )}
      </div>

      {!wells.length ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center text-muted-foreground">
          <Drill className="size-8" />
          <h4 className="font-medium text-foreground">No wells yet</h4>
          <p className="text-sm">Add a well to start building its cost structure.</p>
        </div>
      ) : selectedWell ? (
        <>
          <div className="rounded-2xl border bg-card p-4 shadow-sm md:rounded-lg md:shadow-none">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold">Well Cost Summary</span>
              <Button size="sm" variant="outline" onClick={() => setWellDataDialogOpen(true)}>
                <LayoutList /> Well Data
              </Button>
            </div>
            <CostSummaryCards rollup={wellRollup} />
            <div className="mt-3">
              <UtilizationBar pct={wellRollup.utilizationPct} />
            </div>
          </div>


          {/* Forecasts are for Editors and Admins only; Viewers see the figures but not the projection. */}
          {canLogEntry && (
            <Suspense fallback={<div className="h-96 animate-pulse rounded-2xl border bg-card md:rounded-lg" />}>
              <WellCostProjection
                transactions={transactions}
                costCentreIds={wellCostCentreIds}
                milestones={milestones.filter((m) => m.wellId === selectedWell.id)}
                depths={(depthsQuery.data ?? []).filter((d) => d.wellId === selectedWell.id)}
                budget={wellRollup.budget}
                wbsCentres={wbsCentres}
                wbsBudgets={wbsBudgets}
              />
            </Suspense>
          )}

          {tabs.length ? (
            <Tabs value={activeDeptId || tabs[0].id} onValueChange={setActiveDeptId}>
              <TabsList>
                {tabs.map((d) => (
                  <TabsTrigger key={d.id} value={d.id}>
                    {d.name}
                  </TabsTrigger>
                ))}
              </TabsList>
              {tabs.map((dept) => {
                const deptItems = wellCostCentres.filter((c) => c.departmentId === dept.id)
                const deptRollup = rollup(deptItems, costCentreTotals)
                const deptServiceCategories = placeWasteManagementUnderDrillingFluids(
                  serviceCategories
                    .filter((s) => s.departmentId === dept.id)
                    .sort((a, b) => a.sortOrder - b.sortOrder)
                )
                const grouped = groupByServiceCategory(deptItems)
                const q = search.trim().toLowerCase()

                return (
                  <TabsContent key={dept.id} value={dept.id} className="flex flex-col gap-4">
                    <CostSummaryCards rollup={deptRollup} size="sm" />

                    <div className="relative max-w-sm">
                      <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        className="pl-8"
                        placeholder="Search cost centre, WBS code, description…"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </div>

                    <div className="flex flex-col gap-3">
                      {deptServiceCategories.map((svc) => {
                        const allItems = grouped[svc.id] ?? []
                        const items = allItems.filter(
                          (i) => !q || [i.costCentre, i.fundCentre, i.description].some((v) => (v || "").toLowerCase().includes(q))
                        )
                        const svcCopyCandidates = copyCandidatesFor(svc.id)
                        return (
                          <div key={svc.id} className="overflow-hidden rounded-2xl border bg-card shadow-sm md:rounded-lg md:shadow-none">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3.5">
                              <span className="text-sm font-semibold">{svc.name}</span>
                              <div className="flex gap-2">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!canAdd || !svcCopyCandidates.length}
                                  title={
                                    !canAdd
                                      ? "Only Admins can copy a cost structure"
                                      : svcCopyCandidates.length
                                        ? `Copy Cost / Fund Centres from another well's ${svc.name}`
                                        : `No other wells have ${svc.name} centres to copy yet`
                                  }
                                  onClick={() => setCopyServiceCategoryId(svc.id)}
                                >
                                  <Copy /> Copy from Well
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!canLogEntry || !allItems.length}
                                  title={
                                    !allItems.length
                                      ? "Add a cost / fund centre first"
                                      : canLogEntry
                                        ? "Import daily costs from Excel"
                                        : "Only Admins/Editors can import entries"
                                  }
                                  onClick={() => setImportServiceCategoryId(svc.id)}
                                >
                                  <Upload /> Import from Excel
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!canAdd}
                                  title={canAdd ? "Add cost / fund centre" : "Only Admins can add cost / fund centres"}
                                  onClick={() => openAddCostCentre(dept.id, svc.id)}
                                >
                                  <Plus /> Add Cost / Fund Centre
                                </Button>
                              </div>
                            </div>
                            {copyServiceCategoryId === svc.id && (
                              <CopyWellCostDialog
                                open={copyServiceCategoryId === svc.id}
                                onOpenChange={(v) => !v && setCopyServiceCategoryId(null)}
                                targetWell={selectedWell}
                                scopeLabel={svc.name}
                                candidates={svcCopyCandidates}
                                submitting={copyWellCostStructure.isPending}
                                onConfirm={handleCopyWellCost}
                              />
                            )}
                            {importServiceCategoryId === svc.id && (
                              <DmrImportDialog
                                open={importServiceCategoryId === svc.id}
                                onOpenChange={(v) => !v && setImportServiceCategoryId(null)}
                                costCentres={allItems}
                                wellName={selectedWell?.name || ""}
                                wellCode={selectedWell?.code || ""}
                                existingEntries={transactions.filter((t) => allItems.some((c) => c.id === t.costCentreId))}
                                createdByName={user?.name || ""}
                                onImport={handleImportTransactions}
                                onImportDepths={handleImportDepths}
                                submitting={bulkImportTransactions.isPending}
                              />
                            )}
                            {items.length ? (
                              <Table>
                                <TableHeader>
                                  <TableRow>
                                    <TableHead>Cost Centre</TableHead>
                                    <TableHead>WBS Code</TableHead>
                                    <TableHead>Description</TableHead>
                                    <TableHead className="text-right">Budget</TableHead>
                                    <TableHead className="text-right">Actual</TableHead>
                                    <TableHead className="text-right">Commitment</TableHead>
                                    <TableHead>Used</TableHead>
                                    <TableHead className="text-right">Available</TableHead>
                                    <TableHead></TableHead>
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {groupCostCentres(items).map((group) => (
                                    <Fragment key={group.key}>
                                  {group.items.map((item) => {
                                    const totals = costCentreTotals[item.id] ?? ZERO_TOTALS
                                    const budget = Number(item.plannedBudget) || 0
                                    const difference = budget - totals.actual
                                    const available = Math.max(0, difference)
                                    const overspend = Math.max(0, -difference)
                                    const displayedCommitment = totals.commitment + overspend
                                    return (
                                      <HoverPreview key={item.id} preview={<CostCentrePreview item={item} totals={costCentreTotals[item.id]} transactions={transactions} />}>
                                      <TableRow>
                                        <TableCell className="font-medium">{item.costCentre}</TableCell>
                                        <TableCell>{item.fundCentre || "—"}</TableCell>
                                        <TableCell className="max-w-48 truncate text-muted-foreground">{item.description || "—"}</TableCell>
                                        <TableCell className="text-right tabular-nums">{fmtCurrency(item.plannedBudget, item.currency)}</TableCell>
                                        <TableCell className="text-right tabular-nums">{fmtCurrency(totals.actual, item.currency)}</TableCell>
                                        <TableCell className="text-right tabular-nums">{fmtCurrency(displayedCommitment, item.currency)}</TableCell>
                                        <TableCell>
                                          <MiniBudgetBar spent={totals.actual + totals.commitment} budget={budget} currency={item.currency} />
                                        </TableCell>
                                        <TableCell className="text-right tabular-nums">{fmtCurrency(available, item.currency)}</TableCell>
                                        <TableCell>
                                          <div className="flex justify-end gap-1">
                                            <button
                                              type="button"
                                              className="rounded-full p-2 hover:bg-muted"
                                              title="Daily cost / commitment log"
                                              onClick={() => navigate(`/well-cost/log/${item.id}`)}
                                            >
                                              <History className="size-4" />
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded-full p-2 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                                              title={transactions.some((t) => t.costCentreId === item.id) ? "Export this cost centre's entries as CSV" : "No entries to export yet"}
                                              disabled={!transactions.some((t) => t.costCentreId === item.id)}
                                              onClick={() => exportCostCentreCsv(item, transactions.filter((t) => t.costCentreId === item.id))}
                                            >
                                              <Download className="size-4" />
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded-full p-2 hover:bg-muted"
                                              title="View"
                                              onClick={() => openViewCostCentre(item)}
                                            >
                                              <Eye className="size-4" />
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded-full p-2 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                                              title={canEdit ? "Edit" : "Only Admins can edit"}
                                              disabled={!canEdit}
                                              onClick={() => openEditCostCentre(item)}
                                            >
                                              <Pencil className="size-4" />
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded-full p-2 text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-40"
                                              title={canDelete ? "Delete" : "Only Admins can delete"}
                                              disabled={!canDelete}
                                              onClick={() => setDeleteTarget(item)}
                                            >
                                              <Trash2 className="size-4" />
                                            </button>
                                          </div>
                                        </TableCell>
                                      </TableRow>
                                      </HoverPreview>
                                    )
                                  })}
                                  {group.items.length > 1 && renderGroupSubtotal(group.key, group.items)}
                                    </Fragment>
                                  ))}
                                </TableBody>
                              </Table>
                            ) : (
                              <div className="p-6 text-center text-sm text-muted-foreground">
                                {q ? "No cost / fund centres match your search." : "No cost / fund centres yet."}
                              </div>
                            )}
                          </div>
                        )
                      })}

                      <Button
                        variant="outline"
                        className="self-start"
                        disabled={!canAdd}
                        title={canAdd ? "Add service description" : "Only Admins can add service descriptions"}
                        onClick={() => setServiceDialogOpen(true)}
                      >
                        <Plus /> Add Service Description
                      </Button>
                    </div>
                  </TabsContent>
                )
              })}
            </Tabs>
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center text-muted-foreground">
              <Drill className="size-8" />
              <h4 className="font-medium text-foreground">No departments yet</h4>
              <p className="text-sm">Add a department to start this well's cost structure.</p>
            </div>
          )}
        </>
      ) : null}

      <WellDrawer open={wellDrawerOpen} well={null} onOpenChange={setWellDrawerOpen} onSubmit={handleSaveWell} />

      {afeDialogOpen && selectedWell && (
        <WellAfeDialog
          open={afeDialogOpen}
          onOpenChange={setAfeDialogOpen}
          wellId={selectedWell.id}
          wellName={selectedWell.name}
          afes={afes.filter((a) => a.wellId === selectedWell.id)}
          canEdit={canEdit}
          canDelete={canDelete}
          saving={upsertAfe.isPending}
          onSave={handleSaveAfe}
          onDelete={handleDeleteAfe}
          onViewAfe={(afe) => {
            setAfeDialogOpen(false)
            navigate("/well-cost/afe", { state: { wellId: afe.wellId, afeId: afe.id } })
          }}
        />
      )}

      {wellDataDialogOpen && selectedWell && (
        <WellDataDialog
          open={wellDataDialogOpen}
          onOpenChange={setWellDataDialogOpen}
          wellId={selectedWell.id}
          wellName={selectedWell.name}
          milestones={milestones.filter((m) => m.wellId === selectedWell.id)}
          canEdit={canLogEntry}
          canDelete={canDelete}
          onSave={handleSaveMilestone}
          onDelete={handleDeleteMilestone}
        />
      )}

      <NameDialog
        open={deptDialogOpen}
        title="Add Department"
        label="Department name"
        placeholder="e.g. Geology"
        submitting={addDepartment.isPending}
        onOpenChange={setDeptDialogOpen}
        onSubmit={handleAddDepartment}
      />

      <NameDialog
        open={serviceDialogOpen}
        title="Add Service Description"
        label="Service description"
        placeholder="e.g. Drilling Fluids"
        submitting={addServiceCategory.isPending}
        onOpenChange={setServiceDialogOpen}
        onSubmit={handleAddServiceCategory}
      />

      {centreDrawer.open && selectedWell && (
        <WellCostCentreDrawer
          open={centreDrawer.open}
          item={centreDrawer.item}
          wellId={selectedWell.id}
          departmentId={centreDrawer.departmentId}
          serviceCategoryId={centreDrawer.serviceCategoryId}
          readOnly={centreDrawer.readOnly}
          wellDates={mudEngineeringDatesForWell(selectedWell.id, milestones)}
          onOpenChange={(v) => !v && setCentreDrawer(BLANK_DRAWER_STATE)}
          onSubmit={handleSaveCostCentre}
        />
      )}

      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this cost / fund centre?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && `${deleteTarget.costCentre}${deleteTarget.fundCentre ? ` / ${deleteTarget.fundCentre}` : ""} will be permanently deleted.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

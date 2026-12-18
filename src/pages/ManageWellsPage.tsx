import { Archive, ArchiveRestore, Drill, Pencil, Plus, Search, Trash2 } from "lucide-react"
import { useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { HoverPreview } from "@/components/shared/HoverPreview"
import { WellDrawer } from "@/components/wells/WellDrawer"
import { WellPreviewFromLists } from "@/components/wells/WellHoverPreviews"
import { useWellCostCentresQuery } from "@/hooks/useWellCostCentres"
import { useWellCostTransactionsQuery } from "@/hooks/useWellCostTransactions"
import { WELL_STATUS_OPTIONS, wellStatusTone, WELL_STATUS_TONE_CLASSES } from "@/lib/wellCost"
import { cn, errorMessage } from "@/lib/utils"
import { useAuth } from "@/hooks/useAuth"
import { useDeleteWell, useUpsertWell, useWellsQuery } from "@/hooks/useWells"
import type { Well } from "@/types/well"

const ARCHIVE_FILTER_OPTIONS = ["Active", "Archived", "All"] as const

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "2026-09-26" reads as "26 Sep 2026". Anything else is shown as stored. */
function fmtStartDate(iso: string | null | undefined): string {
  const m = iso?.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return iso || "—"
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`
}

/** Icon buttons for a row. Shared by the card list (mobile) and the table (desktop). */
function RowActions({
  well,
  canEdit,
  canDelete,
  onEdit,
  onArchiveToggle,
  onDelete,
}: {
  well: Well
  canEdit: boolean
  canDelete: boolean
  onEdit: () => void
  onArchiveToggle: () => void
  onDelete: () => void
}) {
  const btn =
    "grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
  return (
    <div className="flex items-center justify-end gap-0.5">
      <button
        type="button"
        className={btn}
        title={canEdit ? "Edit" : "Only Admins can edit wells"}
        aria-label="Edit well"
        disabled={!canEdit}
        onClick={(e) => {
          e.stopPropagation()
          onEdit()
        }}
      >
        <Pencil className="size-4" />
      </button>
      <button
        type="button"
        className={btn}
        title={canEdit ? (well.archived ? "Restore" : "Archive") : "Only Admins can archive wells"}
        aria-label={well.archived ? "Restore well" : "Archive well"}
        disabled={!canEdit}
        onClick={(e) => {
          e.stopPropagation()
          onArchiveToggle()
        }}
      >
        {well.archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
      </button>
      <button
        type="button"
        className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
        title={canDelete ? "Delete" : "Only Admins can delete wells"}
        aria-label="Delete well"
        disabled={!canDelete}
        onClick={(e) => {
          e.stopPropagation()
          onDelete()
        }}
      >
        <Trash2 className="size-4" />
      </button>
    </div>
  )
}

/** Status as a coloured pill with a dot, using the app's shared status tones. */
function StatusPill({ status }: { status: string | null | undefined }) {
  const tone = wellStatusTone(status)
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium", WELL_STATUS_TONE_CLASSES[tone])}>
      <span className="size-1.5 rounded-full bg-current opacity-70" aria-hidden />
      {status || "—"}
    </span>
  )
}

function SummaryCard({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3 shadow-sm">
      <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-2xl font-semibold tabular-nums">{value}</span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
    </div>
  )
}

export default function ManageWellsPage() {
  const { can } = useAuth()
  const navigate = useNavigate()
  const wellsQuery = useWellsQuery()
  const costCentresQuery = useWellCostCentresQuery()
  const transactionsQuery = useWellCostTransactionsQuery()
  const upsertWell = useUpsertWell()
  const deleteWell = useDeleteWell()

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editingWell, setEditingWell] = useState<Well | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Well | null>(null)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<string>("All")
  const [archiveFilter, setArchiveFilter] = useState<(typeof ARCHIVE_FILTER_OPTIONS)[number]>("Active")

  const wells = useMemo(() => wellsQuery.data ?? [], [wellsQuery.data])
  const filteredWells = useMemo(() => {
    const q = search.trim().toLowerCase()
    return wells
      .filter((w) => archiveFilter === "All" || (archiveFilter === "Archived" ? w.archived : !w.archived))
      .filter((w) => statusFilter === "All" || w.status === statusFilter)
      .filter((w) => !q || [w.name, w.code, w.field, w.operator].some((field) => (field || "").toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [wells, search, statusFilter, archiveFilter])

  // Summary counts cover live (non-archived) wells only, so they match the default view.
  const liveCounts = useMemo(() => {
    const live = wells.filter((w) => !w.archived)
    const count = (s: string) => live.filter((w) => w.status === s).length
    return {
      total: live.length,
      active: count("Active"),
      planned: count("Planned"),
      completed: count("Completed"),
      suspended: count("Suspended"),
    }
  }, [wells])

  function openAdd() {
    setEditingWell(null)
    setDrawerOpen(true)
  }
  function openEdit(w: Well) {
    setEditingWell(w)
    setDrawerOpen(true)
  }

  function handleSave(record: Well) {
    upsertWell.mutate(record, {
      onSuccess: () => {
        toast.success(editingWell ? "Well updated." : "Well added.")
        setDrawerOpen(false)
        setEditingWell(null)
      },
      onError: (e) => toast.error(errorMessage(e, "Could not save well.")),
    })
  }

  function handleArchiveToggle(w: Well) {
    upsertWell.mutate(
      { ...w, archived: !w.archived },
      {
        onSuccess: () => toast.success(w.archived ? "Well restored." : "Well archived."),
        onError: (e) => toast.error(errorMessage(e, "Could not update well.")),
      }
    )
  }

  function handleDeleteConfirm() {
    if (!deleteTarget) return
    deleteWell.mutate(deleteTarget, {
      onSuccess: () => toast.success("Well deleted."),
      onError: (e) => toast.error(errorMessage(e, "Could not delete well.")),
    })
    setDeleteTarget(null)
  }

  if (wellsQuery.isLoading) {
    return (
      <div className="grid grid-cols-1 gap-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    )
  }

  if (wellsQuery.isError) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-6 text-sm text-destructive">
        <p>
          Could not load wells. Check your connection to Supabase in Settings → Cloud Sync, and that
          supabase/well_cost_setup.sql has been run.
        </p>
        <p className="mt-2 font-mono text-xs opacity-80">{errorMessage(wellsQuery.error)}</p>
      </div>
    )
  }

  const canEdit = can("edit", "well")
  const canDelete = can("delete", "well")
  const canAdd = can("add", "well")

  return (
    <div className="grid grid-cols-1 gap-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <SummaryCard label="Live wells" value={liveCounts.total} />
        <SummaryCard label="Active" value={liveCounts.active} />
        <SummaryCard label="Planned" value={liveCounts.planned} />
        <SummaryCard label="Completed" value={liveCounts.completed} />
        <SummaryCard label="Suspended" value={liveCounts.suspended} />
      </div>

      <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4">
          <div>
            <h3 className="text-base font-semibold">Wells</h3>
            <p className="text-xs text-muted-foreground">
              {filteredWells.length} of {wells.length} shown
            </p>
          </div>
          <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
            <div className="relative w-full max-w-xs">
              <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-8"
                placeholder="Search name, code, field, operator…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="All">All statuses</SelectItem>
                {WELL_STATUS_OPTIONS.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={archiveFilter} onValueChange={(v) => setArchiveFilter(v as (typeof ARCHIVE_FILTER_OPTIONS)[number])}>
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ARCHIVE_FILTER_OPTIONS.map((o) => (
                  <SelectItem key={o} value={o}>
                    {o}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" disabled={!canAdd} title={canAdd ? "Add well" : "Only Admins can add wells"} onClick={openAdd}>
              <Plus /> Add New Well
            </Button>
          </div>
        </div>

        {filteredWells.length ? (
          <>
            {/* Card list below md, table at md+. */}
            <div className="divide-y md:hidden">
              {filteredWells.map((w) => (
                <div
                  key={w.id}
                  className={cn("p-4 transition-colors active:bg-muted/50", w.archived && "opacity-60")}
                  onClick={() => navigate("/well-cost/structure", { state: { wellId: w.id } })}
                >
                  <div className="flex items-start gap-3">
                    <div className="grid size-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                      <Drill className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold">{w.name}</span>
                        <StatusPill status={w.status} />
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[w.code, w.field, w.operator].filter(Boolean).join(" · ") || "—"}
                      </div>
                      <div className="mt-2 flex items-center justify-between">
                        <span className="text-xs text-muted-foreground">Started {fmtStartDate(w.startDate)}</span>
                        <RowActions
                          well={w}
                          canEdit={canEdit}
                          canDelete={canDelete}
                          onEdit={() => openEdit(w)}
                          onArchiveToggle={() => handleArchiveToggle(w)}
                          onDelete={() => setDeleteTarget(w)}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <Table containerClassName="hidden md:block">
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead className="pl-5">Well</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead>Field</TableHead>
                  <TableHead>Operator</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Start date</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredWells.map((w) => (
                  <HoverPreview
                    key={w.id}
                    preview={<WellPreviewFromLists well={w} costCentres={costCentresQuery.data ?? []} transactions={transactionsQuery.data ?? []} />}
                  >
                    <TableRow
                      className={cn("group cursor-pointer", w.archived && "opacity-60")}
                      onClick={() => navigate("/well-cost/structure", { state: { wellId: w.id } })}
                    >
                      <TableCell className="py-3 pl-5">
                        <div className="flex items-center gap-3">
                          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                            <Drill className="size-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="truncate font-semibold">{w.name}</div>
                            {w.archived && <div className="text-xs text-muted-foreground">Archived</div>}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        {w.code ? (
                          <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs">{w.code}</span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{w.field || "—"}</TableCell>
                      <TableCell className="text-muted-foreground">{w.operator || "—"}</TableCell>
                      <TableCell>
                        <StatusPill status={w.status} />
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">{fmtStartDate(w.startDate)}</TableCell>
                      <TableCell className="pr-5">
                        <div className="opacity-60 transition-opacity group-hover:opacity-100">
                          <RowActions
                            well={w}
                            canEdit={canEdit}
                            canDelete={canDelete}
                            onEdit={() => openEdit(w)}
                            onArchiveToggle={() => handleArchiveToggle(w)}
                            onDelete={() => setDeleteTarget(w)}
                          />
                        </div>
                      </TableCell>
                    </TableRow>
                  </HoverPreview>
                ))}
              </TableBody>
            </Table>
          </>
        ) : wells.length ? (
          <div className="flex flex-col items-center gap-2 p-12 text-center text-muted-foreground">
            <Search className="size-8" />
            <h4 className="font-medium text-foreground">No matching wells</h4>
            <p className="text-sm">Try a different search, status, or archive filter.</p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 p-12 text-center text-muted-foreground">
            <Drill className="size-8" />
            <h4 className="font-medium text-foreground">No wells yet</h4>
            <p className="text-sm">Add a new well to get started.</p>
          </div>
        )}
      </div>

      <WellDrawer open={drawerOpen} well={editingWell} onOpenChange={setDrawerOpen} onSubmit={handleSave} />

      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this well?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget &&
                `${deleteTarget.name} and its entire cost structure (all cost/fund centre rows) will be permanently deleted.`}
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

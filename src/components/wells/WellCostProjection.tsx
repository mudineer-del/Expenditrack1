import { Fragment, useMemo, useRef, useState, type ReactNode } from "react"
import { Area, CartesianGrid, ComposedChart, Line, LineChart, ReferenceArea, ReferenceLine, Scatter, ScatterChart, XAxis, YAxis, ZAxis } from "recharts"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { fmtCurrency } from "@/lib/wellCost"
import { downloadChartPng, downloadCsv, todayStamp } from "@/lib/chartExport"
import {
  MAX_FORECAST_DAYS,
  activityCells,
  actualCurvesByWbs,
  burnRate,
  casingCurveDate,
  casingSections,
  costAtDepthDays,
  costAtMilestones,
  costPerMetre,
  cumulativeWithForecast,
  dailyActualSpend,
  forecastAtCompletion,
  forecastBand,
  importedDates,
  projectionStatus,
  toCsv,
  totalActual,
  wbsCurveValueAt,
  type ProjectionStatus,
} from "@/lib/projection"
import type { WellCostTransaction } from "@/types/wellCost"
import type { WellMilestone } from "@/types/wellMilestone"
import { casingSizeFromLabel, holeBelowCasing, parseCasingSchedule, type WellDailyDepth } from "@/types/wellDailyDepth"
import { cn } from "@/lib/utils"

const chartConfig = {
  actual: { label: "Actual", color: "var(--dataviz-3)" },
  forecast: { label: "Forecast", color: "var(--dataviz-5)" },
} satisfies ChartConfig

const STATUS_COLOUR: Record<ProjectionStatus, string> = {
  "On track": "var(--status-cleared)",
  "At risk": "var(--status-under)",
  "Over budget": "var(--status-returned)",
  "No budget": "var(--muted-foreground)",
}

const DEFAULT_REMAINING_DAYS = 30
/** Series that shape the forecast band. They are drawn but left out of the tooltip. */
const BAND_SERIES = new Set(["Band base", "Forecast range"])

/** Axis styling shared by the charts: readable tick labels, visible axis lines, soft grid. */
const AXIS_TICK = { fill: "var(--foreground)", fontSize: 12, fontWeight: 500 }
const AXIS_LINE = { stroke: "var(--muted-foreground)", strokeOpacity: 0.6 }
const GRID_PROPS = { stroke: "var(--border)", strokeDasharray: "3 4" }
const CHART_HEIGHT = "h-64 md:h-72 2xl:h-80"

/** A short line sample for a chart legend: solid for actuals, dashed for plans and forecasts. */
function LegendLine({ colour, dashed = false, children }: { colour: string; dashed?: boolean; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <svg width="18" height="6" aria-hidden="true">
        <line x1="0" y1="3" x2="18" y2="3" stroke={colour} strokeWidth="2" strokeDasharray={dashed ? "4 3" : undefined} />
      </svg>
      {children}
    </span>
  )
}

/** Text on a chart line. Labels are offset by row and side so that casings set close together do not
 *  overprint. The SVG title gives a native hover tooltip with the full detail. */
function LineLabel({
  viewBox,
  text,
  tip,
  row,
  end = false,
}: {
  viewBox?: { x?: number; y?: number; width?: number }
  text: string
  tip: string
  row: number
  end?: boolean
}) {
  const x = viewBox?.x ?? 0
  const y = viewBox?.y ?? 0
  const w = viewBox?.width ?? 0
  return (
    <text x={end ? x + w - 6 : x + 6} y={y + 14 + row * 13} textAnchor={end ? "end" : "start"} fontSize={11} fontWeight={600} fill="var(--foreground)">
      <title>{tip}</title>
      {text}
    </text>
  )
}

/** A chart with its title, export buttons, legend and an accessible summary. */
function ChartPanel({
  title,
  summary,
  legend,
  pngName,
  onCsv,
  children,
}: {
  title: string
  summary: string
  legend?: ReactNode
  pngName: string
  onCsv: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-muted-foreground">{title}</div>
        <div className="flex gap-1.5">
          <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={() => ref.current && downloadChartPng(ref.current, `${pngName}-${todayStamp()}.png`)}>
            PNG
          </Button>
          <Button variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={onCsv}>
            CSV
          </Button>
        </div>
      </div>
      {legend ? <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">{legend}</div> : null}
      <div ref={ref} role="img" aria-label={summary}>
        {children}
      </div>
    </div>
  )
}

/** Casing size in inches the way the field writes it: "13.375" -> `13-3/8`, "9.625" -> `9-5/8`, "7" -> `7`. */
function casingInches(size: string): string {
  const n = Number(size)
  const whole = Math.floor(n)
  const eighths = Math.round((n - whole) * 8)
  if (eighths === 0) return String(whole)
  const g = [8, 4, 2, 1].find((d) => eighths % d === 0) ?? 1
  return `${whole}-${eighths / g}/${8 / g}`
}

interface CasingMark {
  size: string
  depth: number
  /** True when only the planned shoe depth is known (no actual depth yet). */
  planned: boolean
  /** Day the casing was run: the Well Data actual (else planned) date, else the first saved report
   *  schedule that lists it. null when none is known. */
  date: string | null
}

/** Casing shoes for the charts: Well Data casing rows (actual depth, else planned) plus any casing
 *  run in a saved report schedule that is not already marked, shallowest first. */
function casingMarks(milestones: WellMilestone[], depths: WellDailyDepth[]): CasingMark[] {
  const marks = new Map<string, CasingMark>()
  for (const m of milestones) {
    const size = casingSizeFromLabel(m.label)
    if (!size) continue
    const depth = m.actualDepth !== "" ? Number(m.actualDepth) : m.plannedDepth !== "" ? Number(m.plannedDepth) : null
    if (depth === null) continue
    marks.set(`${size}@${Math.round(depth)}`, { size, depth, planned: m.actualDepth === "", date: m.actualDate || m.plannedDate || null })
  }
  for (const d of depths) {
    for (const r of parseCasingSchedule(d.casingSize ?? "")) {
      const key = `${r.size}@${Math.round(r.depth)}`
      const prev = marks.get(key)
      if (!prev) marks.set(key, { size: r.size, depth: r.depth, planned: false, date: d.entryDate })
      else if (!prev.date) prev.date = d.entryDate
    }
  }
  return [...marks.values()].sort((a, b) => a.depth - b.depth)
}

function casingText(c: CasingMark): string {
  return `${casingInches(c.size)}" @ ${c.depth} m${c.planned ? " (plan)" : ""}`
}

function casingTip(c: CasingMark): string {
  return `${casingInches(c.size)}" casing, ${c.planned ? "planned" : "set"} at ${c.depth} m${c.date ? ` on ${c.date}` : ""}`
}

/** Projection for one well: spend to date, a burn-rate forecast with its uncertainty band over a user-set
 *  number of remaining days, status against the budget, the cumulative S-curve with casings and milestones,
 *  cost against depth, depth against date, and a day-by-day activity strip. Only actual entries count;
 *  commitments are left out of the forecast. */
export function WellCostProjection({
  transactions,
  costCentreIds,
  milestones,
  depths,
  budget,
  wbsCentres,
  wbsBudgets,
  currency = "USD",
}: {
  transactions: WellCostTransaction[]
  costCentreIds: Set<string>
  milestones: WellMilestone[]
  /** Measured depth per report date for this well; falls back to milestones until any are captured. */
  depths: WellDailyDepth[]
  budget: number
  /** Cost centre id to its WBS code, for the per-code S-curves. */
  wbsCentres: Map<string, string>
  /** AFE budget per WBS code. */
  wbsBudgets: Record<string, number>
  currency?: string
}) {
  const [remainingInput, setRemainingInput] = useState(String(DEFAULT_REMAINING_DAYS))
  const remainingDays = Math.min(MAX_FORECAST_DAYS, Math.max(0, Math.floor(Number(remainingInput)) || 0))

  const daily = useMemo(() => dailyActualSpend(transactions, costCentreIds), [transactions, costCentreIds])
  const imported = useMemo(() => importedDates(transactions, costCentreIds), [transactions, costCentreIds])
  const actual = useMemo(() => totalActual(daily), [daily])
  const rate = useMemo(() => burnRate(daily, 7), [daily])
  const forecast = forecastAtCompletion(actual, rate, remainingDays)
  const status = projectionStatus(forecast, budget)
  const points = useMemo(() => cumulativeWithForecast(daily, rate, remainingDays), [daily, rate, remainingDays])
  const bandByDate = useMemo(() => new Map(forecastBand(daily, rate, remainingDays).map((b) => [b.date, b])), [daily, rate, remainingDays])
  // One actual line per WBS code that has spend, each with its AFE budget as a dashed line in the same colour.
  const wbsCurves = useMemo(() => actualCurvesByWbs(transactions, wbsCentres), [transactions, wbsCentres])
  const curveKey = (i: number) => `wbs${i}`
  const curveColour = (i: number) => `var(--dataviz-${(i % 6) + 1})`
  const chartData = useMemo(
    () =>
      points.map((p) => {
        const row: Record<string, string | number | undefined> = { ...p }
        wbsCurves.forEach((c, i) => {
          row[curveKey(i)] = wbsCurveValueAt(c, p.date)
        })
        const band = bandByDate.get(p.date)
        if (band) {
          row.bandBase = band.low
          row.bandSpan = Math.round((band.high - band.low) * 100) / 100
        }
        return row
      }),
    [points, wbsCurves, bandByDate]
  )
  const chartDates = useMemo(() => chartData.map((p) => String(p.date)), [chartData])
  const cells = useMemo(() => activityCells(daily, 90, imported), [daily, imported])
  const maxCell = Math.max(0, ...cells.map((c) => c.amount))
  const depthDayPoints = useMemo(() => costAtDepthDays(depths, daily), [depths, daily])
  const depthPoints = useMemo(() => (depthDayPoints.length ? depthDayPoints : costAtMilestones(milestones, daily)), [depthDayPoints, milestones, daily])
  const depthSource = depthDayPoints.length ? "daily depth" : "milestones"
  const depthSeries = useMemo(
    () =>
      depths
        .filter((d) => d.depthMd !== "" && Number.isFinite(Number(d.depthMd)))
        .map((d) => ({ date: d.entryDate, depth: Number(d.depthMd) }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    [depths]
  )
  const casings = useMemo(() => casingMarks(milestones, depths), [milestones, depths])
  const holeSections = useMemo(() => casingSections(casings, holeBelowCasing), [casings])
  // A casing is drawn on the first chart date on or after the day it was run; casings dated beyond the
  // last chart date are left off the S-curve.
  const casingCurveLines = useMemo(
    () =>
      casings.flatMap((c) => {
        const x = c.date ? casingCurveDate(chartDates, c.date) : null
        return x ? [{ ...c, x }] : []
      }),
    [casings, chartDates]
  )
  // Non-casing milestones with an actual date (spud, section TD, cementation) mark the S-curve too.
  const eventMarks = useMemo(
    () =>
      milestones.flatMap((m) => {
        if (casingSizeFromLabel(m.label) || !m.actualDate) return []
        const x = casingCurveDate(chartDates, m.actualDate)
        return x ? [{ label: m.label, date: m.actualDate, x }] : []
      }),
    [milestones, chartDates]
  )
  const deepest = Math.max(0, ...depthSeries.map((d) => d.depth), ...milestones.map((m) => (m.actualDepth === "" ? 0 : Number(m.actualDepth))))
  const costPerM = costPerMetre(actual, deepest)
  const forecastPct = budget > 0 ? Math.min(100, (forecast / budget) * 100) : 0
  const money = (v: number) => fmtCurrency(v, currency)

  const kpis = [
    { label: "Actual to date", value: money(actual) },
    { label: "Burn rate (7-day avg / day)", value: money(rate) },
    { label: "Forecast at completion", value: money(forecast) },
    { label: "Cost per metre", value: costPerM === null ? "—" : `${money(costPerM)} / m`, hint: costPerM === null ? "Needs a measured depth" : `Deepest ${deepest} m` },
  ]

  const sCurveSummary =
    `Cumulative cost S-curve: ${money(actual)} spent to date, forecast ${money(forecast)} at completion` +
    (budget > 0 ? `, budget ${money(budget)}` : "") +
    (casingCurveLines.length ? `. ${casingCurveLines.length} casing${casingCurveLines.length === 1 ? "" : "s"} marked.` : ".")

  const exportSCurve = () => {
    const wbsHeaders = wbsCurves.map((c) => `${c.code} actual`)
    const rows: (string | number | null | undefined)[][] = [["Date", "Actual", "Forecast", "Forecast low", "Forecast high", ...wbsHeaders]]
    for (const p of chartData) {
      const low = p.bandBase as number | undefined
      const span = p.bandSpan as number | undefined
      rows.push([
        String(p.date),
        p.actual,
        p.forecast,
        low,
        low !== undefined && span !== undefined ? Math.round((low + span) * 100) / 100 : undefined,
        ...wbsCurves.map((_, i) => p[curveKey(i)] as number | undefined),
      ])
    }
    downloadCsv(`s-curve-${todayStamp()}.csv`, toCsv(rows))
  }

  const exportDepth = () => {
    const rows: (string | number | null | undefined)[][] = [["Date", "Depth (m)", "Cumulative cost", "Label"]]
    for (const p of depthPoints) rows.push([p.date, p.depth, p.cumulativeCost, p.label])
    downloadCsv(`cost-vs-depth-${todayStamp()}.csv`, toCsv(rows))
  }

  const exportDepthDate = () => {
    const rows: (string | number | null | undefined)[][] = [["Date", "Depth (m)"]]
    for (const d of depthSeries) rows.push([d.date, d.depth])
    downloadCsv(`depth-vs-date-${todayStamp()}.csv`, toCsv(rows))
  }

  return (
    <div className="rounded-2xl border bg-card p-4 shadow-sm md:rounded-lg md:shadow-none">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="text-sm font-semibold">Cost Projection</span>
          <p className="text-xs text-muted-foreground">Burn-rate forecast from the last 7 calendar days. Actuals only; commitments are excluded.</p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="projection-remaining" className="text-xs text-muted-foreground">Days remaining</Label>
          <Input
            id="projection-remaining"
            type="number"
            min={0}
            max={MAX_FORECAST_DAYS}
            className="h-8 w-24"
            value={remainingInput}
            onChange={(e) => setRemainingInput(e.target.value)}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {kpis.map((k) => (
          <div key={k.label} className="rounded-xl border bg-background p-3">
            <div className="text-xs text-muted-foreground">{k.label}</div>
            <div className="mt-0.5 truncate text-lg font-semibold tabular-nums">{k.value}</div>
            {k.hint ? <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{k.hint}</div> : null}
          </div>
        ))}
        <div className="rounded-xl border bg-background p-3">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>Forecast vs budget</span>
            <span className="rounded-full px-2 py-0.5 text-[11px] font-medium text-white" style={{ backgroundColor: STATUS_COLOUR[status] }}>
              {status}
            </span>
          </div>
          <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full transition-all" style={{ width: `${forecastPct.toFixed(1)}%`, backgroundColor: STATUS_COLOUR[status] }} />
          </div>
          <div className="mt-1 text-xs tabular-nums text-muted-foreground">
            {budget > 0 ? `Budget ${money(budget)}` : "No budget set for this well"}
          </div>
        </div>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        {points.length ? (
          <ChartPanel
            title="Cumulative cost (S-curve)"
            summary={sCurveSummary}
            pngName="s-curve"
            onCsv={exportSCurve}
            legend={
              <>
                <LegendLine colour="var(--dataviz-3)">Actual</LegendLine>
                <LegendLine colour="var(--dataviz-5)" dashed>Forecast</LegendLine>
                <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] opacity-30" style={{ backgroundColor: "var(--dataviz-5)" }} />Forecast range</span>
                {budget > 0 ? <LegendLine colour="var(--status-returned)" dashed>Budget</LegendLine> : null}
                {wbsCurves.map((c, i) => (
                  <LegendLine key={c.code} colour={curveColour(i)}>{c.code}</LegendLine>
                ))}
                {casingCurveLines.length ? <LegendLine colour="var(--muted-foreground)">Casing set</LegendLine> : null}
                {casingCurveLines.some((c) => c.planned) ? <LegendLine colour="var(--muted-foreground)" dashed>Casing planned</LegendLine> : null}
                {eventMarks.length ? <LegendLine colour="var(--dataviz-2)" dashed>Milestone</LegendLine> : null}
              </>
            }
          >
            <ChartContainer config={chartConfig} className={cn("w-full", CHART_HEIGHT)}>
              <ComposedChart data={chartData} margin={{ left: 4, right: 12 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="date" tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} minTickGap={24} tickFormatter={(v: string) => v.slice(5)} />
                <YAxis tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} width={88} tickFormatter={(v) => money(v)} />
                <ChartTooltip
                  content={
                    <ChartTooltipContent
                      formatter={(value, name, item) => {
                        if (BAND_SERIES.has(String(name))) return null
                        return (
                          <>
                            <span className="size-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: item.color }} />
                            <span className="text-muted-foreground">{name}</span>
                            <span className="ml-auto font-mono tabular-nums">{money(Number(value))}</span>
                          </>
                        )
                      }}
                    />
                  }
                />
                {budget > 0 ? <ReferenceLine y={budget} stroke="var(--status-returned)" strokeDasharray="4 4" label={{ value: "Budget", fontSize: 11, fill: "var(--muted-foreground)" }} /> : null}
                <Area type="monotone" dataKey="bandBase" name="Band base" stackId="band" stroke="none" fill="transparent" legendType="none" isAnimationActive={false} />
                <Area type="monotone" dataKey="bandSpan" name="Forecast range" stackId="band" stroke="none" fill="var(--dataviz-5)" fillOpacity={0.14} isAnimationActive={false} />
                {casingCurveLines.map((c, i) => (
                  <ReferenceLine
                    key={`${c.size}@${c.depth}`}
                    x={c.x}
                    stroke="var(--muted-foreground)"
                    strokeWidth={1.5}
                    strokeDasharray={c.planned ? "3 3" : undefined}
                    label={<LineLabel text={casingText(c)} tip={casingTip(c)} row={i % 3} end={i % 2 === 1} />}
                  />
                ))}
                {eventMarks.map((e) => (
                  <ReferenceLine
                    key={`ev-${e.label}-${e.date}`}
                    x={e.x}
                    stroke="var(--dataviz-2)"
                    strokeWidth={1.5}
                    strokeDasharray="1 3"
                    label={{ value: e.label, position: "insideBottomLeft", fontSize: 10, fill: "var(--muted-foreground)" }}
                  />
                ))}
                <Line type="monotone" dataKey="actual" name="Actual" stroke="var(--color-actual)" strokeWidth={2} dot={false} connectNulls={false} />
                <Line type="monotone" dataKey="forecast" name="Forecast" stroke="var(--color-forecast)" strokeWidth={2} strokeDasharray="6 4" dot={false} connectNulls={false} />
                {wbsCurves.map((c, i) => (
                  <Fragment key={c.code}>
                    <Line type="monotone" dataKey={curveKey(i)} name={`${c.code} actual`} stroke={curveColour(i)} strokeWidth={1.5} dot={false} connectNulls={false} />
                    {(wbsBudgets[c.code] ?? 0) > 0 ? <ReferenceLine y={wbsBudgets[c.code]} stroke={curveColour(i)} strokeDasharray="4 4" /> : null}
                  </Fragment>
                ))}
              </ComposedChart>
            </ChartContainer>
          </ChartPanel>
        ) : (
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">Cumulative cost (S-curve)</div>
            <div className={cn("flex items-center justify-center text-sm text-muted-foreground", CHART_HEIGHT)}>No actual spend logged for this well yet</div>
          </div>
        )}

        {depthPoints.length ? (
          <ChartPanel
            title={`Cost versus depth (${depthSource})`}
            summary={`Cost against depth: ${depthPoints.length} reading${depthPoints.length === 1 ? "" : "s"}, deepest ${deepest} m, cumulative ${money(depthPoints[depthPoints.length - 1].cumulativeCost)}.`}
            pngName="cost-vs-depth"
            onCsv={exportDepth}
            legend={
              <>
                <LegendLine colour="var(--dataviz-3)">Cumulative cost</LegendLine>
                {casings.length ? <LegendLine colour="var(--muted-foreground)">Casing shoe</LegendLine> : null}
                {casings.some((c) => c.planned) ? <LegendLine colour="var(--muted-foreground)" dashed>Casing planned</LegendLine> : null}
                {holeSections.some((s) => s.hole) ? <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] bg-muted-foreground/20" />Hole section</span> : null}
              </>
            }
          >
            <ChartContainer config={chartConfig} className={cn("w-full", CHART_HEIGHT)}>
              <ScatterChart margin={{ left: 4, right: 12 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis type="number" dataKey="depth" name="Depth" unit=" m" tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} />
                <YAxis type="number" dataKey="cumulativeCost" name="Cumulative cost" tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} width={88} tickFormatter={(v) => money(v)} />
                <ZAxis range={[60, 60]} />
                <ChartTooltip
                  content={
                    <ChartTooltipContent
                      hideLabel
                      formatter={(_, __, item) => {
                        const p = item.payload as { label: string; depth: number; cumulativeCost: number; date: string }
                        return (
                          <div className="grid gap-0.5">
                            <span className="font-medium">{p.label}</span>
                            <span className="text-muted-foreground">{p.date} · {p.depth} m</span>
                            <span className="tabular-nums">{money(p.cumulativeCost)}</span>
                          </div>
                        )
                      }}
                    />
                  }
                />
                {holeSections.map((s, i) =>
                  s.hole ? (
                    <ReferenceArea
                      key={`hole-${s.size}@${s.to}`}
                      x1={s.from}
                      x2={s.to}
                      fill="var(--muted-foreground)"
                      fillOpacity={i % 2 ? 0.1 : 0.05}
                      label={{ value: `${s.hole} hole`, position: "insideTop", fontSize: 10, fill: "var(--muted-foreground)" }}
                    />
                  ) : null
                )}
                <Scatter data={depthPoints} fill="var(--color-actual)" line={{ stroke: "var(--color-actual)", strokeWidth: 2 }} />
                {casings.map((c, i) => (
                  <ReferenceLine
                    key={`${c.size}@${c.depth}`}
                    x={c.depth}
                    stroke="var(--muted-foreground)"
                    strokeWidth={1.5}
                    strokeDasharray={c.planned ? "3 3" : undefined}
                    label={<LineLabel text={casingText(c)} tip={casingTip(c)} row={i % 3} end />}
                  />
                ))}
              </ScatterChart>
            </ChartContainer>
          </ChartPanel>
        ) : (
          <div>
            <div className="mb-1.5 text-xs font-medium text-muted-foreground">Cost versus depth ({depthSource})</div>
            <div className={cn("flex items-center justify-center p-4 text-center text-sm text-muted-foreground", CHART_HEIGHT)}>
              No depth recorded yet. Enter depth in the Field Entry form or import daily reports to see cost against depth.
            </div>
          </div>
        )}
      </div>

      {depthSeries.length ? (
        <div className="mt-4">
          <ChartPanel
            title="Depth versus date"
            summary={`Depth against date: ${depthSeries.length} reading${depthSeries.length === 1 ? "" : "s"}, from ${depthSeries[0].depth} m on ${depthSeries[0].date} to ${depthSeries[depthSeries.length - 1].depth} m on ${depthSeries[depthSeries.length - 1].date}.`}
            pngName="depth-vs-date"
            onCsv={exportDepthDate}
            legend={
              <>
                <LegendLine colour="var(--dataviz-3)">Measured depth</LegendLine>
                {casings.length ? <LegendLine colour="var(--muted-foreground)">Casing shoe</LegendLine> : null}
              </>
            }
          >
            <ChartContainer config={chartConfig} className={cn("w-full", CHART_HEIGHT)}>
              <LineChart data={depthSeries} margin={{ left: 4, right: 12 }}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="date" tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} minTickGap={24} tickFormatter={(v: string) => v.slice(5)} />
                <YAxis type="number" reversed domain={[0, "auto"]} tick={AXIS_TICK} tickLine={AXIS_LINE} axisLine={AXIS_LINE} width={88} tickFormatter={(v) => `${v} m`} />
                <ChartTooltip content={<ChartTooltipContent />} />
                {holeSections.map((s, i) =>
                  s.hole ? (
                    <ReferenceArea
                      key={`dhole-${s.size}@${s.to}`}
                      y1={s.from}
                      y2={s.to}
                      fill="var(--muted-foreground)"
                      fillOpacity={i % 2 ? 0.1 : 0.05}
                      label={{ value: `${s.hole} hole`, position: "insideTop", fontSize: 10, fill: "var(--muted-foreground)" }}
                    />
                  ) : null
                )}
                {casings.map((c, i) => (
                  <ReferenceLine
                    key={`d-${c.size}@${c.depth}`}
                    y={c.depth}
                    stroke="var(--muted-foreground)"
                    strokeWidth={1.5}
                    strokeDasharray={c.planned ? "3 3" : undefined}
                    label={<LineLabel text={casingText(c)} tip={casingTip(c)} row={i % 3} end={i % 2 === 1} />}
                  />
                ))}
                <Line type="monotone" dataKey="depth" name="Measured depth" stroke="var(--color-actual)" strokeWidth={2} dot={{ r: 3 }} connectNulls={false} />
              </LineChart>
            </ChartContainer>
          </ChartPanel>
        </div>
      ) : null}

      {wbsCurves.length ? (
        <div className="mt-4 overflow-x-auto">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">Budget against actual by WBS code (codes with actual spend)</div>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 font-medium">WBS code</th>
                <th className="py-1 text-right font-medium">Budget (AFE)</th>
                <th className="py-1 text-right font-medium">Actual</th>
                <th className="py-1 text-right font-medium">Used</th>
              </tr>
            </thead>
            <tbody>
              {wbsCurves.map((c, i) => {
                const budgetFor = wbsBudgets[c.code] ?? 0
                const used = budgetFor > 0 ? (c.total / budgetFor) * 100 : null
                return (
                  <tr key={c.code} className="border-t">
                    <td className="py-1">
                      <span className="mr-1.5 inline-block size-2 rounded-full align-middle" style={{ backgroundColor: curveColour(i) }} />
                      {c.code}
                    </td>
                    <td className="py-1 text-right tabular-nums">{budgetFor > 0 ? money(budgetFor) : "No budget"}</td>
                    <td className="py-1 text-right tabular-nums">{money(c.total)}</td>
                    <td className={cn("py-1 text-right tabular-nums", used !== null && used > 100 && "text-destructive")}>
                      {used === null ? "—" : `${used.toFixed(0)}%`}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {cells.length ? (
        <div className="mt-4">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">Last 90 days</div>
          <div className="flex flex-wrap gap-[3px]" role="img" aria-label="Daily spend, last 90 days">
            {cells.map((c) => {
              const hasSpend = c.amount > 0
              const colour = hasSpend ? (c.imported ? "var(--dataviz-3)" : "var(--dataviz-5)") : undefined
              return (
                <div
                  key={c.date}
                  title={`${c.date}: ${hasSpend ? money(c.amount) : "no spend logged"}${hasSpend ? (c.imported ? " (imported)" : " (typed in)") : ""}`}
                  className={cn("size-3 rounded-[2px]", !hasSpend && "bg-muted")}
                  style={hasSpend ? { backgroundColor: colour, opacity: 0.25 + 0.75 * (c.amount / maxCell) } : undefined}
                />
              )
            })}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
            <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px]" style={{ backgroundColor: "var(--dataviz-3)" }} /> Imported from a report</span>
            <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px]" style={{ backgroundColor: "var(--dataviz-5)" }} /> Typed in</span>
            <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] bg-muted" /> No spend logged (zero days aren't imported, so this can also mean a missing report)</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

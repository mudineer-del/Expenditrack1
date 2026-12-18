import test from 'node:test'
import assert from 'node:assert/strict'
import * as XLSX from 'xlsx'
import { budgetStatus, buildCostCentreTotals, rollup, buildMonthlySpendSeries, buildWellPhaseCosts } from '../src/lib/wellCost.ts'
import { parseDmrFiles, buildDmrImportPlan, extractHoleSize, extractCasingSchedule, extractDepth, extractMorningCasing } from '../src/lib/dmrImport.ts'
import { normalizeWellName } from '../src/lib/wellNames.ts'
import { holeSizeOnDate, holeInForce, depthOnDate, sectionAtDepth, parseCasingSchedule, deepestCasing } from '../src/types/wellDailyDepth.ts'
import { casingCurveDate } from '../src/lib/projection.ts'

test('a casing is drawn on the first chart date on or after the day it was run', () => {
  const dates = ['2026-06-01', '2026-06-05', '2026-06-06', '2026-06-30']
  // Exact match on a chart date.
  assert.equal(casingCurveDate(dates, '2026-06-05'), '2026-06-05')
  // A day with no spend snaps forward to the next chart date.
  assert.equal(casingCurveDate(dates, '2026-06-02'), '2026-06-05')
  // Before the first chart date, the first date is used.
  assert.equal(casingCurveDate(dates, '2026-05-01'), '2026-06-01')
  // After the last chart date, the casing is left off the chart.
  assert.equal(casingCurveDate(dates, '2026-07-01'), null)
  // No chart dates at all.
  assert.equal(casingCurveDate([], '2026-06-05'), null)
})

function report(date, { name = 'report.xlsx', daily = 10, cumulative = 100, ogdcl = 20, well = 'Test Well' } = {}) {
  const rows = [
    ['Well Name', well], ['Date :', date],
    ['Engineer', 'Daily cost', 'Cumulative Cost'], ['SLB', daily, cumulative],
    ['', 'Daily cost OGDCL', 'Cumulative Cost OGDCL'], ['', ogdcl, 200],
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'WBM')
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], name)
}

test('DMR reads the report date from the filename and retains OGDCL sub-header cost', async () => {
  const result = await parseDmrFiles([report('20-Aug-26', { name: '2026-08-21-report.xlsx' })])
  assert.deepEqual(result.errors, [])
  assert.equal(result.rows.length, 2)
  // The first report is the baseline, so OGDCL posts its own daily figure, not its cumulative.
  assert.equal(result.rows.find(r => r.contractor === 'OGDCL').amount, 20)
  assert.ok(result.rows.every(r => r.entryDate === '2026-08-21'))
})

test('DMR supports dates without filename prefixes and reports unreadable workbooks', async () => {
  const result = await parseDmrFiles([report('1-Sep-26'), new File(['invalid'], 'bad.xlsx')])
  assert.equal(result.rows[0].entryDate, '2026-09-01')
  assert.equal(result.errors.length, 1)
})

test('DMR day to day: each SLB amount is the change in cumulative, and a conflicting duplicate date is reported', async () => {
  const result = await parseDmrFiles([
    report('1-Sep-26', { cumulative: 100 }),
    report('1-Sep-26', { cumulative: 110, name: 'duplicate.xlsx' }),
    report('4-Sep-26', { cumulative: 140 }),
  ])
  const slb = result.rows.filter(r => r.contractor === 'MUD_CONTRACTOR').sort((a, b) => a.entryDate.localeCompare(b.entryDate))
  assert.deepEqual(slb.map(r => [r.entryDate, r.amount]), [['2026-09-01', 10], ['2026-09-04', 40]])
  assert.deepEqual(result.errors.map(e => e.fileName), ['duplicate.xlsx'])
  // Day to day replaces the lump-sum reconciliation suggestion.
  assert.deepEqual(result.reconciliations, [])
})

test('DMR does not reconcile between different wells or a decreasing cumulative reading', async () => {
  const mixed = await parseDmrFiles([report('1-Sep-26'), report('4-Sep-26', { cumulative: 140, well: 'Other Well' })])
  assert.deepEqual(mixed.reconciliations, [])
  const declining = await parseDmrFiles([report('1-Sep-26', { cumulative: 500 }), report('4-Sep-26', { cumulative: 140 })])
  assert.deepEqual(declining.reconciliations, [])
})

test('re-import skips duplicate costs while allowing missing remarks to be filled', () => {
  const row = { entryDate: '2026-09-01', contractor: 'OGDCL', amount: 20, remarks: 'Drilling' }
  const mapping = { OGDCL: 'c1', MUD_CONTRACTOR: '', SECOND_CONTRACTOR: '' }
  const existing = new Map([['c1|2026-09-01', { amount: 99, remarks: '' }]])
  assert.deepEqual(buildDmrImportPlan([row, row], mapping, existing).map(r => r.status), ['remarks-update', 'duplicate-in-batch'])
  existing.get('c1|2026-09-01').remarks = 'Existing narrative'
  assert.equal(buildDmrImportPlan([row], mapping, existing)[0].status, 'already-logged')
  assert.equal(existing.get('c1|2026-09-01').amount, 99)
})

test('DMR re-import does not repost a day already logged under another cost centre', () => {
  const row = { fileName: 'DMR#459.xlsx', entryDate: '2026-09-30', contractor: 'OGDCL', sourceLabel: 'OGDCL', amount: 1015, wellName: 'Gurgalot X-1', remarks: '', cumulative: null }
  const mapping = { OGDCL: 'c2', MUD_CONTRACTOR: '', SECOND_CONTRACTOR: '' }
  const loggedAmounts = new Set([`2026-09-30|${(1015).toFixed(2)}`])
  assert.equal(buildDmrImportPlan([row], mapping, new Map(), loggedAmounts)[0].status, 'already-logged')
  assert.equal(buildDmrImportPlan([row], mapping, new Map())[0].status, 'new')
})

test('budget states distinguish exact use, overrun, and missing budget at cent precision', () => {
  assert.equal(budgetStatus(100, 100), 'At budget')
  assert.equal(budgetStatus(100, 100.01), 'Over budget')
  assert.equal(budgetStatus(0, 10), 'Spend without budget')
  assert.equal(budgetStatus(0, 0), 'No budget')
  assert.equal(budgetStatus(0.3, 0.1 + 0.2), 'At budget')
})

test('rollups and monthly charts retain actuals, commitments, and credits', () => {
  const entries = [{ costCentreId: 'c1', amount: 80, kind: 'actual', entryDate: '2026-09-01' },
    { costCentreId: 'c1', amount: -10, kind: 'actual', entryDate: '2026-09-02' },
    { costCentreId: 'c1', amount: 20, kind: 'commitment', entryDate: '2026-09-03' }]
  const summary = rollup([{ id: 'c1', plannedBudget: 100 }], buildCostCentreTotals(entries))
  assert.equal(summary.available, 30)
  assert.equal(summary.commitments, 20)
  assert.equal(buildMonthlySpendSeries(entries)[0].actual, 70)
})

test('phase boundaries assign each transaction once and flag planned dates on both adjoining phases', () => {
  const phases = buildWellPhaseCosts('w1', [
    { wellId: 'w1', label: 'Spud', actualDate: '2026-09-01', plannedDate: '', sortOrder: 0, actualDepth: 0 },
    { wellId: 'w1', label: 'Casing', actualDate: '', plannedDate: '2026-09-03', sortOrder: 1, actualDepth: '' },
  ], [{ id: 'c1', wellId: 'w1' }], [1, 2, 3, 4].map(day => ({ costCentreId: 'c1', entryDate: `2026-09-0${day}`, amount: 10, kind: 'actual' })))
  assert.deepEqual(phases.map(p => p.actual), [10, 20, 10])
  assert.deepEqual(phases.map(p => p.usesPlannedDate), [false, true, true])
})

test('mud engineering accrues USD 550 per day from spud (both ends counted) unless overridden', async () => {
  const { buildMudEngineeringEntries, mudEngineeringDays } = await import('../src/lib/wellCost.ts')
  assert.equal(mudEngineeringDays('2026-10-01', '2026-10-03'), 3)
  assert.equal(mudEngineeringDays('2026-10-05', '2026-10-03'), 0)
  const milestones = [
    { wellId: 'w1', label: 'Spud', actualDate: '2026-10-01', plannedDate: '' },
    { wellId: 'w1', label: 'End of drilling', actualDate: '2026-10-02', plannedDate: '' },
    { wellId: 'w1', label: 'Well on testing', actualDate: '2026-10-02', plannedDate: '' },
  ]
  const centres = [
    { id: 'c1', wellId: 'w1', costCentre: 'DRFD02', overrideAmount: '' },
    { id: 'c2', wellId: 'w1', costCentre: 'drfc02', overrideAmount: '' },
    { id: 'c3', wellId: 'w1', costCentre: 'DRFD01', overrideAmount: '' },
    { id: 'c4', wellId: 'w1', costCentre: 'DRFD02', overrideAmount: 2000 },
  ]
  const entries = buildMudEngineeringEntries(centres, milestones, '2026-10-03')
  const byCentre = (id) => entries.filter((e) => e.costCentreId === id)
  assert.equal(byCentre('c1').length, 2)
  assert.equal(byCentre('c1').reduce((s, e) => s + e.amount, 0), 1100)
  assert.equal(byCentre('c2').length, 2)
  assert.equal(byCentre('c3').length, 0)
  assert.deepEqual(byCentre('c4').map((e) => e.amount), [2000])
  assert.deepEqual(buildMudEngineeringEntries([centres[0]], [], '2026-10-03'), [])
})

test('spud date is found under any spud-like milestone label, using actual before planned', async () => {
  const { spudDateForWell } = await import('../src/lib/wellCost.ts')
  const milestones = [
    { wellId: 'w1', label: '20" Casing', actualDate: '2026-09-20', plannedDate: '' },
    { wellId: 'w1', label: 'Spud Date', actualDate: '', plannedDate: '2026-09-15' },
    { wellId: 'w2', label: 'Spud', actualDate: '2026-01-01', plannedDate: '' },
  ]
  assert.equal(spudDateForWell('w1', milestones), '2026-09-15')
  assert.equal(spudDateForWell('w3', milestones), null)
})

test('projection: burn rate, forecast and status use calendar days with no entry counted as zero', async () => {
  const { dailyActualSpend, burnRate, forecastAtCompletion, projectionStatus, cumulativeWithForecast, activityCells } = await import('../src/lib/projection.ts')
  const tx = [
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-01', amount: 100 },
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-03', amount: 70 },
    { costCentreId: 'c1', kind: 'commitment', entryDate: '2026-09-03', amount: 999 },
    { costCentreId: 'other', kind: 'actual', entryDate: '2026-09-03', amount: 5 },
  ]
  const daily = dailyActualSpend(tx, new Set(['c1']))
  assert.deepEqual(daily, [{ date: '2026-09-01', amount: 100 }, { date: '2026-09-03', amount: 70 }])
  // 7-day window ending 3-Sep covers 28-Aug..3-Sep: 170 over 7 calendar days.
  assert.equal(burnRate(daily, 7), 24.29)
  assert.equal(forecastAtCompletion(170, 24.29, 10), 412.9)
  assert.equal(projectionStatus(412.9, 500), 'At risk')
  assert.equal(projectionStatus(600, 500), 'Over budget')
  assert.equal(projectionStatus(100, 500), 'On track')
  assert.equal(projectionStatus(100, 0), 'No budget')
  const points = cumulativeWithForecast(daily, 10, 2)
  assert.deepEqual(points.at(-1), { date: '2026-09-05', forecast: 190 })
  assert.equal(points.find(p => p.date === '2026-09-03').forecast, 170)
  assert.equal(activityCells(daily, 4).length, 4)
})

test('DMR flags a report whose cumulative movement disagrees with its daily figure', async () => {
  const day1 = report('1-Sep-26', { name: 'a.xlsx', daily: 10, cumulative: 100 })
  const day2ok = report('2-Sep-26', { name: 'b.xlsx', daily: 10, cumulative: 110 })
  const day2bad = report('2-Sep-26', { name: 'c.xlsx', daily: 10, cumulative: 130 })
  const ok = await parseDmrFiles([day1, day2ok])
  assert.equal(ok.cumulativeChecks.filter(c => c.contractor === 'MUD_CONTRACTOR').length, 0)
  // Day to day posts the change in cumulative (here 130 - 100 = 30 on 2 Sep), not the daily cell,
  // so the mismatch check has nothing left to flag.
  const bad = await parseDmrFiles([day1, day2bad])
  assert.equal(bad.rows.find(r => r.contractor === 'MUD_CONTRACTOR' && r.entryDate === '2026-09-02').amount, 30)
  assert.deepEqual(bad.cumulativeChecks, [])
})

test('projection: cost at milestones uses cumulative actual spend up to each milestone date', async () => {
  const { costAtMilestones, dailyActualSpend, importedDates, activityCells } = await import('../src/lib/projection.ts')
  const tx = [
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-01', amount: 100, notes: 'Imported from DMR#1.xlsx' },
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-03', amount: 50, notes: 'Typed in' },
  ]
  const daily = dailyActualSpend(tx, new Set(['c1']))
  const pts = costAtMilestones([
    { label: 'TD', actualDate: '2026-09-03', actualDepth: 2000 },
    { label: 'Surface', actualDate: '2026-09-01', actualDepth: 500 },
    { label: 'No depth', actualDate: '2026-09-02', actualDepth: '' },
  ], daily)
  assert.deepEqual(pts.map(p => [p.label, p.cumulativeCost]), [['Surface', 100], ['TD', 150]])
  const imported = importedDates(tx, new Set(['c1']))
  assert.deepEqual([...imported], ['2026-09-01'])
  const cells = activityCells(daily, 3, imported)
  assert.deepEqual(cells.map(c => c.date), ['2026-09-01', '2026-09-02', '2026-09-03'])
  assert.deepEqual(cells.map(c => c.imported), [true, false, false])
})

test('projection: cost against depth uses each day with a measured depth', async () => {
  const { costAtDepthDays, dailyActualSpend } = await import('../src/lib/projection.ts')
  const daily = dailyActualSpend([
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-01', amount: 100 },
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-09-02', amount: 40 },
  ], new Set(['c1']))
  const pts = costAtDepthDays([
    { entryDate: '2026-09-02', depthMd: 800 },
    { entryDate: '2026-09-01', depthMd: 500 },
    { entryDate: '2026-09-03', depthMd: '' },
  ], daily)
  assert.deepEqual(pts.map(p => [p.date, p.depth, p.cumulativeCost]), [['2026-09-01', 500, 100], ['2026-09-02', 800, 140]])
})

test('field queue treats connectivity failures as retryable and rejections as final', async () => {
  const { isNetworkError } = await import('../src/lib/fieldQueue.ts')
  assert.equal(isNetworkError(new TypeError('Failed to fetch')), true)
  assert.equal(isNetworkError({ message: 'TypeError: Failed to fetch' }), true)
  assert.equal(isNetworkError({ message: 'new row violates row-level security policy' }), false)
})

test('well names match across spelling, punctuation and leading zeros', async () => {
  const { normalizeWellName } = await import('../src/lib/wellNames.ts')
  assert.equal(normalizeWellName('Uch WDW-01'), normalizeWellName('UCH WDW-1'))
  assert.equal(normalizeWellName('Gurgalot X-1'), normalizeWellName('gurgalot x 1'))
  assert.notEqual(normalizeWellName('Kal-04'), normalizeWellName('Kal-14'))
})

test('AFE WBS code and budget are imported for drilling and completion centres unless overridden', async () => {
  const { afeCodeFor, applyAfeBudgets } = await import('../src/lib/wellCostBudgets.ts')
  const afes = [{
    id: 'a1', wellId: 'w1', afeType: 'Original', currency: 'USD', preferredCurrency: 'USD', conversionRate: '', converted: false,
    lines: [
      { id: 'l1', code: '21014AW004D2601-DRFD01', description: 'Drilling fluid', estimate: 1000, contingency: 0 },
      { id: 'l2', code: '21014AW004D2601-DRFC01', description: 'Completion fluid', estimate: 500, contingency: 100 },
    ],
  }]
  const centre = (over) => ({
    id: 'c', wellId: 'w1', departmentId: 'd', serviceCategoryId: 's', costCentre: 'DRFC01', fundCentre: '',
    description: '', plannedBudget: 0, budgetOverride: '', descriptionOverride: '', currency: 'USD', ...over,
  })

  // Blank fund centre picks up the completion code from the AFE.
  assert.equal(afeCodeFor(afes, 'w1', 'DRFC01', ''), '21014AW004D2601-DRFC01')
  // A fund centre with a different well prefix still follows the AFE line for its cost code.
  assert.equal(afeCodeFor(afes, 'w1', 'DRFC01', '22040AW001E2603-DRFC01'), '21014AW004D2601-DRFC01')
  assert.equal(afeCodeFor(afes, 'w1', 'DRFC09', ''), '')

  const [applied] = applyAfeBudgets([centre({})], afes)
  assert.equal(applied.fundCentre, '21014AW004D2601-DRFC01')
  assert.equal(applied.plannedBudget, 600)

  // A budget typed on the centre still wins over the AFE.
  const [overridden] = applyAfeBudgets([centre({ budgetOverride: 250 })], afes)
  assert.equal(overridden.plannedBudget, 250)

  // Drilling works the same way.
  const [drilling] = applyAfeBudgets([centre({ costCentre: 'DRFD01' })], afes)
  assert.equal(drilling.fundCentre, '21014AW004D2601-DRFD01')
  assert.equal(drilling.plannedBudget, 1000)
})

test('DRFD02 waste centres default to fixed and percentage shares of the DRFD02 AFE', async () => {
  const { applyAfeBudgets } = await import('../src/lib/wellCostBudgets.ts')
  const afes = [{
    id: 'a1', wellId: 'w1', afeType: 'Original', currency: 'USD', preferredCurrency: 'USD', conversionRate: '', converted: false,
    lines: [{ id: 'l1', code: '22040AW001E2603-DRFD02', description: 'Waste management', estimate: 182574, contingency: 0 }],
  }]
  const centre = (costCentre, over = {}) => ({
    id: costCentre, wellId: 'w1', departmentId: 'd', serviceCategoryId: 's', costCentre, fundCentre: '',
    description: '', plannedBudget: 0, budgetOverride: '', descriptionOverride: '', currency: 'USD', ...over,
  })
  const budgets = applyAfeBudgets(
    [centre('DRFD02/01'), centre('DRFD02/02'), centre('DRFD02/03')],
    afes
  ).map((c) => c.plannedBudget)
  assert.deepEqual(budgets, [36000, 9128.7, 9128.7])

  // A budget typed on the centre still wins over the default.
  const [typed] = applyAfeBudgets([centre('DRFD02/02', { budgetOverride: 5000 })], afes)
  assert.equal(typed.plannedBudget, 5000)

  // DRFC02 follows the same pattern, with Pit Restoration at zero.
  const completionAfes = [{
    id: 'a2', wellId: 'w1', afeType: 'Original', currency: 'USD', preferredCurrency: 'USD', conversionRate: '', converted: false,
    lines: [{ id: 'l2', code: '22040AW001E2603-DRFC02', description: 'Waste management', estimate: 19103, contingency: 0 }],
  }]
  const completion = applyAfeBudgets(
    [centre('DRFC02/01'), centre('DRFC02/02'), centre('DRFC02/03')],
    completionAfes
  ).map((c) => c.plannedBudget)
  assert.deepEqual(completion, [0, 955.15, 955.15])
})

// Builds a DMR-sheet-only report (no WBM/OBM sheet) with the Eng / Prod cost block.
function dmrSheetReport({ fileName, date, well = 'TEST WELL-1', slbDaily = 0, slbCum = '', ogdclDaily = '', ogdclCum = '', midgardCum = '' }) {
  const rows = [
    ['Well Name :', well],
    [],
    ['', '', '', '', '', '', '', 'Date :', date],
    [],
    ['M-I Engineer', 'Phone', 'email', '', 'Whse Phone', 'Rig Phone', 'Eng / Prod cost', '', 'Daily/Cum  Cost'],
    ['Majid Hussain', '', '', '', '', '', '', '', ''],
    ['Muhammad Haroon Khan', '', '', '', '', '', slbDaily, '', slbCum],
    ['', '', '', '', '', 'Ogdcl Cost', ogdclDaily, '', ogdclCum],
    ['', '', '', '', '', 'Midgard Cost', '', '', midgardCum],
    ['', '', '', '', '', 'Total Cost', '', '', ''],
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'DMR')
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], fileName)
}

test('DMR: OGDCL is read from the DMR sheet when the OBM sheet has no OGDCL line, and the first report starts the OGDCL series', async () => {
  const { parseDmrFiles } = await import('../src/lib/dmrImport.ts')
  const obm = [
    ['Well Name :', 'CHAKAR DEEP-01', '', '', '', '', '', 'Date :', '10-Oct-26'],
    ['', '', '', '', '', 'Daily cost', '', 'Cumulative Cost'],
    ['Majid Hussain', '', '', '', '', '$2,437.10', '', '$133,243.15'],
  ]
  const dmr = [
    ['Well Name :', 'CHAKAR DEEP-01'],
    [],
    ['', '', '', '', '', 'Ogdcl Cost', '3016.93', '', '63953.25'],
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(obm), 'OBM')
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(dmr), 'DMR')
  const file = new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'DMR#14_Well CHAKAR DEEP-1 2026-10-10.xlsx')

  const result = await parseDmrFiles([file])
  assert.deepEqual(result.errors, [])
  const ogdcl = result.rows.find((r) => r.contractor === 'OGDCL' && r.entryDate === '2026-10-10')
  // A single report is the baseline: it posts its own daily figure, not its running total.
  assert.equal(ogdcl.amount, 3016.93)
  assert.equal(ogdcl.cumulative, 63953.25)
  assert.equal(result.rows.find((r) => r.contractor === 'MUD_CONTRACTOR').amount, 2437.10)
  assert.equal(result.rows.find((r) => r.sourceLabel === 'OGDCL catch-up'), undefined)
  const midgard = result.rows.find((r) => r.sourceLabel === 'Midgard catch-up')
  assert.equal(midgard.contractor, 'SECOND_CONTRACTOR')
  assert.equal(midgard.entryDate, '2026-10-08')
  assert.equal(midgard.amount, 11315.37)
  assert.equal(midgard.cumulative, null)
})

test('DMR: a report with only the DMR sheet imports SLB from the engineer rows, OGDCL and a Midgard gap', async () => {
  const { parseDmrFiles } = await import('../src/lib/dmrImport.ts')
  const file = dmrSheetReport({ fileName: 'DMR#1_Well TEST WELL-1 2026-09-27.xlsx', date: '9/30/26', slbDaily: 31995.4, slbCum: '67507.95', ogdclDaily: '24723.39', ogdclCum: '24723.39', midgardCum: '11315.37' })
  const result = await parseDmrFiles([file])
  assert.deepEqual(result.errors, [])
  assert.equal(result.rows.find((r) => r.contractor === 'MUD_CONTRACTOR').entryDate, '2026-09-27')
  // First report in the batch is the baseline: its own daily figure is posted, not the running total.
  assert.equal(result.rows.find((r) => r.contractor === 'MUD_CONTRACTOR').amount, 31995.4)
  assert.equal(result.rows.find((r) => r.contractor === 'MUD_CONTRACTOR').cumulative, 67507.95)
  assert.equal(result.rows.find((r) => r.contractor === 'OGDCL').amount, 24723.39)
  assert.ok(result.gaps.some((g) => g.contractor === 'SECOND_CONTRACTOR' && g.cumulativeOnFile === '11315.37'))
})

test('DMR: OGDCL day to day is the change in cumulative; a report that goes back is left out and reported', async () => {
  const { parseDmrFiles } = await import('../src/lib/dmrImport.ts')
  const files = [
    dmrSheetReport({ fileName: 'a.xlsx', date: '10/1/26', ogdclDaily: '100', ogdclCum: '100' }),
    dmrSheetReport({ fileName: 'b.xlsx', date: '10/2/26', ogdclDaily: '', ogdclCum: '150' }),
    dmrSheetReport({ fileName: 'c.xlsx', date: '10/3/26', ogdclDaily: '5', ogdclCum: '120' }),
    dmrSheetReport({ fileName: 'd.xlsx', date: '10/4/26', ogdclDaily: '', ogdclCum: '175' }),
  ]
  const result = await parseDmrFiles(files)
  const ogdcl = result.rows.filter((r) => r.contractor === 'OGDCL').sort((a, b) => a.entryDate.localeCompare(b.entryDate))
  assert.deepEqual(ogdcl.map((r) => [r.entryDate, r.amount]), [['2026-10-01', 100], ['2026-10-02', 50], ['2026-10-04', 25]])
  // The chain adds up to the latest cumulative.
  assert.equal(ogdcl.reduce((s, r) => s + r.amount, 0), 175)
  assert.deepEqual(result.errors.map((e) => e.fileName), ['c.xlsx'])
})

test('DMR: WBM cost block with SLB and OGDCL chemical lines and a combined "Slb + Ogdcl Chem" roll-up reads each contractor separately', async () => {
  const { parseDmrFiles } = await import('../src/lib/dmrImport.ts')
  const rows = [
    ['Well Name :', 'KUNNAR DEEP-12'],
    [],
    ['', '', '', '', '', '', ''],
    ['M-I Engineer', 'Phone', 'email', 'Whse Phone', 'Rig Phone', 'Daily cost', 'Cumulative Cost'],
    ['Zahid Hayat', '', '', '', '', '', ''],
    ['', '', '', '', 'Slb Chemical', 73691.77, 76469.6],
    ['', '', '', '', 'OGDCL Chemical', 12174.6, 20235.4],
    ['', '', '', '', 'Slb + Ogdcl Chem', 85866.37, 96705],
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'WBM')
  const file = new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'DMR#6_Well KUNNAR DEEP-12 2026-12-17.xlsx')
  const result = await parseDmrFiles([file])
  assert.deepEqual(result.errors, [])
  const slb = result.rows.find((r) => r.contractor === 'MUD_CONTRACTOR')
  const ogdcl = result.rows.find((r) => r.contractor === 'OGDCL')
  assert.equal(slb.amount, 73691.77)
  assert.equal(slb.cumulative, 76469.6)
  assert.equal(ogdcl.amount, 12174.6)
  assert.equal(ogdcl.cumulative, 20235.4)
})

test('S-curve by WBS: running actual per code, only codes with actual, line stops at last actual', async () => {
  const { actualCurvesByWbs, wbsCurveValueAt } = await import('../src/lib/projection.ts')
  const tx = [
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-10-01', amount: 100 },
    { costCentreId: 'c2', kind: 'actual', entryDate: '2026-10-01', amount: 50 },
    { costCentreId: 'c1', kind: 'actual', entryDate: '2026-10-03', amount: 25 },
    { costCentreId: 'c1', kind: 'commitment', entryDate: '2026-10-04', amount: 999 },
    { costCentreId: 'c3', kind: 'actual', entryDate: '2026-10-02', amount: 10 },
  ]
  const curves = actualCurvesByWbs(tx, new Map([['c1', 'WBS-A'], ['c2', 'WBS-A'], ['c3', '']]))
  assert.equal(curves.length, 1)
  assert.equal(curves[0].code, 'WBS-A')
  assert.equal(curves[0].total, 175)
  assert.equal(wbsCurveValueAt(curves[0], '2026-10-01'), 150)
  assert.equal(wbsCurveValueAt(curves[0], '2026-10-02'), 150)
  assert.equal(wbsCurveValueAt(curves[0], '2026-10-03'), 175)
  assert.equal(wbsCurveValueAt(curves[0], '2026-10-04'), undefined)
  assert.equal(wbsCurveValueAt(curves[0], '2026-09-30'), undefined)
})

test('cost centre export: entries oldest first, quoted notes, totals per type', async () => {
  const { buildCostCentreCsv } = await import('../src/lib/costCentreExport.ts')
  const centre = { costCentre: 'DRFD01', fundCentre: '21014AW004D2601-DRFD01', currency: 'USD' }
  const entries = [
    { entryDate: '2026-10-02', kind: 'actual', amount: 200, notes: 'Mud, "barite"', remarks: 'line one\nline two', createdByName: 'Fazal' },
    { entryDate: '2026-10-01', kind: 'actual', amount: 100.5, notes: '', remarks: '', createdByName: '' },
    { entryDate: '2026-10-03', kind: 'commitment', amount: 50, notes: 'PO', remarks: '', createdByName: '' },
  ]
  const lines = buildCostCentreCsv(centre, entries).replace(/^\uFEFF/, '').split('\n')
  assert.equal(lines[0], 'Cost Centre,Fund Centre,Date,Type,Amount,Currency,Notes,Remarks,Logged By')
  assert.equal(lines[1], 'DRFD01,21014AW004D2601-DRFD01,2026-10-01,Actual,100.5,USD,,,')
  assert.equal(lines[2], 'DRFD01,21014AW004D2601-DRFD01,2026-10-02,Actual,200,USD,"Mud, ""barite""",line one line two,Fazal')
  assert.equal(lines[3], 'DRFD01,21014AW004D2601-DRFD01,2026-10-03,Commitment,50,USD,PO,,')
  assert.ok(lines.includes('DRFD01,21014AW004D2601-DRFD01,,Total actual,300.5,USD,,,'))
  assert.ok(lines.includes('DRFD01,21014AW004D2601-DRFD01,,Total commitment,50,USD,,,'))
})

test('DMR hole size is the bit in the drilling assembly, not a bit named in remarks', () => {
  assert.equal(extractHoleSize([['26 in Bit', ''], ['Bit:    26in', '']]), '26 in')
  assert.equal(extractHoleSize([['Bit: 17.5in', '']]), '17.5 in')
  assert.equal(extractHoleSize([['12-1/4 in Bit', '']]), '12-1/4 in')
  assert.equal(extractHoleSize([['', 'P/UP 26” BIT and drilling ahead through a long remarks cell that is well over sixty characters']]), '')
  assert.equal(extractHoleSize([['no bit here', '']]), '')
})

test('DMR hole size comes from the Activity line before the bit line', () => {
  assert.equal(extractHoleSize([['Activity :', 'Drilling 12-1/4" in Progress']]), '12-1/4 in')
  assert.equal(extractHoleSize([['Activity :', 'Drilling 17 1/2" Hole'], ['26 in Bit', '']]), '17-1/2 in')
  assert.equal(extractHoleSize([['Activity :', 'RIH on elevator'], ['26 in Bit', '']]), '26 in')
})

test('DMR hole size falls back to the bottom of the drilling assembly on the morning report', () => {
  // Layout of the OGDCL morning report: the Activity says only "DRILLING", no bit line exists,
  // and the bit ("17.5in") is the last line under DRILLING ASSEMBLY.
  const rows = [
    ['Activity :', 'DRILLING', '', 'DRILLING ASSEMBLY', 'CASING', 'MUD VOLUME (m³)'],
    ['', '', '', '111.6 m, 5 in HWDP', '', 'Hole'],
    ['', '', '', '26.7 m, 8 in Drill Collar', '20 in @594 m', '26.75'],
    ['', '', '', 'Nozzles x / x 1/32"', '', ''],
    ['', '', '', '17.5in', '', ''],
  ]
  assert.equal(extractHoleSize(rows), '17.5 in')
  // Mixed-fraction size, and a multi-line cell whose last line is the bit.
  assert.equal(extractHoleSize([['', '', 'DRILLING ASSEMBLY'], ['', '', '5 in HWDP\n12 1/4in']]), '12-1/4 in')
  // A casing size under the CASING column is not taken as the bit.
  assert.equal(extractHoleSize([['', 'DRILLING ASSEMBLY', 'CASING'], ['', '9.5 in Drill Collar', '13 3/8 in CSG @1458 m'], ['', '', '']]), '')
  // A bit named in the bit line still wins over the assembly block.
  assert.equal(extractHoleSize([['', 'DRILLING ASSEMBLY'], ['', '17.5in'], ['Bit: 26in', '']]), '26 in')
})

test('DMR well names match the registry with the operator and "Well" words dropped', () => {
  assert.equal(normalizeWellName('NAHIYOON-1 OGDCL'), normalizeWellName('Nahiyoon-1'))
  assert.equal(normalizeWellName('Well OGDCL NAHIYOON-1'), normalizeWellName('Nahiyoon-1'))
  assert.equal(normalizeWellName('UCH WDW-01'), normalizeWellName('Uch WDW-1'))
})

test('hole size stays in force until a later report changes it', () => {
  const d = (entryDate, holeCasingSize, wellId = 'w1') => ({ wellId, entryDate, depthMd: 1, depthTvd: 1, holeCasingSize, source: 'import' })
  const depths = [d('2026-10-01', '26 in'), d('2026-10-03', ''), d('2026-10-06', '17-1/2 in'), d('2026-10-07', '', 'w2')]
  assert.equal(holeSizeOnDate(depths, 'w1', '2026-09-30'), '')
  assert.equal(holeSizeOnDate(depths, 'w1', '2026-10-02'), '26 in')
  assert.equal(holeSizeOnDate(depths, 'w1', '2026-10-04'), '26 in')
  assert.equal(holeSizeOnDate(depths, 'w1', '2026-10-06'), '17-1/2 in')
  assert.equal(holeSizeOnDate(depths, 'w1', '2026-10-30'), '17-1/2 in')
  assert.equal(holeSizeOnDate(depths, 'w2', '2026-10-30'), '')
})

test('after a casing is registered the hole follows it unless the report gives a hole size', () => {
  const day = (entryDate, extra = {}) => ({ wellId: 'w1', entryDate, depthMd: 1, depthTvd: 1, source: 'import', ...extra })
  // 9-5/8" casing registered on 10-05, no hole size given afterwards: 8-1/2" hole.
  const depths = [day('2026-10-01', { holeCasingSize: '12-1/4 in' }), day('2026-10-05', { casingSize: '13.375 in @1458 m; 9.625 in @2100 m' }), day('2026-10-06')]
  assert.equal(holeInForce(depths, 'w1', '2026-10-04'), '12-1/4 in')
  assert.equal(holeInForce(depths, 'w1', '2026-10-05'), '8-1/2 in')
  assert.equal(holeInForce(depths, 'w1', '2026-10-06'), '8-1/2 in')
  // A hole size given in a later report is used as written.
  const later = [...depths, day('2026-10-08', { holeCasingSize: '6-1/8 in' })]
  assert.equal(holeInForce(later, 'w1', '2026-10-08'), '6-1/8 in')
  assert.equal(holeInForce(later, 'w1', '2026-10-09'), '6-1/8 in')
  // A hole size on the same day as the casing is the report's own.
  const sameDay = [day('2026-10-05', { casingSize: '9.625 in @2100 m', holeCasingSize: '8-1/2 in' })]
  assert.equal(holeInForce(sameDay, 'w1', '2026-10-05'), '8-1/2 in')
  // A casing from Well Data milestones counts as registered on its actual date.
  const milestones = [{ size: '9.625', depth: 2100, date: '2026-10-03' }]
  assert.equal(holeInForce([day('2026-10-01', { holeCasingSize: '12-1/4 in' })], 'w1', '2026-10-03', milestones), '8-1/2 in')
  assert.equal(holeInForce([day('2026-10-01', { holeCasingSize: '12-1/4 in' })], 'w1', '2026-10-02', milestones), '12-1/4 in')
  // A casing with no known hole below it gives nothing rather than a stale hole.
  assert.equal(holeInForce([day('2026-10-01', { holeCasingSize: '12-1/4 in' })], 'w1', '2026-10-03', [{ size: '16', depth: 900, date: '2026-10-02' }]), '')
})

test('well data rows keep mud system and mud SG through save and load', async () => {
  const { toWellMilestoneRow, fromWellMilestoneRow, blankWellMilestone } = await import('../src/types/wellMilestone.ts')
  const m = { ...blankWellMilestone('w1', 0), label: '9-5/8" Casing', mudSystem: 'Bentonite Spud', mudSg: 1.08 }
  const row = toWellMilestoneRow(m)
  assert.equal(row.mud_system, 'Bentonite Spud')
  assert.equal(row.mud_sg, 1.08)
  const back = fromWellMilestoneRow({ ...row, well_id: 'w1' })
  assert.equal(back.mudSystem, 'Bentonite Spud')
  assert.equal(back.mudSg, 1.08)
  // Blank mud fields are saved as null and read back as "".
  const blank = fromWellMilestoneRow(toWellMilestoneRow(blankWellMilestone('w1', 1)))
  assert.equal(blank.mudSystem, '')
  assert.equal(blank.mudSg, '')
})

test('depth stays in force until a later report changes it', () => {
  const r = (entryDate, depthMd, wellId = 'w1') => ({ wellId, entryDate, depthMd, depthTvd: depthMd, holeCasingSize: '', source: 'import' })
  const depths = [r('2026-10-01', 250), r('2026-10-03', ''), r('2026-10-06', 294), r('2026-10-07', 900, 'w2')]
  assert.equal(depthOnDate(depths, 'w1', '2026-09-30'), null)
  assert.equal(depthOnDate(depths, 'w1', '2026-10-02').depthMd, 250)
  assert.equal(depthOnDate(depths, 'w1', '2026-10-05').depthMd, 250)
  assert.equal(depthOnDate(depths, 'w1', '2026-10-06').depthMd, 294)
  assert.equal(depthOnDate(depths, 'w1', '2026-10-30').depthMd, 294)
})

test('DMR casing schedule keeps every casing run with its shoe depth', () => {
  const casing = [
    ['DRILLING ASSEMBLY', '', 'CASING', '', 'MUD VOLUME'],
    ['3318.8 m, 5 in Drill Pipe', '', '20 in csg @290.8 m (290.8 TVD)', '', 'Hole'],
    ['', '', '13.375 in csg @1096 m (1096 TVD)', '', ''],
    ['', '', '13.375 in csg @2008 m (2008 TVD)', '', ''],
    ['', '', '', '', 'Remarks: 9-5/8 in csg @50 m noted here'],
  ]
  assert.equal(extractCasingSchedule(casing), '20 in @290.8 m; 13.375 in @1096 m; 13.375 in @2008 m')
  assert.equal(extractCasingSchedule([['no casing yet', '']]), '')
  assert.equal(deepestCasing('20 in @594 m; 13.375 in @1458 m'), '13.375 in')
})

test('DMR depth is read from either label and skips unit cells', () => {
  assert.deepEqual(extractDepth([['', 'MD/TVD/BIT:', '250/250/250 m']]), { md: 250, tvd: 250 })
  assert.deepEqual(extractDepth([['Depth/TVD', 'm', '60 / 60'], ['Depth/TVD :', '126 m/126 m']]), { md: 126, tvd: 126 })
  assert.equal(extractDepth([['Depth/TVD', 'm', '60 / 60']]), null)
})

test('hole and casing at a depth follow the casing shoes (20 in at 594 m, 13-3/8 in at 1485 m)', () => {
  const runs = parseCasingSchedule('20 in @594 m; 13.375 in @1485 m; 9.625 in @2852 m')
  assert.deepEqual(sectionAtDepth(runs, 300), { hole: '26 in', casing: '' })
  assert.deepEqual(sectionAtDepth(runs, 1000), { hole: '17-1/2 in', casing: '20 in' })
  assert.deepEqual(sectionAtDepth(runs, 1485), { hole: '17-1/2 in', casing: '13.375 in' })
  assert.deepEqual(sectionAtDepth(runs, 2000), { hole: '12-1/4 in', casing: '13.375 in' })
  assert.deepEqual(sectionAtDepth(parseCasingSchedule('20 in @594 m; 13.375 in @1485 m'), 1600), { hole: '', casing: '13.375 in' })
})

test('DMR well names match the registry when the field letter is left out', () => {
  assert.equal(normalizeWellName('Sujawal South X-1'), normalizeWellName('Sujawal South-1'))
  assert.equal(normalizeWellName('Gurgalot X-1'), normalizeWellName('Gurgalot X-1'))
  assert.notEqual(normalizeWellName('Sujawal South X-1'), normalizeWellName('Sujawal South X-2'))
})

test('DMR well names match the registry across spacing, case, hole-type words and brackets', () => {
  const pasakhi15 = normalizeWellName('PASAKHI15')
  for (const variant of ['Pasakhi-15', 'PASAKHI-15', 'PASAKHI 15', 'pasakhi_15', 'Pasakhi -15 (Slant)', 'Pasakhi-15 Slant', 'PASAKHI-015', 'PASAKHI-15 OGDCL']) {
    assert.equal(normalizeWellName(variant), pasakhi15, variant)
  }
  assert.equal(normalizeWellName('Pasakhi-11 W/O'), normalizeWellName('PASAKHI-11 WO'))
  assert.equal(normalizeWellName('Pasakhi-11 (W/O)'), normalizeWellName('Pasakhi 11'))
  assert.notEqual(normalizeWellName('Pasakhi-15'), normalizeWellName('Pasakhi-16'))
  assert.notEqual(normalizeWellName('Pasakhi-1'), normalizeWellName('Pasakhi-11'))
  assert.notEqual(normalizeWellName('Pasakhi Deep-6'), normalizeWellName('Pasakhi-6'))
})

test('daily morning report: casing table, mixed sizes and TOTAL DEPTH', () => {
  const rows = [
    ['', '', '', '', 'SIZE (INCH)', '', 'SHOE AT (M)', '', 'PUMP # 1'],
    ['', '', '', '', '20', '', '300', '', ''],
    ['', '', '', '', '13 3/8', '', '1504', '', ''],
    ['', '', '', '', '9 5/8', '', '2413', '', ''],
    ['', '', '', '', '7" (SHOE / TOP)', '', '2350-2688', '', ''],
  ]
  assert.equal(extractMorningCasing(rows), '20 in @300 m; 13.375 in @1504 m; 9.625 in @2413 m; 7 in @2688 m')
  assert.deepEqual(extractDepth([['', 'TOTAL DEPTH', '', '', '', '2690']]), { md: 2690, tvd: 2690 })
})

// A daily morning report (OGDCL layout): each value sits in the cell to the right of its label.
function morningReport({ fileName, dateCell = '1/Jul/26', well = 'KAL-04', slbDaily = 0, slbCum = 0, ogdclDaily = 0, ogdclCum = 0, totalDepth = 18, bit = '' }) {
  const rows = Array.from({ length: 120 }, () => Array(20).fill(''))
  const put = (r, c, v) => { rows[r][c] = v }
  put(6, 2, 'DATE:'); put(6, 3, dateCell)
  put(8, 2, 'WELL NAME:'); put(8, 3, well)
  put(6, 11, 'TOTAL DEPTH'); put(6, 15, totalDepth)
  put(13, 0, 'BIT'); put(13, 2, bit)
  put(14, 0, 'DEPTH (M)'); put(14, 2, 54) // the drilling-data depth row, left stale on some reports
  put(106, 5, 'SLB. CHEM DAILY COST $'); put(106, 9, slbDaily)
  put(106, 10, 'OGDCL CHEM. DAILY COST $'); put(106, 16, ogdclDaily)
  put(107, 5, 'SLB. CHEM CUMM. COST $'); put(107, 9, slbCum)
  put(107, 10, 'OGDCL CHEM.CUMMULATIVE COST $'); put(107, 16, ogdclCum)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'DMR')
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], fileName)
}

test('OGDCL morning report: dates from the D/Mon/YY cell or the DD-MM-YYYY filename', async () => {
  const fromCell = await parseDmrFiles([morningReport({ fileName: 'report.xlsx', dateCell: '1/Jul/26', ogdclDaily: 10 })])
  assert.equal(fromCell.rows[0].entryDate, '2026-07-01')
  const fromName = await parseDmrFiles([morningReport({ fileName: 'DMR -154 Kal-04 01-12-2026.xlsx', dateCell: '', ogdclDaily: 10 })])
  assert.equal(fromName.rows[0].entryDate, '2026-12-01')
  assert.equal(fromName.errors.length, 0)
})

test('OGDCL morning report: a daily figure whose running total did not move is a stale copy and is left out', async () => {
  const result = await parseDmrFiles([
    morningReport({ fileName: 'DMR 01-07-2026.xlsx', dateCell: '1/Jul/26', ogdclDaily: 3939.053, ogdclCum: 3939.053 }),
    morningReport({ fileName: 'DMR 02-07-2026.xlsx', dateCell: '2/Jul/26', ogdclDaily: 3939.053, ogdclCum: 3939.053 }),
    morningReport({ fileName: 'DMR 03-07-2026.xlsx', dateCell: '3/Jul/26', ogdclDaily: 565.925, ogdclCum: 4504.978 }),
  ])
  const ogdcl = result.rows.filter((r) => r.contractor === 'OGDCL').sort((a, b) => a.entryDate.localeCompare(b.entryDate))
  assert.deepEqual(ogdcl.map((r) => r.amount), [3939.053, 0, 565.925])
  assert.equal(ogdcl.reduce((s, r) => s + r.amount, 0).toFixed(3), '4504.978')
  assert.ok(result.errors.some((e) => e.fileName === 'DMR 02-07-2026.xlsx' && /stale copy/.test(e.error)))
  // The cumulative check now runs on the morning figures too, and the stale day is no longer a mismatch.
  assert.deepEqual(result.cumulativeChecks, [])
})

test('OGDCL morning report: a daily figure that disagrees with a moved running total is kept and shown as a check', async () => {
  const result = await parseDmrFiles([
    morningReport({ fileName: 'DMR 01-07-2026.xlsx', dateCell: '1/Jul/26', ogdclDaily: 100, ogdclCum: 100 }),
    morningReport({ fileName: 'DMR 02-07-2026.xlsx', dateCell: '2/Jul/26', ogdclDaily: 50, ogdclCum: 180 }),
  ])
  const day2 = result.rows.find((r) => r.contractor === 'OGDCL' && r.entryDate === '2026-07-02')
  assert.equal(day2.amount, 50)
  assert.equal(result.cumulativeChecks.length, 1)
  assert.equal(result.cumulativeChecks[0].difference, 30)
})

test('OGDCL morning report: TOTAL DEPTH is read, not the stale depth row, and a bit above 36 in is not a hole size', async () => {
  const [day] = (await parseDmrFiles([morningReport({ fileName: 'DMR 06-07-2026.xlsx', dateCell: '6/Jul/26', totalDepth: 124, bit: '26' })])).depths
  assert.equal(day.depthMd, 124)
  assert.equal(day.holeSize, '26 in')
  const [typo] = (await parseDmrFiles([morningReport({ fileName: 'DMR 07-07-2026.xlsx', dateCell: '7/Jul/26', totalDepth: 206, bit: '124' })])).depths
  assert.equal(typo.depthMd, 206)
  assert.equal(typo.holeSize, '')
})

test('OGDCL morning report: a missing day between two reports is offered as one reconciliation', async () => {
  const result = await parseDmrFiles([
    morningReport({ fileName: 'DMR 01-07-2026.xlsx', dateCell: '1/Jul/26', ogdclDaily: 100, ogdclCum: 100 }),
    morningReport({ fileName: 'DMR 04-07-2026.xlsx', dateCell: '4/Jul/26', ogdclDaily: 50, ogdclCum: 300 }),
  ])
  assert.equal(result.reconciliations.length, 1)
  assert.equal(result.reconciliations[0].amount, 150)
  assert.equal(result.reconciliations[0].missingDays, 2)
  assert.equal(result.reconciliations[0].gapEndDate, '2026-07-03')
})

test('DMR day to day: a zero cumulative is not a baseline, and the first readable report posts its daily figure', async () => {
  const result = await parseDmrFiles([
    report('24-Sep-26', { name: 'DMR-86.xlsx', daily: 0, cumulative: 0 }),
    report('25-Sep-26', { name: 'DMR-87.xlsx', daily: 665.61, cumulative: 442184.63 }),
    report('26-Sep-26', { name: 'DMR-88.xlsx', daily: 665.61, cumulative: 442850.24 }),
  ])
  const slb = result.rows.filter(r => r.contractor === 'MUD_CONTRACTOR').sort((a, b) => a.entryDate.localeCompare(b.entryDate))
  assert.deepEqual(slb.map(r => [r.entryDate, r.amount]), [['2026-09-25', 665.61], ['2026-09-26', 665.61]])
  assert.ok(result.errors.some(e => e.fileName === 'DMR-86.xlsx' && /reads 0/.test(e.error)))
})

test('DMR day to day: a single report with a large running total posts its daily figure, never the total', async () => {
  const result = await parseDmrFiles([report('25-Sep-26', { name: 'DMR-87.xlsx', daily: 665.61, cumulative: 442184.63 })])
  assert.equal(result.rows.find(r => r.contractor === 'MUD_CONTRACTOR').amount, 665.61)
})

test('DMR baseline: the running total before the first report is offered separately, dated the day before, and not posted as a row', async () => {
  const result = await parseDmrFiles([
    report('24-Sep-26', { name: 'DMR-86.xlsx', daily: 0, cumulative: 0 }),
    report('25-Sep-26', { name: 'DMR-87.xlsx', daily: 665.61, cumulative: 442184.63 }),
  ])
  const base = result.baselines.find(b => b.contractor === 'MUD_CONTRACTOR')
  assert.equal(base.entryDate, '2026-09-24')
  assert.equal(base.amount, 441519.02)
  assert.equal(base.dailyAmount, 665.61)
  assert.equal(result.rows.filter(r => r.contractor === 'MUD_CONTRACTOR').find(r => r.entryDate === '2026-09-24'), undefined)
})

test('Well Data casing labels give the casing size, and a day shows the casing and hole from the Well Data runs', async () => {
  const { casingSizeFromLabel, sectionFromMilestones } = await import('../src/types/wellDailyDepth.ts')
  assert.equal(casingSizeFromLabel('20" casing'), '20')
  assert.equal(casingSizeFromLabel('13-3/8" Casing'), '13.375')
  assert.equal(casingSizeFromLabel('9-5/8" Casing'), '9.625')
  assert.equal(casingSizeFromLabel('7" iner'), '7')
  assert.equal(casingSizeFromLabel('Spud'), null)
  const runs = [
    { size: '20', depth: 90, date: '2026-09-21' },
    { size: '13.375', depth: 732, date: '2026-06-30' },
    { size: '9.625', depth: 2052, date: '2026-09-18' },
    { size: '7', depth: 2676, date: '2026-10-15' },
  ]
  // Drilling below the 9-5/8" shoe on 14 Oct: 9-5/8" is in place, the 7" liner is not yet set, and the hole is for the 7" shoe.
  assert.deepEqual(sectionFromMilestones(runs, 2676, '2026-10-14'), { hole: '8-1/2 in', casing: '9.625 in' })
  // The 7" liner is set on 15 Oct.
  assert.deepEqual(sectionFromMilestones(runs, 2676, '2026-10-15'), { hole: '8-1/2 in', casing: '7 in' })
  // Before the 20" casing was set, the 13-3/8" shoe is in place and the hole below it is 17-1/2".
  assert.deepEqual(sectionFromMilestones(runs, 500, '2026-06-25'), { hole: '17-1/2 in', casing: '' })
})

test('forecast band: closed on the last actual day, widens with the square root of days, never below spend to date', async () => {
  const { forecastBand, costPerMetre, casingSections, toCsv } = await import('../src/lib/projection.ts')
  // Steady spend: no spread, so the band collapses onto the forecast line.
  const steady = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ date: `2026-06-0${i + 1}`, amount: 10 }))
  const flat = forecastBand(steady, 10, 3)
  assert.deepEqual(flat.map((b) => b.high), [70, 80, 90, 100])
  assert.deepEqual(flat.map((b) => b.low), [70, 80, 90, 100])
  // One spike day of 70 in a 7-day window: mean 10, sigma sqrt(4200/7) = 24.49.
  const spiky = [0, 0, 0, 0, 0, 0, 70].map((amount, i) => ({ date: `2026-06-0${i + 1}`, amount }))
  const band = forecastBand(spiky, 10, 4)
  const total = 70
  assert.equal(band[0].low, total)
  assert.equal(band[0].high, total)
  // At 4 days the spread is 2 x 24.49 = 48.99: the high end is centre + spread, the low end clamps to spend to date.
  assert.ok(Math.abs(band[4].high - (total + 40 + 48.99)) < 0.05)
  assert.equal(band[4].low, total)
  assert.deepEqual(forecastBand([], 10, 5), [])
})

test('cost per metre is spend over the deepest depth, and null when no depth is known', async () => {
  const { costPerMetre } = await import('../src/lib/projection.ts')
  assert.equal(costPerMetre(100000, 2000), 50)
  assert.equal(costPerMetre(100000, 0), null)
})

test('casing sections run from the shoe above to each shoe, drilled with that shoe\'s hole', async () => {
  const { casingSections } = await import('../src/lib/projection.ts')
  const hole = { '20': '26 in', '13.375': '17-1/2 in', '9.625': '12-1/4 in' }
  const sections = casingSections([{ size: '9.625', depth: 2052 }, { size: '20', depth: 90 }, { size: '13.375', depth: 732 }], (s) => hole[s] ?? '')
  assert.deepEqual(sections, [
    { from: 0, to: 90, size: '20', hole: '26 in' },
    { from: 90, to: 732, size: '13.375', hole: '17-1/2 in' },
    { from: 732, to: 2052, size: '9.625', hole: '12-1/4 in' },
  ])
})

test('CSV quotes cells with commas and quotes, and neutralises formula-like text', async () => {
  const { toCsv } = await import('../src/lib/projection.ts')
  assert.equal(toCsv([['Date', 'Note'], ['2026-06-01', 'Spud, "first"'], ['2026-06-02', '=SUM(A1)'], ['2026-06-03', null]]),
    'Date,Note\r\n2026-06-01,"Spud, ""first"""\r\n2026-06-02,\'=SUM(A1)\r\n2026-06-03,')
})

test('a hole size larger than the casing above it is not used: below 9-5/8" the hole is 8-1/2"', async () => {
  const { holeInForce, holeInches } = await import('../src/types/wellDailyDepth.ts')
  assert.equal(holeInches('17-1/2 in'), 17.5)
  assert.equal(holeInches('8-1/2"'), 8.5)
  const casing = [{ size: '9.625', depth: 2052, date: '2026-09-18' }]
  // Report dated after the 9-5/8" shoe says 17-1/2": impossible below the shoe, so the casing rule applies.
  const bad = [{ wellId: 'w', entryDate: '2026-10-02', depthMd: 2489, holeCasingSize: '17-1/2 in', casingSize: '' }]
  assert.equal(holeInForce(bad, 'w', '2026-10-02', casing), '8-1/2 in')
  // A plausible 8-1/2" hole from the report is kept.
  const good = [{ wellId: 'w', entryDate: '2026-10-02', depthMd: 2489, holeCasingSize: '8-1/2 in', casingSize: '' }]
  assert.equal(holeInForce(good, 'w', '2026-10-02', casing), '8-1/2 in')
  // Below the 13-3/8" shoe a 12-1/4" hole is fine (smaller than 13-3/8").
  const mid = [{ wellId: 'w', entryDate: '2026-09-16', depthMd: 2052, holeCasingSize: '12-1/4 in', casingSize: '' }]
  assert.equal(holeInForce(mid, 'w', '2026-09-16', [{ size: '13.375', depth: 732, date: '2026-06-30' }]), '12-1/4 in')
})

test('the hole below a casing follows the deepest shoe above the depth, not the latest casing registered', async () => {
  const { holeInForce, holeAsFraction } = await import('../src/types/wellDailyDepth.ts')
  assert.equal(holeAsFraction('8.5 in'), '8-1/2 in')
  assert.equal(holeAsFraction('12-1/4 in'), '12-1/4 in')
  // 9-5/8" set at 2052 m on 18 Sep. A 20" run is registered later on 20 Oct, but it is set at 90 m, far above the bit.
  const casings = [
    { size: '9.625', depth: 2052, date: '2026-09-18' },
    { size: '20', depth: 90, date: '2026-10-20' },
  ]
  const day = [{ wellId: 'w', entryDate: '2026-10-14', depthMd: 2676, holeCasingSize: '17-1/2 in', casingSize: '' }]
  assert.equal(holeInForce(day, 'w', '2026-10-14', casings), '8-1/2 in')
})

test('a bit line with its type after the size is read', async () => {
  const { extractHoleSize } = await import('../src/lib/dmrImport.ts')
  const rows = [
    ['DRILLING ASSEMBLY', '', 'CASING'],
    ['2228.8 m, 5 in Drill Pipe', '', '20 in csg @90 m'],
    ['28.3 m, 6.25 in Drill Collar', '', ''],
    ['8.5in RR PDC (616)', '', ''],
  ]
  // Written as the report gives it, like the existing decimal bit sizes.
  assert.equal(extractHoleSize(rows), '8.5 in')
})

test('the CASING block reads a liner as well as casing, e.g. "7 in liner @2690 m (2690 TVD)"', async () => {
  const { extractCasingSchedule } = await import('../src/lib/dmrImport.ts')
  const rows = [
    ['DRILLING ASSEMBLY', '', 'CASING'],
    ['2304.5 m, 5 in Drill Pipe', '', '20 in csg @300 m (300 TVD)'],
    ['', '', '13.375 in csg @1504 m (1504 TVD)'],
    ['', '', '9.625 in csg @2413 m (2413 TVD)'],
    ['', '', '7 in liner @2690 m (2690 TVD)'],
  ]
  assert.equal(extractCasingSchedule(rows), '20 in @300 m; 13.375 in @1504 m; 9.625 in @2413 m; 7 in @2690 m')
})

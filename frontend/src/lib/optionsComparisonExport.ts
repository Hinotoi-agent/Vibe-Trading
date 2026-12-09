import type {
  OptionsPayoffRequest,
  OptionsStrategyCompareRequest,
  OptionsStrategyCompareResponse,
} from "./options";
import { assertFiniteNumbers, assertFiniteVector, csvText } from "./exportUtils";

export const OPTIONS_STRATEGY_COMPARISON_FORMAT = "vibe-options-strategy-comparison-v1";

export interface OptionsComparisonExportContext {
  source_request: OptionsPayoffRequest;
  baseline_label: string;
  target_label: string;
  target_key: string;
}

const CSV_COLUMNS = [
  "series",
  "iv",
  "spot",
  "baseline",
  "baseline_pnl",
  "target",
  "target_pnl",
  "delta_to_baseline",
] as const;

type CsvColumn = (typeof CSV_COLUMNS)[number];
type CsvRow = Partial<Record<CsvColumn, string | number>>;

interface ResolvedPair {
  baselineName: string;
  targetName: string;
}

function resolvePair(
  request: OptionsStrategyCompareRequest,
  result: OptionsStrategyCompareResponse,
  context: OptionsComparisonExportContext,
): ResolvedPair {
  if (result.status !== "ok") throw new Error("comparison result must be ok");
  if (request.strategies.length !== 2) throw new Error("comparison export requires exactly two strategies");
  const baselineIndex = request.baseline_index ?? 0;
  if (!Number.isInteger(baselineIndex) || baselineIndex < 0 || baselineIndex > 1) {
    throw new Error("comparison baseline index is invalid");
  }
  const targetIndex = baselineIndex === 0 ? 1 : 0;
  const baseline = request.strategies[baselineIndex];
  const target = request.strategies[targetIndex];
  if (baseline.name === target.name) throw new Error("comparison requires distinct strategy keys");
  if (context.target_key !== target.name) throw new Error("comparison target key does not match the request");
  if (
    result.comparison.baseline_index !== baselineIndex
    || result.comparison.baseline_name !== baseline.name
  ) {
    throw new Error("comparison baseline does not match the request");
  }
  if (
    typeof context.baseline_label !== "string"
    || typeof context.target_label !== "string"
    || typeof context.target_key !== "string"
  ) {
    throw new Error("comparison pair labels must be strings");
  }
  return { baselineName: baseline.name, targetName: target.name };
}

// JSON retains all series; CSV displays only the selected pair and target delta.
function validateSeries<T>(
  series: Record<string, T>,
  required: string[],
  field: string,
  check: (values: T, name: string) => void,
): void {
  if (!series || typeof series !== "object" || Array.isArray(series)) throw new Error(`${field} must be a series map`);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(series, key)) throw new Error(`${field} is missing ${key}`);
  }
  for (const [key, values] of Object.entries(series)) check(values, `${field}.${key}`);
}

function validateCurve(values: unknown, spotCount: number, name: string): void {
  if (!Array.isArray(values) || values.length !== spotCount) {
    throw new Error(`${name} expiry curve length differs from spot`);
  }
  assertFiniteVector(values, `${name} expiry curve`);
}

function validateScenarioRows(
  values: unknown,
  ivCount: number,
  spotCount: number,
  name: string,
): void {
  if (
    !Array.isArray(values)
    || values.length !== ivCount
    || values.some((row) => !Array.isArray(row) || row.length !== spotCount)
  ) {
    throw new Error(`${name} scenario grid dimensions differ from IV and spot`);
  }
  for (const row of values) assertFiniteVector(row, `${name} scenario grid`);
}

function validateComparison(
  request: OptionsStrategyCompareRequest,
  result: OptionsStrategyCompareResponse,
  context: OptionsComparisonExportContext,
): ResolvedPair {
  assertFiniteNumbers(request, "request");
  assertFiniteNumbers(result, "result");
  assertFiniteNumbers(context.source_request, "source_request");
  const pair = resolvePair(request, result, context);
  const expiry = result.expiry_curve;
  assertFiniteVector(expiry.spot, "expiry spot");
  const pnlKeys = [pair.baselineName, pair.targetName];
  const deltaKeys = [pair.targetName];
  const checkCurve = (values: number[], name: string) => validateCurve(values, expiry.spot.length, name);
  validateSeries(expiry.pnl, pnlKeys, "expiry pnl", checkCurve);
  validateSeries(expiry.delta_to_baseline, deltaKeys, "expiry delta_to_baseline", checkCurve);

  const scenario = result.scenario_grid;
  assertFiniteVector(scenario.iv_values, "scenario IV");
  assertFiniteVector(scenario.spot, "scenario spot");
  if (scenario.spot.length !== expiry.spot.length || scenario.spot.some((spot, index) => spot !== expiry.spot[index])) {
    throw new Error("scenario grid and expiry curve must share one spot grid");
  }
  const checkRows = (rows: number[][], name: string) =>
    validateScenarioRows(rows, scenario.iv_values.length, scenario.spot.length, name);
  validateSeries(scenario.pnl, pnlKeys, "scenario pnl", checkRows);
  validateSeries(scenario.delta_to_baseline, deltaKeys, "scenario delta_to_baseline", checkRows);
  return pair;
}

function renderRow(row: CsvRow): string {
  return CSV_COLUMNS.map((column) => {
    const value = row[column];
    return typeof value === "number" ? String(value) : csvText(value ?? "");
  }).join(",");
}

export function buildOptionsStrategyComparisonJson(
  request: OptionsStrategyCompareRequest,
  result: OptionsStrategyCompareResponse,
  context: OptionsComparisonExportContext,
): string {
  validateComparison(request, result, context);
  return `${JSON.stringify({
    format: OPTIONS_STRATEGY_COMPARISON_FORMAT,
    request,
    result,
    source_request: context.source_request,
    pair: {
      baseline_label: context.baseline_label,
      target_label: context.target_label,
      target_key: context.target_key,
    },
  }, null, 2)}\n`;
}

export function buildOptionsStrategyComparisonCsv(
  request: OptionsStrategyCompareRequest,
  result: OptionsStrategyCompareResponse,
  context: OptionsComparisonExportContext,
): string {
  const pair = validateComparison(request, result, context);
  const rows: CsvRow[] = [];
  const append = (
    series: "expiry" | "scenario",
    iv: number | undefined,
    spot: number,
    baselinePnl: number,
    targetPnl: number,
    delta: number,
  ) => {
    rows.push({
      series,
      iv,
      spot,
      baseline: context.baseline_label,
      baseline_pnl: baselinePnl,
      target: context.target_label,
      target_pnl: targetPnl,
      delta_to_baseline: delta,
    });
  };

  const expiry = result.expiry_curve;
  expiry.spot.forEach((spot, index) => append(
    "expiry",
    undefined,
    spot,
    expiry.pnl[pair.baselineName][index],
    expiry.pnl[pair.targetName][index],
    expiry.delta_to_baseline[pair.targetName][index],
  ));

  const scenario = result.scenario_grid;
  scenario.iv_values.forEach((iv, ivIndex) => {
    scenario.spot.forEach((spot, spotIndex) => append(
      "scenario",
      iv,
      spot,
      scenario.pnl[pair.baselineName][ivIndex][spotIndex],
      scenario.pnl[pair.targetName][ivIndex][spotIndex],
      scenario.delta_to_baseline[pair.targetName][ivIndex][spotIndex],
    ));
  });

  return `${String.fromCharCode(0xfeff)}${[
    CSV_COLUMNS.join(","),
    ...rows.map(renderRow),
  ].join("\n")}\n`;
}

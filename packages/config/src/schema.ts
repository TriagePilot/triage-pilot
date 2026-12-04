import { parseDocument, visit } from "yaml";
import { z } from "zod";

import { DEFAULT_RISK_SIZE_SCORING, type RepositoryMode } from "@triagepilot/contracts";
import { normalizeScalarKey, normalizeSetKey } from "./inheritance.js";

export interface ConfigDiagnostic {
  path: string;
  message: string;
}

export type ConfigParseResult =
  | { ok: true; config: TriagePilotConfig; diagnostics: [] }
  | { ok: false; diagnostics: ConfigDiagnostic[] };

export interface ConfigurationDocumentValue {
  inheritance?: boolean;
  [key: string]: unknown;
}

export type ConfigDocumentResult =
  | { ok: true; document: ConfigurationDocumentValue; diagnostics: [] }
  | { ok: false; diagnostics: ConfigDiagnostic[] };

const reviewerHandleSchema = z.string().regex(/^@[A-Za-z0-9_.-]+$/, {
  message: "reviewer must be an individual GitHub user handle such as @sasha; teams are not supported",
});
const repositoryModeSchema: z.ZodType<RepositoryMode> = z.enum(["shadow", "enforce"]);

const routingDocumentSchema = z.object({
  high_risk_reviewers: z.union([z.literal(1), z.literal(2)]).optional(),
  exclude_target_branches: z.array(z.string().min(1)).optional(),
  exclude_source_branch_patterns: z.array(z.string().min(1)).optional(),
  include_draft_pull_requests: z.boolean().optional(),
}).strict();
const routingInputSchema = z.object({
  high_risk_reviewers: z.union([z.literal(1), z.literal(2)]).default(1),
  exclude_target_branches: z.array(z.string().min(1)).default([]),
  exclude_source_branch_patterns: z.array(z.string().min(1)).default([]),
  include_draft_pull_requests: z.boolean().default(false),
}).strict().prefault({}).transform((routing) => ({
  highRiskReviewers: routing.high_risk_reviewers,
  excludeTargetBranches: routing.exclude_target_branches,
  excludeSourceBranchPatterns: routing.exclude_source_branch_patterns,
  includeDraftPullRequests: routing.include_draft_pull_requests,
}));

const riskPathSchema = z.object({
  pattern: z.string().min(1),
  weight: z.number().int().min(0).max(100),
  tag: z.string().min(1),
}).strict();
const riskAuthorRuleSchema = z.object({
  authors: z.array(z.string().regex(/^@[A-Za-z0-9_.-]+$/, "author must be an individual GitHub user handle")).min(1),
  weight: z.number().int().min(0).max(100),
  tag: z.string().min(1),
}).strict();
const riskAuthorRulesSchema = z.array(riskAuthorRuleSchema).superRefine((entries, context) => {
  checkKeyedDuplicates(entries, (entry) => normalizeSetKey(entry.authors), [], "authors", context);
  entries.forEach((entry, index) => checkScalarDuplicates(entry.authors, [index, "authors"], context));
});
const riskSuppressorDocumentSchema = z.object({
  if_all_match: z.array(z.string().min(1)).min(1),
  ceiling: z.number().int().min(0).max(100),
}).strict();
const riskSuppressorInputSchema = riskSuppressorDocumentSchema.transform((suppressor) => ({
  ifAllMatch: suppressor.if_all_match,
  ceiling: suppressor.ceiling,
}));
const riskThresholdDocumentSchema = z.object({
  low: z.number().int().min(0).max(100).optional(),
  high: z.number().int().min(0).max(100).optional(),
}).strict();
const riskThresholdInputSchema = z.object({
  low: z.number().int().min(0).max(100).default(25),
  high: z.number().int().min(0).max(100).default(70),
}).strict().prefault({});
const sizePointSchema = z.int().min(0).max(100);
const sizeCountSchema = z.int().positive();
const fileScoringSchema = z.strictObject({
  interval: sizeCountSchema,
  points_per_interval: sizePointSchema,
  cap: sizePointSchema,
});
const lineScoringSchema = z.strictObject({
  threshold: sizeCountSchema,
  points: sizePointSchema,
});
const fileScoringInputSchema = fileScoringSchema.extend({
  interval: fileScoringSchema.shape.interval.default(DEFAULT_RISK_SIZE_SCORING.fileScoring.interval),
  points_per_interval: fileScoringSchema.shape.points_per_interval.default(DEFAULT_RISK_SIZE_SCORING.fileScoring.pointsPerInterval),
  cap: fileScoringSchema.shape.cap.default(DEFAULT_RISK_SIZE_SCORING.fileScoring.cap),
}).prefault({}).transform((scoring) => ({
  interval: scoring.interval,
  pointsPerInterval: scoring.points_per_interval,
  cap: scoring.cap,
}));
const lineScoringInputSchema = lineScoringSchema.extend({
  threshold: lineScoringSchema.shape.threshold.default(DEFAULT_RISK_SIZE_SCORING.lineScoring.threshold),
  points: lineScoringSchema.shape.points.default(DEFAULT_RISK_SIZE_SCORING.lineScoring.points),
}).prefault({});
const riskSizeDocumentSchema = z.object({
  high_changed_files: z.number().int().positive().optional(),
  high_changed_lines: z.number().int().positive().optional(),
  file_scoring: fileScoringSchema.partial().optional(),
  line_scoring: lineScoringSchema.partial().optional(),
}).strict();
const riskSizeInputSchema = z.object({
  high_changed_files: z.number().int().positive().default(100),
  high_changed_lines: z.number().int().positive().default(5000),
  file_scoring: fileScoringInputSchema,
  line_scoring: lineScoringInputSchema,
}).strict().prefault({}).transform((size) => ({
  highChangedFiles: size.high_changed_files,
  highChangedLines: size.high_changed_lines,
  fileScoring: size.file_scoring,
  lineScoring: size.line_scoring,
}));
const riskAiAuthorshipDocumentSchema = z.object({
  enabled: z.boolean().optional(),
  modifier: z.number().int().min(0).max(100).optional(),
}).strict();
const riskAiAuthorshipInputSchema = z.object({
  enabled: z.boolean().default(true),
  modifier: z.number().int().min(0).max(100).default(10),
}).strict().prefault({});
const riskDocumentSchema = z.object({
  size: riskSizeDocumentSchema.optional(),
  thresholds: riskThresholdDocumentSchema.optional(),
  paths: z.array(riskPathSchema).optional(),
  authors: riskAuthorRulesSchema.optional(),
  suppressors: z.array(riskSuppressorDocumentSchema).optional(),
  ai_authorship: riskAiAuthorshipDocumentSchema.optional(),
}).strict();
const riskInputSchema = z.object({
  size: riskSizeInputSchema,
  thresholds: riskThresholdInputSchema,
  paths: z.array(riskPathSchema).default([]),
  authors: riskAuthorRulesSchema.default([]),
  suppressors: z.array(riskSuppressorInputSchema).default([]),
  ai_authorship: riskAiAuthorshipInputSchema,
}).strict().prefault({}).transform((risk) => ({
  size: risk.size,
  thresholds: risk.thresholds,
  paths: risk.paths,
  authors: risk.authors,
  suppressors: risk.suppressors,
  aiAuthorship: risk.ai_authorship,
}));

const ownershipRuleInputSchema = z.object({
  paths: z.array(z.string().min(1)).min(1),
  reviewers: z.array(reviewerHandleSchema).min(1),
}).strict();
const ownershipDocumentSchema = z.object({
  rules: z.array(ownershipRuleInputSchema).optional(),
  fallback_reviewers: z.array(reviewerHandleSchema).optional(),
}).strict();
const ownershipInputSchema = z.object({
  rules: z.array(ownershipRuleInputSchema).default([]),
  fallback_reviewers: z.array(reviewerHandleSchema).default([]),
}).strict().prefault({}).transform((ownership) => ({
  rules: ownership.rules,
  fallbackReviewers: ownership.fallback_reviewers,
}));

const partialConfigurationDocumentSchema = z.object({
  version: z.literal(1).optional(),
  mode: repositoryModeSchema.optional(),
  routing: routingDocumentSchema.optional(),
  risk: riskDocumentSchema.optional(),
  ownership: ownershipDocumentSchema.optional(),
  inheritance: z.boolean().optional(),
}).strict().superRefine((document, context) => {
  checkKeyedDuplicates(document.risk?.paths, (entry) => normalizeScalarKey(entry.pattern), ["risk", "paths"], "pattern", context);
  checkKeyedDuplicates(document.risk?.suppressors, (entry) => normalizeSetKey(entry.if_all_match), ["risk", "suppressors"], "if_all_match", context);
  checkKeyedDuplicates(document.ownership?.rules, (entry) => normalizeSetKey(entry.paths), ["ownership", "rules"], "paths", context);
  checkScalarDuplicates(document.routing?.exclude_target_branches, ["routing", "exclude_target_branches"], context);
  checkScalarDuplicates(document.routing?.exclude_source_branch_patterns, ["routing", "exclude_source_branch_patterns"], context);
  document.risk?.suppressors?.forEach((entry, index) => {
    checkScalarDuplicates(entry.if_all_match, ["risk", "suppressors", index, "if_all_match"], context);
  });
  document.ownership?.rules?.forEach((entry, index) => {
    checkScalarDuplicates(entry.paths, ["ownership", "rules", index, "paths"], context);
    checkScalarDuplicates(entry.reviewers, ["ownership", "rules", index, "reviewers"], context);
  });
  checkScalarDuplicates(document.ownership?.fallback_reviewers, ["ownership", "fallback_reviewers"], context);
});

export const triagePilotConfigInputSchema = z.object({
  version: z.literal(1).default(1),
  mode: repositoryModeSchema.default("shadow"),
  routing: routingInputSchema,
  risk: riskInputSchema,
  ownership: ownershipInputSchema,
}).strict();

export type TriagePilotConfig = z.infer<typeof triagePilotConfigInputSchema>;

export function parseConfigurationDocument(source: string, options: { partial: boolean }): ConfigDocumentResult {
  const yamlResult = parseYaml(source);
  if (!yamlResult.ok) return yamlResult;
  const documentResult = partialConfigurationDocumentSchema.safeParse(yamlResult.value);
  if (!documentResult.success) return zodFailure(documentResult.error.issues);

  if (!options.partial) {
    const { inheritance: _inheritance, ...executionInput } = documentResult.data;
    const finalResult = triagePilotConfigInputSchema.safeParse(executionInput);
    if (!finalResult.success) return zodFailure(finalResult.error.issues);
  }

  return { ok: true, document: documentResult.data as ConfigurationDocumentValue, diagnostics: [] };
}

export function validateFinalConfiguration(input: unknown): ConfigParseResult {
  const result = triagePilotConfigInputSchema.safeParse(input);
  if (!result.success) return zodFailure(result.error.issues);
  return { ok: true, config: result.data, diagnostics: [] };
}

export function parseTriagePilotConfig(source: string): ConfigParseResult {
  const yamlResult = parseYaml(source);
  if (!yamlResult.ok) return yamlResult;
  return validateFinalConfiguration(yamlResult.value);
}

function parseYaml(source: string): { ok: true; value: unknown } | { ok: false; diagnostics: ConfigDiagnostic[] } {
  try {
    const document = parseDocument(source);
    for (const warning of document.warnings) process.emitWarning(warning);
    if (document.errors[0]) throw document.errors[0];
    const value: unknown = document.toJS() ?? {};
    const diagnostics = checkSizeScoringNumberTokens(document);
    return diagnostics.length > 0 ? { ok: false, diagnostics } : { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      diagnostics: [{ path: "$", message: error instanceof Error ? error.message : "invalid YAML" }],
    };
  }
}

function checkSizeScoringNumberTokens(document: ReturnType<typeof parseDocument>): ConfigDiagnostic[] {
  const roundedInteger = Symbol("rounded YAML integer");
  let hasRoundedInteger = false;
  visit(document, {
    Scalar(_key, scalar) {
      if (Number.isSafeInteger(scalar.value) && scalar.source !== undefined && !isIntegralNumberToken(scalar.source)) {
        scalar.value = roundedInteger;
        hasRoundedInteger = true;
      }
    },
  });
  if (!hasRoundedInteger) return [];

  // Resolve aliases and YAML merges again with the marked values to identify the affected settings.
  const marked = document.toJS() as { risk?: { size?: Record<string, Record<string, unknown>> } } | null;
  const size = marked?.risk?.size;
  const diagnostics: ConfigDiagnostic[] = [];
  for (const [group, schema] of [["file_scoring", fileScoringSchema], ["line_scoring", lineScoringSchema]] as const) {
    for (const field of Object.keys(schema.shape)) {
      if (size?.[group]?.[field] === roundedInteger) {
        diagnostics.push({ path: `$.risk.size.${group}.${field}`, message: "Expected an exact integer" });
      }
    }
  }
  return diagnostics;
}

function isIntegralNumberToken(source: string): boolean {
  // For YAML 1.1 base-60 numbers, only the final segment can have fractional digits.
  const token = source.slice(source.lastIndexOf(":") + 1).replaceAll("_", "");
  const decimal = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(token);
  if (decimal === null) return true; // Non-decimal integer forms already represent exact integers.

  const fraction = decimal[2] ?? "";
  const digits = decimal[1] + fraction;
  let significantLength = digits.length;
  while (significantLength > 0 && digits[significantLength - 1] === "0") significantLength--;
  const trailingZeroes = digits.length - significantLength;
  return significantLength === 0 || fraction.length - Number(decimal[3] ?? 0) <= trailingZeroes;
}

function checkKeyedDuplicates<T>(
  entries: T[] | undefined,
  keyFor: (entry: T) => string,
  path: Array<string | number>,
  keyField: string,
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  entries?.forEach((entry, index) => {
    const key = keyFor(entry);
    if (seen.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...path, index, keyField],
        message: `duplicate ${keyField} key`,
      });
    }
    seen.add(key);
  });
}

function checkScalarDuplicates(
  entries: string[] | undefined,
  path: Array<string | number>,
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  entries?.forEach((entry, index) => {
    const key = normalizeScalarKey(entry);
    if (seen.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...path, index],
        message: "duplicate array value",
      });
    }
    seen.add(key);
  });
}

function zodFailure(issues: z.ZodIssue[]): { ok: false; diagnostics: ConfigDiagnostic[] } {
  return {
    ok: false,
    diagnostics: issues.map((issue) => ({ path: formatDiagnosticPath(issue.path), message: issue.message })),
  };
}

export function formatDiagnosticPath(path: PropertyKey[]): string {
  return path.reduce<string>((formatted, segment) => (
    typeof segment === "number" ? `${formatted}[${segment}]` : `${formatted}.${String(segment)}`
  ), "$" );
}

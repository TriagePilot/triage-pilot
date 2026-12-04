import { describe, expect, it } from "vitest";

import { scorePullRequestRisk, type RiskSizeConfig } from "../src/risk";
import { parseTriagePilotConfig } from "../../config/src/index";

const baseConfig = {
  size: { highChangedFiles: 100, highChangedLines: 5_000 },
  thresholds: { low: 25, high: 70 },
  paths: [{ pattern: "src/auth/**", weight: 30, tag: "auth" }],
  suppressors: [{ ifAllMatch: ["docs/**", "*.md", "*.mdx"], ceiling: 25 }],
  authors: [],
  aiAuthorship: { enabled: true, modifier: 10 },
};

function scoreSize({
  fileCount,
  additions = 0,
  deletions = 0,
  size = {},
  includeTestFile = false,
}: {
  fileCount: number;
  additions?: number;
  deletions?: number;
  size?: Partial<RiskSizeConfig>;
  includeTestFile?: boolean;
}) {
  const files = Array.from({ length: fileCount }, (_, index) => ({
    path: `docs/file-${index}.md`,
    additions: index === 0 ? additions : 0,
    deletions: index === 0 ? deletions : 0,
  }));
  if (includeTestFile) {
    files.push({ path: "docs/example.test.ts", additions: 5_000, deletions: 1 });
  }
  return scorePullRequestRisk({
    files,
    author: "priyaa",
    branchName: "feature/documentation",
    commitMessages: [],
    config: { ...baseConfig, size: { ...baseConfig.size, ...size } },
  });
}

describe("scorePullRequestRisk", () => {
  it.each([[0, 0], [1, 5], [5, 5], [6, 10], [20, 20], [21, 20]])(
    "scores %i non-test files at %i points by default",
    (fileCount, points) => {
      const result = scoreSize({ fileCount });
      expect(result.score).toBe(points);
      expect(result.components.find((component) => component.reason === "changed_file_count")?.score)
        .toBe(fileCount === 0 ? undefined : points);
    },
  );

  it.each([
    { lines: 199, points: undefined },
    { lines: 200, points: 15 },
  ])("awards default line points at the 200-line boundary ($lines changed lines)", ({ lines, points }) => {
    const result = scoreSize({ fileCount: 1, additions: lines });
    expect(result.components.find((component) => component.reason === "large_line_delta")?.score).toBe(points);
  });

  it.each([
    { count: 10, additions: 250, deletions: 149, filePoints: 4, linePoints: undefined },
    { count: 11, additions: 250, deletions: 150, filePoints: 8, linePoints: 8 },
    { count: 21, additions: 450, deletions: 350, filePoints: 10, linePoints: 8 },
  ])("scores custom intervals and thresholds for $count non-test files", ({
    count, additions, deletions, filePoints, linePoints,
  }) => {
    const result = scoreSize({
      fileCount: count,
      additions,
      deletions,
      size: {
        fileScoring: { interval: 10, pointsPerInterval: 4, cap: 10 },
        lineScoring: { threshold: 400, points: 8 },
      },
      includeTestFile: true,
    });

    expect(result).toMatchObject({ score: filePoints + (linePoints ?? 0), tier: "low" });
    expect(result.components.find((component) => component.reason === "changed_file_count")?.score).toBe(filePoints);
    expect(result.components.find((component) => component.reason === "large_line_delta")?.score).toBe(linePoints);
    expect(result.components.some((component) => component.reason === "large_change_size")).toBe(false);
  });

  it.each([
    { name: "zero file cap", size: { fileScoring: { interval: 5, pointsPerInterval: 5, cap: 0 } }, reasons: ["large_line_delta"], score: 15 },
    { name: "zero file points", size: { fileScoring: { interval: 5, pointsPerInterval: 0, cap: 20 } }, reasons: ["large_line_delta"], score: 15 },
    { name: "zero line points", size: { lineScoring: { threshold: 200, points: 0 } }, reasons: ["changed_file_count"], score: 5 },
  ])("omits the disabled component with $name", ({ size, reasons, score }) => {
    const result = scoreSize({ fileCount: 1, additions: 200, size });
    expect(result.score).toBe(score);
    expect(result.components.map((component) => component.reason)).toEqual([...reasons, "docs_or_test_suppressor"]);
  });

  it("uses scorer defaults for omitted size point settings", () => {
    const result = scoreSize({
      fileCount: 6,
      additions: 400,
      size: {
        fileScoring: { pointsPerInterval: 3 },
        lineScoring: { threshold: 400 },
      },
    });

    expect(result.components).toEqual([
      expect.objectContaining({ reason: "changed_file_count", score: 6 }),
      expect.objectContaining({ reason: "large_line_delta", score: 15 }),
      expect.objectContaining({ reason: "docs_or_test_suppressor" }),
    ]);
  });

  it("applies a matching suppressor to configured size points below the automatic thresholds", () => {
    const result = scoreSize({
      fileCount: 6,
      additions: 400,
      size: {
        fileScoring: { interval: 5, pointsPerInterval: 10, cap: 20 },
        lineScoring: { threshold: 400, points: 60 },
      },
    });

    expect(result).toMatchObject({ score: 25, tier: "low" });
    expect(result.components).toEqual([
      expect.objectContaining({ reason: "changed_file_count", score: 20 }),
      expect.objectContaining({ reason: "large_line_delta", score: 60 }),
      expect.objectContaining({ reason: "docs_or_test_suppressor", detail: "Risk score capped at 25" }),
    ]);
  });

  it.each([
    { count: 3, lines: 999, threshold: "3 file threshold" },
    { count: 2, lines: 1_000, threshold: "1000 line threshold" },
  ])("forces high risk at the $threshold with both point components disabled", ({ count, lines, threshold }) => {
    const size = {
      highChangedFiles: 3,
      highChangedLines: 1_000,
      fileScoring: { interval: 5, pointsPerInterval: 0, cap: 20 },
      lineScoring: { threshold: 200, points: 0 },
    };
    const belowThresholds = scoreSize({ fileCount: 2, additions: 999, size, includeTestFile: true });
    expect(belowThresholds).toMatchObject({ score: 0, tier: "low" });
    expect(belowThresholds.components.map((component) => component.reason)).toEqual(["docs_or_test_suppressor"]);

    const escalated = scoreSize({ fileCount: count, additions: lines, size });
    expect(escalated).toMatchObject({ score: 71, tier: "high" });
    expect(escalated.components).toEqual([
      expect.objectContaining({ reason: "large_change_size", score: 71, detail: expect.stringContaining(threshold) }),
      expect.objectContaining({ reason: "docs_or_test_suppressor", detail: "Risk suppressor ignored for a size-escalated pull request" }),
    ]);
  });

  it("caps docs-only changes at the low threshold", () => {
    const result = scorePullRequestRisk({
      files: [{ path: "docs/setup.md", additions: 12, deletions: 1 }],
      author: "priyaa",
      branchName: "docs/setup",
      commitMessages: ["docs: update setup"],
      config: baseConfig,
    });

    expect(result.score).toBeLessThanOrEqual(25);
    expect(result.tier).toBe("low");
    expect(result.components.map((component) => component.reason)).toContain("docs_or_test_suppressor");
  });

  it("marks auth path plus AI branch as medium risk", () => {
    const result = scorePullRequestRisk({
      files: [{ path: "src/auth/session.ts", additions: 20, deletions: 4 }],
      author: "user-b4e82d",
      branchName: "codex/fix-session",
      commitMessages: ["feat: update session handling"],
      config: baseConfig,
    });

    expect(result.score).toBe(45);
    expect(result.tier).toBe("medium");
    expect(result.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "changed_file_count", score: 5 }),
        expect.objectContaining({ reason: "high_risk_path:auth", score: 30 }),
        expect.objectContaining({ reason: "ai_authorship_signal", score: 10 }),
      ]),
    );
  });

  it("accepts parsed risk config directly", () => {
    const configResult = parseTriagePilotConfig(`
version: 1
risk:
  paths:
    - pattern: "src/auth/**"
      weight: 30
      tag: auth
`);
    expect(configResult.ok).toBe(true);
    if (!configResult.ok) throw new Error("expected config to parse");

    const result = scorePullRequestRisk({
      files: [{ path: "src/auth/policy.ts", additions: 2, deletions: 1 }],
      author: "priyaa",
      branchName: "feature/policy",
      commitMessages: ["feat: update auth policy"],
      config: configResult.config.risk,
    });

    expect(result.score).toBe(35);
    expect(result.tier).toBe("medium");
  });

  it.each([
    { weight: 20, expectedScore: 25, expectedTier: "low" },
    { weight: 21, expectedScore: 26, expectedTier: "medium" },
    { weight: 65, expectedScore: 70, expectedTier: "medium" },
    { weight: 66, expectedScore: 71, expectedTier: "high" },
  ] as const)("routes score $expectedScore as $expectedTier risk", ({ weight, expectedScore, expectedTier }) => {
    const result = scorePullRequestRisk({
      files: [{ path: "src/routing.ts", additions: 1, deletions: 1 }],
      author: "priyaa",
      branchName: "feature/routing",
      commitMessages: ["feat: update routing"],
      config: {
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        thresholds: { low: 25, high: 70 },
        paths: [{ pattern: "src/routing.ts", weight, tag: "routing" }],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 10 },
      },
    });

    expect(result.score).toBe(expectedScore);
    expect(result.tier).toBe(expectedTier);
  });

  it("caps total risk score at 100", () => {
    const result = scorePullRequestRisk({
      files: [
        { path: "src/auth/session.ts", additions: 150, deletions: 50 },
        { path: "src/schema/user.ts", additions: 1, deletions: 0 },
        { path: "pnpm-lock.yaml", additions: 1, deletions: 0 },
      ],
      author: "user-8b4c20",
      branchName: "user-8b4c20/update-session",
      commitMessages: ["feat: update session"],
      config: {
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        thresholds: { low: 25, high: 70 },
        paths: [{ pattern: "src/auth/**", weight: 80, tag: "auth" }],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: true, modifier: 20 },
      },
    });

    expect(result.score).toBe(100);
    expect(result.tier).toBe("high");
  });

  it("requires AI co-author markers on the Co-authored-by line", () => {
    const result = scorePullRequestRisk({
      files: [{ path: "src/session.ts", additions: 1, deletions: 1 }],
      author: "priyaa",
      branchName: "feature/session",
      commitMessages: ["feat: update codex docs\n\nCo-authored-by: Priyaa <priyaa@example.com>"],
      config: baseConfig,
    });

    expect(result.components.map((component) => component.reason)).not.toContain("ai_authorship_signal");
  });

  it("excludes test files from generic scoring signals", () => {
    const result = scorePullRequestRisk({
      files: [
        { path: "src/auth/session.ts", additions: 200, deletions: 0 },
        { path: "src/auth/__tests__/session.spec.ts", additions: 2_000, deletions: 0 },
        { path: "src/auth/session.test.ts", additions: 2_000, deletions: 0 },
        { path: "test/smoke.ts", additions: 2_000, deletions: 0 },
        { path: "tests/e2e.ts", additions: 2_000, deletions: 0 },
      ],
      author: "priyaa",
      branchName: "feature/session",
      commitMessages: ["feat: update session"],
      config: {
        thresholds: { low: 15, high: 90 },
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        paths: [{ pattern: "src/auth/**", weight: 30, tag: "auth" }],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 0 },
      },
    });

    expect(result.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "changed_file_count", detail: "1 changed file" }),
        expect.objectContaining({ reason: "large_line_delta", detail: "200 changed lines" }),
        expect.objectContaining({ reason: "high_risk_path:auth", detail: "1 file matched src/auth/**" }),
      ]),
    );
    expect(result.components.map((component) => component.reason)).not.toContain("large_change_size");
  });

  it.each([
    {
      name: "100 non-test files",
      files: Array.from({ length: 100 }, (_, index) => ({ path: `src/file-${index}.ts`, additions: 1, deletions: 0 })),
      expectedDetail: "100 non-test changed files, 100 non-test changed lines; reached 100 file threshold",
    },
    {
      name: "5,000 non-test changed lines",
      files: [{ path: "src/large.ts", additions: 4_000, deletions: 1_000 }],
      expectedDetail: "1 non-test changed file, 5000 non-test changed lines; reached 5000 line threshold",
    },
  ])("forces high risk for $name", ({ files, expectedDetail }) => {
    const result = scorePullRequestRisk({
      files,
      author: "priyaa",
      branchName: "feature/large-change",
      commitMessages: ["feat: expand service"],
      config: {
        thresholds: { low: 15, high: 90 },
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        paths: [],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 0 },
      },
    });

    expect(result.score).toBe(91);
    expect(result.tier).toBe("high");
    expect(result.classifierVersion).toBe("risk-v3");
    expect(result.components).toEqual([
      expect.objectContaining({ reason: "changed_file_count" }),
      ...(files.length === 1 ? [expect.objectContaining({ reason: "large_line_delta" })] : []),
      expect.objectContaining({ reason: "large_change_size", detail: expectedDetail }),
    ]);
  });

  it("does not let a docs suppressor lower a qualifying size escalation", () => {
    const result = scorePullRequestRisk({
      files: [{ path: "docs/architecture.md", additions: 5_000, deletions: 0 }],
      author: "priyaa",
      branchName: "docs/architecture",
      commitMessages: ["docs: expand architecture"],
      config: {
        thresholds: { low: 15, high: 90 },
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        paths: [],
        suppressors: [{ ifAllMatch: ["docs/**"], ceiling: 25 }],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 0 },
      },
    });

    expect(result.score).toBe(91);
    expect(result.tier).toBe("high");
    expect(result.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "large_change_size" }),
        expect.objectContaining({ reason: "docs_or_test_suppressor", detail: "Risk suppressor ignored for a size-escalated pull request" }),
      ]),
    );
  });

  it("routes a qualifying change high when the high threshold is 100", () => {
    const result = scorePullRequestRisk({
      files: [{ path: "src/large.ts", additions: 5_000, deletions: 0 }],
      author: "priyaa",
      branchName: "feature/large-change",
      commitMessages: ["feat: expand service"],
      config: {
        thresholds: { low: 25, high: 100 },
        size: { highChangedFiles: 100, highChangedLines: 5_000 },
        paths: [],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 0 },
      },
    });

    expect(result.score).toBe(100);
    expect(result.tier).toBe("high");
    expect(result.components).toContainEqual(expect.objectContaining({ reason: "large_change_size" }));
  });
});

it("adds every matching author rule before applying the existing suppressor", () => {
  const config = { ...baseConfig, authors: [
    { authors: ["@alex", "@sam"], weight: 30, tag: "review" },
    { authors: ["@Alex"], weight: 15, tag: "extra" },
  ] };
  const input = { files: [{ path: "src/code.ts", additions: 1, deletions: 0 }], author: " @ALEX ", branchName: "feature", commitMessages: [], config };
  const result = scorePullRequestRisk(input);
  expect(result.score).toBe(50);
  expect(result.components).toContainEqual({ reason: "author_rule:review", score: 30, detail: "PR author @alex matched author rule" });
  expect(scorePullRequestRisk({ ...input, files: [{ path: "docs/readme.md", additions: 1, deletions: 0 }] }).score).toBe(25);
  expect(scorePullRequestRisk({ ...input, author: "someone" }).score).toBe(5);
});

it.each([
  { weight: 20, score: 25, tier: "low" },
  { weight: 21, score: 26, tier: "medium" },
  { weight: 65, score: 70, tier: "medium" },
  { weight: 66, score: 71, tier: "high" },
  { weight: 100, score: 100, tier: "high" },
] as const)("uses existing thresholds with author weight $weight", ({ weight, score, tier }) => {
  const result = scorePullRequestRisk({
    files: [{ path: "src/code.ts", additions: 1, deletions: 0 }], author: "alex", branchName: "feature", commitMessages: [],
    config: { ...baseConfig, authors: [{ authors: ["@alex"], weight, tag: "review" }] },
  });
  expect(result).toMatchObject({ score, tier });
});

it("scores test-only changes by author and keeps size escalation above suppressors", () => {
  const config = { ...baseConfig, authors: [{ authors: ["@alex"], weight: 30, tag: "review" }] };
  const input = { author: "alex", branchName: "feature", commitMessages: [], config };
  expect(scorePullRequestRisk({ ...input, files: [{ path: "tests/example.test.ts", additions: 1, deletions: 0 }] }).score).toBe(30);
  const result = scorePullRequestRisk({ ...input, files: [{ path: "docs/large.md", additions: 5000, deletions: 0 }] });
  expect(result).toMatchObject({ score: 71, tier: "high" });
  expect(result.components).toContainEqual(expect.objectContaining({ reason: "large_change_size", score: 21 }));
});

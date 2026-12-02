import { parseTriagePilotConfig, type EffectiveConfigurationResult } from "@triagepilot/config";
import type { RoutingJobPayload } from "@triagepilot/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  processChangeRequest,
  type DecisionInput,
  type RoutingApplicationPorts,
} from "../src/routing";

const job: RoutingJobPayload = {
  kind: "process_change_request",
  deliveryId: "delivery-1",
  eventName: "change_request.opened",
  workspaceId: "ws-a",
  providerConnectionId: "connection-a",
  changeRequest: {
    repository: { provider: "gitlab", externalId: "200", owner: "acme", name: "api" },
    externalId: "7",
    number: 7,
    baseRevision: "base-sha",
    headRevision: "head-sha",
  },
  isDraft: false,
  routingKey: "routing:ws-a:gitlab:200:7:base-sha:head-sha",
};

function effectiveConfiguration(source: string): EffectiveConfigurationResult {
  const result = parseTriagePilotConfig(source);
  if (!result.ok) {
    return {
      ok: false,
      diagnostics: result.diagnostics,
      provenance: {
        organizationVersion: "org-v3",
        repositoryPath: ".triagepilot.yml",
        repositoryRevision: "base-sha",
        inheritanceMode: "inherit",
        effectiveHash: null,
        sources: {},
      },
    };
  }
  return {
    ok: true,
    config: result.config,
    diagnostics: [],
    provenance: {
      organizationVersion: "org-v3",
      repositoryPath: ".triagepilot.yml",
      repositoryRevision: "base-sha",
      inheritanceMode: "inherit",
      effectiveHash: "effective-hash",
      sources: { "$.mode": "repository" },
    },
  };
}

function buildPorts(configuration = effectiveConfiguration("version: 1\nmode: shadow\n")): RoutingApplicationPorts {
  const persistedOccurredAt = new Date("2026-08-27T09:59:00.000Z");
  return {
    resolveConfiguration: vi.fn(async () => configuration),
    provider: {
      fetchChangeRequestMetadata: vi.fn(async () => ({
        author: "@user-c91e46",
        sourceBranch: "feature/change",
        targetBranch: "main",
        currentHeadRevision: "head-sha",
      })),
      fetchChangedFiles: vi.fn(async () => [{ path: "README.md", additions: 1, deletions: 0 }]),
      fetchCommitMessages: vi.fn(async () => ["docs: clarify usage"]),
      fetchCurrentRevisionApprovals: vi.fn(async () => []),
      fetchRequestedReviewers: vi.fn(async () => []),
      applyActions: vi.fn(async () => {}),
    },
    reviewerLoad: vi.fn<RoutingApplicationPorts["reviewerLoad"]>(
      async ({ actors }) => Object.fromEntries(actors.map((actor) => [actor, 0])),
    ),
    availability: {
      findActive: vi.fn(async () => []),
    },
    decisions: {
      persistWithEvent: vi.fn(async (input: DecisionInput, event) => {
        const persisted = {
          decisionId: "decision-1",
          actionStatus: input.actionStatus,
          actionError: null,
          actionAppliedAt: null,
        };
        event({ ...persisted, occurredAt: persistedOccurredAt });
        return persisted;
      }),
      markActionSucceeded: vi.fn(async () => {}),
      markActionFailed: vi.fn(async () => {}),
    },
    enqueueReviewPolicy: vi.fn(async () => {}),
    clock: { now: vi.fn(() => new Date("2026-08-27T10:00:00.000Z")) },
  };
}

describe("processChangeRequest", () => {
  it("persists each routing decision and its event through one atomic application port", async () => {
    const baseline = buildPorts();
    const persistedOccurredAt = new Date("2026-08-27T09:58:00.000Z");
    const persistWithEvent = vi.fn(async (input: DecisionInput, event: (persisted: {
      decisionId: string;
      actionStatus: "not_applied" | "pending" | "succeeded" | "failed";
      actionError: string | null;
      actionAppliedAt: Date | null;
      occurredAt: Date;
    }) => unknown) => {
      const persisted = {
        decisionId: "decision-atomic",
        actionStatus: input.actionStatus,
        actionError: null,
        actionAppliedAt: null,
        occurredAt: persistedOccurredAt,
      };
      expect(event(persisted)).toMatchObject({
        schemaVersion: 1,
        eventType: "routing_decision",
        decisionId: "decision-atomic",
        workspaceId: "ws-a",
        provider: "gitlab",
        occurredAt: persistedOccurredAt.toISOString(),
      });
      return persisted;
    });
    const ports = {
      ...baseline,
      decisions: {
        persistWithEvent,
        markActionSucceeded: baseline.decisions.markActionSucceeded,
        markActionFailed: baseline.decisions.markActionFailed,
      },
    } as RoutingApplicationPorts;

    await expect(processChangeRequest(job, ports)).resolves.toEqual({
      status: "decided",
      decisionId: "decision-atomic",
      mode: "shadow",
      actionStatus: "not_applied",
    });
    expect(persistWithEvent).toHaveBeenCalledOnce();
  });

  it("persists invalid configuration and its event through the atomic port", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: observe\n"));
    const persistedOccurredAt = new Date("2026-08-27T09:57:00.000Z");
    let stagedEvent: unknown;
    vi.mocked(ports.decisions.persistWithEvent).mockImplementationOnce(async (input, event) => {
      const persisted = {
        decisionId: "decision-invalid",
        actionStatus: input.actionStatus,
        actionError: null,
        actionAppliedAt: null,
      };
      stagedEvent = event({ ...persisted, occurredAt: persistedOccurredAt });
      return persisted;
    });

    const outcome = await processChangeRequest(job, ports);

    expect(outcome).toEqual({ status: "configuration_failure", decisionId: "decision-invalid" });
    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-a",
        repository: job.changeRequest.repository,
        action: "configuration_failure",
        actionStatus: "not_applied",
        organizationConfigVersion: "org-v3",
        repositoryConfigPath: ".triagepilot.yml",
        repositoryConfigRevision: "base-sha",
        inheritanceMode: "inherit",
        configDiagnostics: expect.arrayContaining([expect.objectContaining({ path: "$.mode" })]),
      }),
      expect.any(Function),
    );
    expect(stagedEvent).toMatchObject({
      eventType: "routing_decision",
      decisionId: "decision-invalid",
      action: "configuration_failure",
      occurredAt: persistedOccurredAt.toISOString(),
    });
    expect(ports.provider.fetchChangeRequestMetadata).not.toHaveBeenCalled();
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
  });

  it("leaves event staging to the atomic port when decision persistence fails", async () => {
    const ports = buildPorts();
    vi.mocked(ports.decisions.persistWithEvent).mockRejectedValueOnce(new Error("storage unavailable"));

    await expect(processChangeRequest(job, ports)).rejects.toThrow("storage unavailable");
  });

  it("skips drafts before provider reads unless configuration includes drafts", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: enforce\n"));

    const outcome = await processChangeRequest({ ...job, isDraft: true }, ports);

    expect(outcome).toEqual({ status: "skipped", reason: "draft" });
    expect(ports.provider.fetchChangeRequestMetadata).not.toHaveBeenCalled();
    expect(ports.decisions.persistWithEvent).not.toHaveBeenCalled();
  });

  it("routes drafts when explicitly configured", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: shadow\nrouting:\n  include_draft_pull_requests: true\n"));

    const outcome = await processChangeRequest({ ...job, isDraft: true }, ports);

    expect(outcome).toEqual({ status: "decided", decisionId: "decision-1", mode: "shadow", actionStatus: "not_applied" });
  });

  it.each([
    {
      name: "target branch",
      source: "version: 1\nmode: enforce\nrouting:\n  exclude_target_branches: [main]\n",
      metadata: { author: "@user-c91e46", sourceBranch: "feature/change", targetBranch: "main", currentHeadRevision: "head-sha" },
      reason: "target_branch" as const,
    },
    {
      name: "source branch pattern",
      source: "version: 1\nmode: enforce\nrouting:\n  exclude_source_branch_patterns: [automated-updates/**]\n",
      metadata: { author: "@user-c91e46", sourceBranch: "automated-updates/pkg", targetBranch: "main", currentHeadRevision: "head-sha" },
      reason: "source_branch" as const,
    },
  ])("approves an excluded $name without scoring or selecting reviewers", async ({ source, metadata, reason }) => {
    const ports = buildPorts(effectiveConfiguration(source));
    vi.mocked(ports.provider.fetchChangeRequestMetadata).mockResolvedValueOnce(metadata);

    const outcome = await processChangeRequest(job, ports);

    expect(outcome).toMatchObject({ status: "decided", actionStatus: "succeeded" });
    expect(ports.provider.fetchChangedFiles).not.toHaveBeenCalled();
    expect(ports.provider.fetchCommitMessages).not.toHaveBeenCalled();
    expect(ports.provider.fetchCurrentRevisionApprovals).not.toHaveBeenCalled();
    expect(ports.provider.fetchRequestedReviewers).not.toHaveBeenCalled();
    expect(ports.availability.findActive).not.toHaveBeenCalled();
    expect(ports.reviewerLoad).not.toHaveBeenCalled();
    const [decision, event] = vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]!;
    const branchExclusion = { type: reason, branch: reason === "target_branch" ? "main" : "automated-updates/pkg", matchingRule: reason === "target_branch" ? "main" : "automated-updates/**" };
    expect(decision).toMatchObject({ action: "policy_approval", riskScore: 0, selectedActors: [], effectiveConfigHash: "effective-hash", repositoryConfigRevision: "base-sha", details: { risk: null, branchExclusion, routing: { requestedReviewerCount: 0, selectedReviewers: [], reviewerShortfall: 0 } } });
    expect(event({ decisionId: "decision-1", actionStatus: "pending", actionError: null, actionAppliedAt: null, occurredAt: new Date("2026-08-27T09:59:00Z") })).toMatchObject({ action: "policy_approval", riskScore: 0, selectedActors: [], branchExclusion, effectiveConfigurationHash: "effective-hash" });
    expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({ action: "policy_approval", risk: null, branchExclusion, expectedBranches: { source: metadata.sourceBranch, target: metadata.targetBranch }, expectedBaseRevision: "base-sha", selectedActors: [], actorsToRequest: [] }));
    expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
  });

  it("skips a stale revision before scoring or applying actions", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: enforce\n"));
    vi.mocked(ports.provider.fetchChangeRequestMetadata).mockResolvedValueOnce({
      author: "@user-c91e46",
      sourceBranch: "feature/change",
      targetBranch: "main",
      currentHeadRevision: "new-head",
    });

    const outcome = await processChangeRequest(job, ports);

    expect(outcome).toEqual({ status: "skipped", reason: "stale_revision" });
    expect(ports.provider.fetchChangedFiles).not.toHaveBeenCalled();
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
  });

  it("keeps shadow mode write-free while persisting risk, routing, and provenance", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: shadow
routing:
  high_risk_reviewers: 2
risk:
  paths:
    - pattern: README.md
      weight: 100
      tag: docs
ownership:
  fallback_reviewers: ["@user-a91f5c", "@user-2e7d4b"]
`));

    const outcome = await processChangeRequest(job, ports);

    expect(outcome).toEqual({ status: "decided", decisionId: "decision-1", mode: "shadow", actionStatus: "not_applied" });
    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        riskScore: 100,
        action: "request_human_review",
        selectedActors: ["@user-2e7d4b", "@user-a91f5c"],
        effectiveConfigHash: "effective-hash",
        configSources: { "$.mode": "repository" },
      }),
      expect.any(Function),
    );
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
  });

  it("uses reviewer load when selecting a medium-risk actor", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: shadow
risk:
  paths:
    - pattern: README.md
      weight: 30
      tag: docs
ownership:
  fallback_reviewers: ["@user-a91f5c", "@user-2e7d4b"]
`));
    vi.mocked(ports.reviewerLoad).mockResolvedValueOnce({ "@user-a91f5c": 0, "@user-2e7d4b": 5 });

    await processChangeRequest(job, ports);

    expect(ports.reviewerLoad).toHaveBeenCalledWith({ workspaceId: "ws-a", actors: ["@user-a91f5c", "@user-2e7d4b"] });
    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({ selectedActors: ["@user-a91f5c"] }),
      expect.any(Function),
    );
  });

  it("passes matched owners as the preferred routing tier while retaining fallback capacity", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: shadow
risk:
  paths:
    - pattern: README.md
      weight: 30
      tag: docs
ownership:
  fallback_reviewers: ["@user-a91f5c"]
  rules:
    - paths: [README.md]
      reviewers: ["@user-2e7d4b"]
`));
    vi.mocked(ports.reviewerLoad).mockResolvedValueOnce({ "@user-2e7d4b": 9, "@user-a91f5c": 0 });

    await processChangeRequest(job, ports);

    expect(ports.reviewerLoad).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      actors: ["@user-2e7d4b", "@user-a91f5c"],
    });
    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedActors: ["@user-2e7d4b"],
        details: expect.objectContaining({
          ownership: expect.objectContaining({ preferredReviewers: ["@user-2e7d4b"] }),
          routing: expect.objectContaining({ requestedReviewerCount: 1, reviewerShortfall: 0 }),
        }),
      }),
      expect.any(Function),
    );
  });

  it("filters both routing tiers at one captured instant before loading available actors", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: shadow
risk:
  paths:
    - pattern: README.md
      weight: 30
      tag: docs
ownership:
  fallback_reviewers: ["@USER-Fallback"]
  rules:
    - paths: [README.md]
      reviewers: ["@User-Preferred"]
`));
    const evaluatedAt = new Date("2026-10-01T08:00:00.000Z");
    vi.mocked(ports.clock.now).mockReturnValue(evaluatedAt);
    vi.mocked(ports.availability.findActive).mockResolvedValueOnce([{
      externalActorId: "user-preferred",
      startAt: new Date("2026-10-01T07:00:00.000Z"),
      endAt: new Date("2026-10-01T09:00:00.000Z"),
    }]);

    await processChangeRequest(job, ports);

    expect(ports.clock.now).toHaveBeenCalledOnce();
    expect(ports.availability.findActive).toHaveBeenCalledOnce();
    expect(ports.availability.findActive).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      providerConnectionId: "connection-a",
      actors: ["@user-preferred", "@user-fallback"],
      at: evaluatedAt,
    });
    expect(ports.reviewerLoad).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      actors: ["@user-fallback"],
    });
    const availabilityCallOrder = vi.mocked(ports.availability.findActive).mock.invocationCallOrder[0] as number;
    const reviewerLoadCallOrder = vi.mocked(ports.reviewerLoad).mock.invocationCallOrder[0] as number;
    expect(availabilityCallOrder).toBeLessThan(reviewerLoadCallOrder);
    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedActors: ["@user-fallback"],
        details: expect.objectContaining({
          ownership: expect.objectContaining({
            preferredReviewers: ["@User-Preferred"],
            eligibleReviewers: ["@User-Preferred", "@USER-Fallback"],
          }),
          availability: {
            evaluatedAt: "2026-10-01T08:00:00.000Z",
            excludedReviewers: ["@user-preferred"],
          },
        }),
      }),
      expect.any(Function),
    );
  });

  it("keeps active human approvals out of the requested reviewer cohort", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: enforce
routing:
  high_risk_reviewers: 2
risk:
  paths:
    - pattern: README.md
      weight: 100
      tag: docs
ownership:
  fallback_reviewers: ["@user-a91f5c"]
`));
    vi.mocked(ports.provider.fetchCurrentRevisionApprovals).mockResolvedValueOnce(["@user-4d8a2e", "@user-7c1f9b"]);

    await processChangeRequest(job, ports);

    expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          routing: expect.objectContaining({ requestedReviewerCount: 2, reviewerShortfall: 0 }),
        }),
      }),
      expect.any(Function),
    );
    expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({
      action: "request_human_review",
      selectedActors: [],
      actorsToRequest: [],
    }));
  });

  it("applies enforce actions through a provider-neutral port and durably enqueues policy evaluation", async () => {
    const ports = buildPorts(effectiveConfiguration(`
version: 1
mode: enforce
risk:
  paths:
    - pattern: README.md
      weight: 30
      tag: docs
ownership:
  fallback_reviewers: ["@user-f37a82"]
`));

    const outcome = await processChangeRequest(job, ports);

    expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: "ws-a",
      repository: { provider: "gitlab", externalId: "200", owner: "acme", name: "api" },
      changeRequestId: "7",
      expectedHeadRevision: "head-sha",
    }));
    expect(ports.enqueueReviewPolicy).toHaveBeenCalledWith({
      kind: "evaluate_human_review_policy",
      deliveryId: "routing-policy:delivery-1",
      workspaceId: "ws-a",
      providerConnectionId: "connection-a",
      changeRequest: {
        repository: job.changeRequest.repository,
        externalId: "7",
        number: 7,
      },
    });
    expect(ports.decisions.markActionSucceeded).toHaveBeenCalledWith("decision-1", new Date("2026-08-27T10:00:00.000Z"));
    expect(outcome).toEqual({ status: "decided", decisionId: "decision-1", mode: "enforce", actionStatus: "succeeded" });
  });

  it("does not reapply or re-enqueue an already succeeded decision", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: enforce\n"));
    vi.mocked(ports.decisions.persistWithEvent).mockResolvedValueOnce({
      decisionId: "decision-1",
      actionStatus: "succeeded",
      actionError: null,
      actionAppliedAt: new Date("2026-08-27T09:00:00.000Z"),
    });

    const outcome = await processChangeRequest(job, ports);

    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: "decided", decisionId: "decision-1", mode: "enforce", actionStatus: "succeeded" });
  });

  it("marks an action failure with the injected clock and rethrows", async () => {
    const ports = buildPorts(effectiveConfiguration("version: 1\nmode: enforce\n"));
    vi.mocked(ports.provider.applyActions).mockRejectedValueOnce(new Error("provider denied action"));

    await expect(processChangeRequest(job, ports)).rejects.toThrow("provider denied action");

    expect(ports.decisions.markActionFailed).toHaveBeenCalledWith(
      "decision-1",
      "provider denied action",
      new Date("2026-08-27T10:00:00.000Z"),
    );
    expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
  });
});

describe("tracked backlog routing", () => {
  it("replays completed results before configuration or any provider I/O", async () => {
    const ports = buildPorts();
    ports.decisions.findCompleted = vi.fn(async () => ({ decisionId: "original", mode: "enforce", actionStatus: "succeeded" }));
    await expect(processChangeRequest(job, ports)).resolves.toEqual({ status: "decided", decisionId: "original", mode: "enforce", actionStatus: "succeeded" });
    expect(ports.resolveConfiguration).not.toHaveBeenCalled();
    expect(ports.reviewerLoad).not.toHaveBeenCalled();
    expect(ports.decisions.persistWithEvent).not.toHaveBeenCalled();
  });
  it("uses complete pending loads and records their provenance in shadow", async () => {
    const ports = buildPorts(effectiveConfiguration('version: 1\nmode: shadow\nrouting:\n  high_risk_reviewers: 1\nrisk:\n  paths:\n    - pattern: "**"\n      weight: 60\n      tag: code\nownership:\n  fallback_reviewers: ["@fallback"]\n  rules:\n    - paths: ["**"]\n      reviewers: ["@busy", "@idle"]\n'));
    vi.mocked(ports.provider.fetchChangedFiles).mockResolvedValue([{ path: "src/code.ts", additions: 100, deletions: 100 }]);
    const observation = { status: "complete", source: "tracked_github_pending", observedAt: "2026-08-27T10:00:00.000Z", trackedSince: "2026-05-29T10:00:00.000Z", loads: { "@busy": 5, "@idle": 1 }, reason: null } as const;
    ports.reviewerBacklog = vi.fn(async () => observation);
    ports.resolveTrackedPullRequest = async () => ({ repositoryRecordId: "record", repository: job.changeRequest.repository, providerConnectionId: job.providerConnectionId, changeRequestId: "7", changeRequestNumber: 7 });
    await processChangeRequest(job, ports);
    const decision = vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]![0];
    expect(decision.selectedActors).toEqual(["@idle"]);
    expect(decision.details).toMatchObject({ routing: { loadObservation: observation } });
    expect(ports.reviewerLoad).not.toHaveBeenCalled();
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.reviewerBacklog).toHaveBeenCalledWith(expect.objectContaining({ exclude: expect.objectContaining({ repository: job.changeRequest.repository, changeRequestId: "7", changeRequestNumber: 7 }) }));
  });
  it("records whole-vector fallback without inventing measurements or changing stable selection", async () => {
    const configuration = effectiveConfiguration('version: 1\nmode: shadow\nrisk:\n  paths:\n    - pattern: README.md\n      weight: 40\n      tag: docs\nownership:\n  fallback_reviewers: ["@busy", "@idle"]\n');
    const legacy = buildPorts(configuration);
    await processChangeRequest(job, legacy);
    const ports = buildPorts(configuration);
    ports.resolveTrackedPullRequest = async () => ({ repositoryRecordId: "record", repository: job.changeRequest.repository, providerConnectionId: job.providerConnectionId, changeRequestId: "7", changeRequestNumber: 7 });
    const observation = { status: "fallback", source: "tracked_github_pending", observedAt: null, trackedSince: "2026-05-29T10:00:00.000Z", loads: {}, reason: "timeout" } as const;
    ports.reviewerBacklog = vi.fn(async () => observation);
    await processChangeRequest(job, ports);
    const decision = vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]![0];
    expect(decision.selectedActors).toEqual(vi.mocked(legacy.decisions.persistWithEvent).mock.calls[0]![0].selectedActors);
    expect(decision.details).toMatchObject({ routing: { loadObservation: observation } });
    expect(vi.mocked(legacy.decisions.persistWithEvent).mock.calls[0]![0].details).not.toHaveProperty("routing.loadObservation");
  });
  it("skips optional backlog for low risk no-human routing", async () => {
    const ports = buildPorts();
    ports.reviewerBacklog = vi.fn();
    await processChangeRequest(job, ports);
    expect(ports.reviewerBacklog).not.toHaveBeenCalled();
  });
});

it("routes an author-adjusted medium-risk decision in shadow mode", async () => {
  const ports = buildPorts(effectiveConfiguration(`
mode: shadow
risk:
  authors:
    - { authors: ["@user-c91e46"], weight: 30, tag: review }
  ai_authorship: { enabled: false }
ownership:
  fallback_reviewers: ["@reviewer-a", "@reviewer-b"]
`));
  vi.mocked(ports.provider.fetchChangedFiles).mockResolvedValueOnce([{ path: "src/change.ts", additions: 1, deletions: 0 }]);
  await processChangeRequest(job, ports);
  expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(expect.objectContaining({
    riskScore: 35, action: "request_human_review",
    selectedActors: expect.arrayContaining([expect.any(String)]),
    details: expect.objectContaining({ risk: expect.objectContaining({ tier: "medium", components: expect.arrayContaining([
      expect.objectContaining({ reason: "author_rule:review", score: 30 }),
    ]) }) }),
  }), expect.any(Function));
  expect(ports.provider.applyActions).not.toHaveBeenCalled();
});

it.each([
  { mode: "shadow", weight: 70, score: 75, count: 2 },
  { mode: "enforce", weight: 30, score: 35, count: 1 },
] as const)("uses the existing reviewer policy for $mode author risk", async ({ mode, weight, score, count }) => {
  const ports = buildPorts(effectiveConfiguration(`
mode: ${mode}
routing: { high_risk_reviewers: 2 }
risk:
  authors:
    - { authors: ["@user-c91e46"], weight: ${weight}, tag: review }
  ai_authorship: { enabled: false }
ownership:
  fallback_reviewers: ["@reviewer-a", "@reviewer-b"]
`));
  vi.mocked(ports.provider.fetchChangedFiles).mockResolvedValueOnce([{ path: "src/change.ts", additions: 1, deletions: 0 }]);
  await processChangeRequest(job, ports);
  const decision = vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]![0];
  expect(decision.riskScore).toBe(score);
  expect(decision.action).toBe("request_human_review");
  expect(decision.selectedActors).toHaveLength(count);
  if (mode === "shadow") {
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
  } else {
    expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({ risk: expect.objectContaining({ score, tier: "medium" }) }));
    expect(ports.enqueueReviewPolicy).toHaveBeenCalledOnce();
  }
});


describe("branch exclusion safeguards", () => {
  const source = "mode: enforce\nrouting:\n  exclude_target_branches: [main]\n  exclude_source_branch_patterns: [feature/**]\n";
  it("records target first when both exclusions match, and keeps shadow write-free", async () => {
    const ports = buildPorts(effectiveConfiguration(source.replace("enforce", "shadow")));
    ports.reviewerBacklog = vi.fn();
    await expect(processChangeRequest(job, ports)).resolves.toMatchObject({ status: "decided", actionStatus: "not_applied" });
    expect(vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]![0].details).toMatchObject({ branchExclusion: { type: "target_branch", branch: "main", matchingRule: "main" } });
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.reviewerBacklog).not.toHaveBeenCalled();
  });
  it.each([
    { source: "mode: enforce\nrouting: { exclude_target_branches: [ma*] }\n" },
    { source: "mode: enforce\nrouting: { exclude_source_branch_patterns: [other/**] }\n" },
  ])("scores nonmatching rules with the existing exact target and source glob semantics: $source", async ({ source }) => {
    const ports = buildPorts(effectiveConfiguration(source));
    await processChangeRequest(job, ports);
    expect(ports.provider.fetchChangedFiles).toHaveBeenCalledOnce();
    expect(vi.mocked(ports.decisions.persistWithEvent).mock.calls[0]![0].details).not.toHaveProperty("branchExclusion");
  });
  it.each(["draft", "stale", "invalid"])("checks %s before branch approval", async guard => {
    const ports = buildPorts(effectiveConfiguration(guard === "invalid" ? source + "mode: invalid\n" : source));
    if (guard === "stale") vi.mocked(ports.provider.fetchChangeRequestMetadata).mockResolvedValueOnce({ author: "author", sourceBranch: "feature/change", targetBranch: "main", currentHeadRevision: "changed" });
    const outcome = await processChangeRequest({ ...job, isDraft: guard === "draft" }, ports);
    expect(outcome.status).toBe(guard === "invalid" ? "configuration_failure" : "skipped");
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
    expect(ports.provider.fetchChangedFiles).not.toHaveBeenCalled();
  });
  it("records failure and retries an excluded decision with the same approval identity", async () => {
    const ports = buildPorts(effectiveConfiguration(source));
    vi.mocked(ports.provider.applyActions).mockRejectedValueOnce(new Error("temporary failure"));
    await expect(processChangeRequest(job, ports)).rejects.toThrow("temporary failure");
    expect(ports.decisions.markActionFailed).toHaveBeenCalledWith("decision-1", "temporary failure", expect.any(Date));
    await expect(processChangeRequest(job, ports)).resolves.toMatchObject({ actionStatus: "succeeded" });
    expect(vi.mocked(ports.provider.applyActions).mock.calls.map(([action]) => action.decisionId)).toEqual(["decision-1", "decision-1"]);
    expect(ports.decisions.markActionSucceeded).toHaveBeenCalledOnce();
  });
  it("does not reapply an already successful exclusion approval", async () => {
    const ports = buildPorts(effectiveConfiguration(source));
    vi.mocked(ports.decisions.persistWithEvent).mockResolvedValueOnce({ decisionId: "decision-1", actionStatus: "succeeded", actionError: null, actionAppliedAt: new Date() });
    await processChangeRequest(job, ports);
    expect(ports.provider.applyActions).not.toHaveBeenCalled();
  });
});

 it.each(["missing ownership", "unmatched paths", "author exclusion", "absence", "already approved"])("queues policy evaluation for an empty pool from %s", async (reason) => {
  const ownership = reason === "missing ownership" ? "" : reason === "unmatched paths" ? 'ownership:\n  rules:\n    - paths: ["src/**"]\n      reviewers: ["@someone"]' : 'ownership:\n  fallback_reviewers: ["@user-c91e46"]';
  const ports = buildPorts(effectiveConfiguration(`version: 1
mode: enforce
routing: { high_risk_reviewers: 2 }
risk:
  paths:
    - pattern: README.md
      weight: 100
      tag: docs
${ownership}
`));
  if (reason === "absence") {
    vi.mocked(ports.provider.fetchChangeRequestMetadata).mockResolvedValueOnce({ author: "@another", sourceBranch: "feature/change", targetBranch: "main", currentHeadRevision: "head-sha" });
    vi.mocked(ports.availability.findActive).mockResolvedValueOnce([{ externalActorId: "user-c91e46", startAt: new Date("2026-08-26"), endAt: new Date("2026-08-28") }]);
  }
  if (reason === "already approved") {
    vi.mocked(ports.provider.fetchChangeRequestMetadata).mockResolvedValueOnce({ author: "@another", sourceBranch: "feature/change", targetBranch: "main", currentHeadRevision: "head-sha" });
    vi.mocked(ports.provider.fetchCurrentRevisionApprovals).mockResolvedValueOnce(["@user-c91e46"]);
  }
  await processChangeRequest(job, ports);
  expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({ action: "no_eligible_reviewer", requiredApprovalCount: 2, reviewerShortfall: reason === "already approved" ? 1 : 2 }));
  expect(ports.enqueueReviewPolicy).toHaveBeenCalledOnce();
 });

it("retains only available configured pending requests while counting absent external approvals", async () => {
  const ports = buildPorts(effectiveConfiguration(`version: 1
mode: enforce
routing: { high_risk_reviewers: 2 }
risk:
  paths: [{ pattern: README.md, weight: 100, tag: docs }]
ownership:
  fallback_reviewers: ["@alice", "@bob"]
`));
  vi.mocked(ports.provider.fetchCurrentRevisionApprovals).mockResolvedValue(["EXTERNAL", "@external"]);
  vi.mocked(ports.provider.fetchRequestedReviewers).mockResolvedValue(["@Alice", "ALICE", "@bob", "@unknown", "@user-c91e46"]);
  vi.mocked(ports.availability.findActive).mockResolvedValue([{ externalActorId: "alice", startAt: new Date("2026-08-26"), endAt: new Date("2026-08-28") }]);
  await processChangeRequest(job, ports);
  expect(ports.provider.applyActions).toHaveBeenCalledWith(expect.objectContaining({ selectedActors: ["@bob"], actorsToRequest: [], requiredApprovalCount: 2, reviewerShortfall: 0 }));
  expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(expect.objectContaining({
    selectedActors: ["@bob"], details: expect.objectContaining({ existingApprovedReviewers: ["@external"], existingRequestedReviewers: ["@alice", "@bob", "@unknown", "@user-c91e46"] }),
  }), expect.any(Function));
});
it("does not persist a decision when the pending request read fails", async () => {
  const ports = buildPorts(effectiveConfiguration('version: 1\nrisk:\n  paths: [{ pattern: README.md, weight: 100, tag: docs }]\n'));
  vi.mocked(ports.provider.fetchRequestedReviewers).mockRejectedValue(new Error("request state unavailable"));
  await expect(processChangeRequest(job, ports)).rejects.toThrow("request state unavailable");
  expect(ports.decisions.persistWithEvent).not.toHaveBeenCalled();
});

it("records a retained pending cohort in shadow mode without applying provider actions", async () => {
  const ports = buildPorts(effectiveConfiguration(`version: 1
mode: shadow
risk:
  paths: [{ pattern: README.md, weight: 30, tag: docs }]
ownership:
  fallback_reviewers: ["@alice"]
`));
  vi.mocked(ports.provider.fetchRequestedReviewers).mockResolvedValue(["@alice"]);
  await processChangeRequest(job, ports);
  expect(ports.decisions.persistWithEvent).toHaveBeenCalledWith(expect.objectContaining({ selectedActors: ["@alice"], details: expect.objectContaining({ routing: expect.objectContaining({ reviewersToRequest: [] }) }) }), expect.any(Function));
  expect(ports.provider.applyActions).not.toHaveBeenCalled();
});

it.each([false, true])("retries the same routing identity without rewriting its event (new approvals: %s)", async newApprovals => {
  const ports = buildPorts(effectiveConfiguration(`version: 1
mode: enforce
routing: { high_risk_reviewers: 2 }
risk:
  paths: [{ pattern: README.md, weight: 100, tag: docs }]
ownership:
  rules: [{ paths: [README.md], reviewers: ["@z-owner"] }]
  fallback_reviewers: ["@a-fallback"]
`));
  let pending: string[] = [];
  let originalEvent: unknown;
  let intent: import("../src/routing").UnfinishedRoutingIntent | null = null;
  ports.decisions.findUnfinished = vi.fn(async () => intent);
  let originalCohort: string[] | undefined;
  const persisted = { decisionId: "decision-retry", actionStatus: "pending" as const, actionError: null, actionAppliedAt: null, occurredAt: new Date("2026-08-27T09:59:00Z") };
  ports.decisions.persistWithEvent = vi.fn(async (decision, event) => {
    const nextEvent = event(persisted);
    if (originalEvent !== undefined) {
      // The durable outbox requires exact equality on replay, including cohort order.
      expect(nextEvent).toEqual(originalEvent);
      expect(decision.selectedActors).toEqual(originalCohort);
    } else {
      originalEvent = nextEvent;
      originalCohort = decision.selectedActors;
      const details = decision.details as { risk: import("@triagepilot/core").RiskScoringResult };
      intent = { persisted, mode: "enforce", action: "request_human_review", risk: details.risk, selectedActors: decision.selectedActors ?? [], requiredApprovalCount: 2 };
    }
    return persisted;
  });
  ports.provider.fetchRequestedReviewers = vi.fn(async () => pending);
  ports.provider.applyActions = vi.fn(async action => { pending.push(...action.actorsToRequest); });
  vi.mocked(ports.enqueueReviewPolicy).mockRejectedValueOnce(new Error("enqueue failed"));
  await expect(processChangeRequest(job, ports)).rejects.toThrow("enqueue failed");
  if (newApprovals) vi.mocked(ports.provider.fetchCurrentRevisionApprovals).mockResolvedValue(["@external-one", "@external-two"]);
  await expect(processChangeRequest(job, ports)).resolves.toMatchObject({ actionStatus: "succeeded" });
  expect(ports.decisions.persistWithEvent).toHaveBeenCalledOnce();
  expect(vi.mocked(ports.provider.applyActions).mock.calls.map(([action]) => action.actorsToRequest)).toEqual([["@z-owner", "@a-fallback"], []]);
});

it.each(["pending", "failed"] as const)("preserves an unfinished %s enforce intent under current shadow configuration", async actionStatus => {
  const ports = buildPorts(effectiveConfiguration(`version: 1
mode: shadow
risk:
  paths: [{ pattern: README.md, weight: 100, tag: docs }]
`));
  ports.decisions.findUnfinished = vi.fn(async () => ({
    persisted: { decisionId: "unfinished", actionStatus, actionError: null, actionAppliedAt: null },
    mode: "enforce", action: "request_human_review", requiredApprovalCount: 2,
    risk: { classifierVersion: "risk-v3", tier: "high", score: 100, components: [] }, selectedActors: ["@alice"],
  }));
  await expect(processChangeRequest(job, ports)).resolves.toEqual({
    status: "decided", decisionId: "unfinished", mode: "shadow", actionStatus,
  });
  expect(ports.decisions.findUnfinished).toHaveBeenCalledOnce();
  expect(ports.decisions.persistWithEvent).not.toHaveBeenCalled();
  expect(ports.decisions.markActionSucceeded).not.toHaveBeenCalled();
  expect(ports.decisions.markActionFailed).not.toHaveBeenCalled();
  expect(ports.provider.applyActions).not.toHaveBeenCalled();
  expect(ports.enqueueReviewPolicy).not.toHaveBeenCalled();
});

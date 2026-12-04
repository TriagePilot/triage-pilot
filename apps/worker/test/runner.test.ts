import { describe, expect, it, vi } from "vitest";
import { DEFAULT_RISK_SIZE_SCORING } from "@triagepilot/contracts";
import type { JobRecord, JobTransitionResult } from "@triagepilot/db";

import { PermanentJobError, StaleJobLeaseError, TransientJobError } from "../src/errors";
import { runWorkerOnce } from "../src/runner";
import { processRoutingJob, type RoutingJobServices } from "../src/processor";
import type { HumanReviewPolicyServices } from "../src/review-policy-processor";
import { parseReviewerMutationIntentId, type ReviewerAvailabilityPorts } from "@triagepilot/application";

const routingJobPayload = {
  kind: "process_change_request" as const,
  deliveryId: "delivery-1",
  eventName: "change_request.opened",
  workspaceId: "ws_local",
  providerConnectionId: "99",
  changeRequest: {
    repository: { provider: "github" as const, externalId: "101", owner: "acme", name: "api" },
    externalId: "7",
    number: 7,
    baseRevision: "trusted-base",
    headRevision: "abc123",
  },
  isDraft: false,
  routingKey: "routing:ws_local:github:101:7:trusted-base:abc123",
};

function effectiveConfiguration(mode: "shadow" | "enforce") {
  return {
    ok: true as const,
    config: {
      version: 1 as const,
      mode,
      routing: {
        highRiskReviewers: 2 as const,
        excludeTargetBranches: [],
        excludeSourceBranchPatterns: [],
        includeDraftPullRequests: false,
      },
      risk: {
        size: { highChangedFiles: 100, highChangedLines: 5000, ...DEFAULT_RISK_SIZE_SCORING },
        thresholds: { low: 25, high: 70 },
        paths: [],
        suppressors: [],
        authors: [],
        aiAuthorship: { enabled: false, modifier: 0 },
      },
      ownership: { rules: [], fallbackReviewers: [] },
    },
    diagnostics: [] as [],
    provenance: {
      organizationVersion: null,
      repositoryPath: null,
      repositoryRevision: null,
      inheritanceMode: "defaults" as const,
      effectiveHash: "effective-hash",
      sources: {},
    },
  };
}

const jobScope = {
  workspaceId: "ws_local",
  provider: "github" as const,
  providerConnectionId: "123",
};

const jobRecord: JobRecord = {
  id: "job-1",
  ...jobScope,
  externalInstallationId: "123",
  externalRepositoryId: "456",
  kind: "process_pull_request",
  status: "queued",
  payload: routingJobPayload,
  idempotencyKey: "routing:delivery-1",
  attemptCount: 1,
  maxAttempts: 5,
  runAt: new Date("2026-08-18T10:00:00.000Z"),
  lockedAt: new Date("2026-08-18T10:00:00.000Z"),
  lockedBy: "worker-1",
  lastError: null,
};
const jobLease = {
  ...jobScope,
  jobId: "job-1",
  lockedBy: "worker-1",
  lockedAt: jobRecord.lockedAt!,
  attemptCount: 1,
  maxAttempts: 5,
};
const policyJobPayload = {
  kind: "evaluate_human_review_policy" as const,
  deliveryId: "review-delivery-1",
  workspaceId: "ws_local",
  providerConnectionId: "123",
  changeRequest: {
    repository: { provider: "github" as const, externalId: "456", owner: "acme", name: "app" },
    externalId: "7",
    number: 7,
  },
};

function buildQueueWithJob() {
  return {
    enqueue: vi.fn(),
    claimNext: vi.fn(async (): Promise<JobRecord> => ({ ...jobRecord, status: "running" })),
    markSucceeded: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
    markFailed: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
    exhaustReviewerAbsenceActivation: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
  };
}

describe("runWorkerOnce", () => {
  it("dispatches an activation from claimed scope before building availability services", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue(activationJob({
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "stored-workspace",
        providerConnectionId: "stored-connection",
        absenceId: "absence-1",
        absenceRevision: 3,
      },
    }));
    const services = {} as ReviewerAvailabilityPorts;
    const order: string[] = [];
    const buildReviewerAvailabilityServices = vi.fn(() => {
      order.push("build");
      return services;
    });
    const processReviewerAbsenceActivationJob = vi.fn(async () => {
      order.push("process");
      return null;
    });

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob,
      buildReviewerAvailabilityServices,
    });

    expect(buildReviewerAvailabilityServices).toHaveBeenCalledWith(
      {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        provider: "github",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
      },
      jobLease,
    );
    expect(processReviewerAbsenceActivationJob).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws_local", providerConnectionId: "123" }),
      services,
    );
    expect(order).toEqual(["build", "process"]);
    expect(queue.markSucceeded).toHaveBeenCalledWith(jobLease, expect.any(Date));
  });

  it("rejects malformed activation scope before composing availability services", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue(activationJob({
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: " ",
        absenceRevision: 0,
      },
    }));
    const buildReviewerAvailabilityServices = vi.fn(() => ({} as ReviewerAvailabilityPorts));

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => null),
      buildReviewerAvailabilityServices,
    });

    expect(buildReviewerAvailabilityServices).not.toHaveBeenCalled();
    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      jobLease,
      "reviewer absence activation job payload is malformed",
      expect.any(Date),
    );
  });

  it("validates and rehydrates finalizer recovery before finalizer-only dispatch", async () => {
    const queue = buildQueueWithJob();
    const recovery = serializedRecovery("run_finalizer");
    queue.claimNext.mockResolvedValue(activationJob({
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: recovery,
      },
    }));
    const services = {} as ReviewerAvailabilityPorts;
    const recoverReviewerReplacementFinalizer = vi.fn(async () => null);
    const processReviewerAbsenceActivationJob = vi.fn(async () => null);

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob,
      recoverReviewerReplacementFinalizer,
      buildReviewerAvailabilityServices: vi.fn(() => services),
    });

    expect(recoverReviewerReplacementFinalizer).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "run_finalizer",
        provider: "github",
        unavailableActorId: "@user-a62c84",
        mutationIntentId: "intent-1",
        persistence: null,
      }),
      services,
    );
    expect(processReviewerAbsenceActivationJob).toHaveBeenCalledWith(
      expect.objectContaining({ absenceId: "absence-1", absenceRevision: 3 }),
      services,
    );
    expect(queue.markSucceeded).toHaveBeenCalledOnce();
  });

  it("continues the same claim after recovering A and preserves the bound when B needs recovery", async () => {
    const queue = buildQueueWithJob();
    const recoveryA = serializedRecovery("run_finalizer");
    const recoveryB = { ...serializedRecovery("run_finalizer"), replacementId: "replacement-2" };
    queue.claimNext.mockResolvedValue(activationJob({
      attemptCount: 2,
      maxAttempts: 4,
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: recoveryA,
      },
    }));

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      recoverReviewerReplacementFinalizer: vi.fn(async () => null),
      processReviewerAbsenceActivationJob: vi.fn(async () => recoveryB as never),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    expect(queue.markSucceeded).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenCalledWith(
      { ...jobLease, attemptCount: 2, maxAttempts: 4 },
      "database unavailable",
      expect.any(Date),
      {
        retryable: true,
        recovery: {
          payload: expect.objectContaining({ reviewerReplacementFinalizerRecovery: recoveryB }),
          maxAttempts: 4,
        },
      },
    );
  });

  it("atomically exhausts B rather than recovered A when B throws on the final bounded claim", async () => {
    const queue = buildQueueWithJob();
    const recoveryA = serializedRecovery("run_finalizer");
    queue.claimNext.mockResolvedValue(activationJob({
      attemptCount: 4,
      maxAttempts: 4,
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: recoveryA,
      },
    }));

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      recoverReviewerReplacementFinalizer: vi.fn(async () => null),
      processReviewerAbsenceActivationJob: vi.fn(async () => {
        throw new TransientJobError("candidate B persistence unavailable");
      }),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      { ...jobLease, attemptCount: 4, maxAttempts: 4 },
      "candidate B persistence unavailable",
      expect.any(Date),
    );
    expect(queue.markFailed).not.toHaveBeenCalled();
  });

  it("atomically exhausts the returned B recovery on the final bounded claim", async () => {
    const queue = buildQueueWithJob();
    const recoveryA = serializedRecovery("run_finalizer");
    const recoveryB = { ...serializedRecovery("persist_replacement"), mutationIntentId: "intent-b" };
    queue.claimNext.mockResolvedValue(activationJob({
      attemptCount: 4,
      maxAttempts: 4,
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: recoveryA,
      },
    }));

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      recoverReviewerReplacementFinalizer: vi.fn(async () => null),
      processReviewerAbsenceActivationJob: vi.fn(async () => recoveryB as never),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      { ...jobLease, attemptCount: 4, maxAttempts: 4 },
      "database unavailable",
      expect.any(Date),
    );
    expect(queue.markFailed).not.toHaveBeenCalled();
  });

  it("rejects incomplete provider-effect recovery before service or credential composition", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue(activationJob({
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: {
          ...serializedRecovery("run_finalizer"),
          mutationIntentId: " ",
        },
      },
    }));
    const buildReviewerAvailabilityServices = vi.fn(() => ({} as ReviewerAvailabilityPorts));

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => null),
      recoverReviewerReplacementFinalizer: vi.fn(async () => null),
      buildReviewerAvailabilityServices,
    });

    expect(buildReviewerAvailabilityServices).not.toHaveBeenCalled();
    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      jobLease,
      expect.stringContaining("recovery payload is malformed"),
      expect.any(Date),
    );
  });

  it("queues bounded recovery instead of repeating provider effects", async () => {
    const queue = buildQueueWithJob();
    const claimed = activationJob({ attemptCount: 1, maxAttempts: 5 });
    queue.claimNext.mockResolvedValue(claimed);
    const recovery = serializedRecovery("persist_replacement", true);
    (recovery.persistence as Record<string, unknown>).selectionContext = {
      status: "complete", source: "tracked_github_pending",
      observedAt: "2026-09-01T11:59:00.000Z", trackedSince: "2026-06-03T11:59:00.000Z",
      loads: { "@user-b71d93": 4 }, reason: null,
    };

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => recovery as never),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "database unavailable",
      expect.any(Date),
      {
        retryable: true,
        recovery: {
          payload: expect.objectContaining({ reviewerReplacementFinalizerRecovery: recovery }),
          maxAttempts: 4,
        },
      },
    );
  });

  it("stops a permanently classified finalizer recovery immediately", async () => {
    const queue = buildQueueWithJob();
    const recovery = { ...serializedRecovery("run_finalizer"), retryable: false };
    queue.claimNext.mockResolvedValue(activationJob({
      attemptCount: 2,
      maxAttempts: 4,
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: serializedRecovery("run_finalizer"),
      },
    }));
    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => null),
      recoverReviewerReplacementFinalizer: vi.fn(async () => recovery as never),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      { ...jobLease, attemptCount: 2, maxAttempts: 4 },
      "database unavailable",
      expect.any(Date),
    );
  });

  it("persists exhausted reviewer finalizer visibility and fails the claimed job", async () => {
    const queue = buildQueueWithJob();
    const recovery = serializedRecovery("run_finalizer");
    queue.claimNext.mockResolvedValue(activationJob({
      attemptCount: 5,
      maxAttempts: 5,
      payload: {
        kind: "activate_reviewer_absence",
        workspaceId: "ws_local",
        providerConnectionId: "123",
        absenceId: "absence-1",
        absenceRevision: 3,
        reviewerReplacementFinalizerRecovery: recovery,
      },
    }));
    const services = {} as ReviewerAvailabilityPorts;
    const nextRecovery = { ...recovery, lastError: "finalizer still unavailable" } as never;
    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => null),
      recoverReviewerReplacementFinalizer: vi.fn(async () => nextRecovery),
      buildReviewerAvailabilityServices: vi.fn(() => services),
    });

    expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
      { ...jobLease, attemptCount: 5 },
      "finalizer still unavailable",
      expect.any(Date),
    );
  });

  it.each([
    [503, true],
    [403, false],
  ])("classifies activation provider status %i with retryable=%s", async (status, retryable) => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue(activationJob());

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-09-01T12:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processReviewerAbsenceActivationJob: vi.fn(async () => {
        throw Object.assign(new Error("activation provider failed"), { status });
      }),
      buildReviewerAvailabilityServices: vi.fn(() => ({} as ReviewerAvailabilityPorts)),
    });

    if (retryable) {
      expect(queue.markFailed).toHaveBeenCalledWith(
        jobLease,
        "activation provider failed",
        expect.any(Date),
        { retryable: true },
      );
    } else {
      expect(queue.exhaustReviewerAbsenceActivation).toHaveBeenCalledWith(
        jobLease,
        "activation provider failed",
        expect.any(Date),
      );
    }
  });

  it("claims a queued PR job, processes it, and marks it succeeded", async () => {
    const processRoutingJob = vi.fn(async () => {});
    const queue = {
      enqueue: vi.fn(),
      claimNext: vi.fn(async (): Promise<JobRecord> => ({
        id: "job-1",
        ...jobScope,
        externalInstallationId: "123",
        externalRepositoryId: "456",
        kind: "process_pull_request",
        status: "running",
        payload: {
          ...routingJobPayload,
          providerConnectionId: "123",
          changeRequest: {
            ...routingJobPayload.changeRequest,
            repository: {
              ...routingJobPayload.changeRequest.repository,
              externalId: "456",
              name: "app",
            },
            headRevision: "abc",
          },
          routingKey: "routing:ws_local:github:456:7:trusted-base:abc",
        },
        idempotencyKey: "routing:delivery-1",
        attemptCount: 1,
        maxAttempts: 5,
        runAt: new Date("2026-07-07T12:00:00.000Z"),
        lockedAt: new Date("2026-07-07T12:00:00.000Z"),
        lockedBy: "worker-1",
        lastError: null,
      })),
      markSucceeded: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
      markFailed: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
      exhaustReviewerAbsenceActivation: vi.fn(async (): Promise<JobTransitionResult> => ({ updated: true })),
    };

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-07-07T12:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(processRoutingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "process_change_request",
        deliveryId: "delivery-1",
        changeRequest: expect.objectContaining({
          baseRevision: "trusted-base",
          headRevision: "abc",
        }),
      }),
      {},
    );
    expect(queue.markSucceeded).toHaveBeenCalledWith(
      { ...jobScope, jobId: "job-1", lockedBy: "worker-1", lockedAt: expect.any(Date), attemptCount: 1, maxAttempts: 5 },
      expect.any(Date),
    );
    expect(queue.markFailed).not.toHaveBeenCalled();
  });

  it("uses the claimed provider instead of the stored routing payload provider", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      provider: "gitlab",
      status: "running",
      payload: {
        ...routingJobPayload,
        workspaceId: "stored-payload-workspace",
        providerConnectionId: 99,
      },
    });
    const processRoutingJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(processRoutingJob).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_local",
        providerConnectionId: "123",
        changeRequest: expect.objectContaining({
          repository: expect.objectContaining({ provider: "gitlab" }),
        }),
      }),
      {},
    );
  });

  it("dispatches a valid human-review policy job and marks it succeeded", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      kind: "evaluate_human_review_policy",
      status: "running",
      payload: policyJobPayload,
    });
    const policyServices = {} as HumanReviewPolicyServices;
    const processHumanReviewPolicyJob = vi.fn(async () => {});
    const buildHumanReviewPolicyServices = vi.fn(() => policyServices);
    const processRoutingJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
      processHumanReviewPolicyJob,
      buildHumanReviewPolicyServices,
    });

    expect(processHumanReviewPolicyJob).toHaveBeenCalledWith(
      { ...policyJobPayload, externalInstallationId: "123", externalRepositoryId: "456" },
      policyServices,
    );
    expect(buildHumanReviewPolicyServices).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "evaluate_human_review_policy",
        providerConnectionId: "123",
        changeRequest: expect.objectContaining({ number: 7 }),
      }),
    );
    expect(processRoutingJob).not.toHaveBeenCalled();
    expect(queue.markSucceeded).toHaveBeenCalledWith(jobLease, expect.any(Date));
    expect(queue.markFailed).not.toHaveBeenCalled();
  });

  it("uses the claimed provider instead of the stored review payload provider", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      provider: "gitlab",
      kind: "evaluate_human_review_policy",
      status: "running",
      payload: policyJobPayload,
    });
    const processHumanReviewPolicyJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processHumanReviewPolicyJob,
      buildHumanReviewPolicyServices: vi.fn(() => ({}) as never),
    });

    expect(processHumanReviewPolicyJob).toHaveBeenCalledWith(
      expect.objectContaining({
        changeRequest: expect.objectContaining({
          repository: expect.objectContaining({ provider: "gitlab" }),
        }),
      }),
      {},
    );
  });

  it.each([
    {
      name: "permanent",
      error: new PermanentJobError("GitHub permission denied"),
      attemptCount: 1,
      maxAttempts: 5,
      summary: "TriagePilot human-review policy evaluation failed: GitHub permission denied",
    },
    {
      name: "exhausted transient",
      error: new TransientJobError("GitHub unavailable"),
      attemptCount: 5,
      maxAttempts: 5,
      summary: "TriagePilot human-review policy evaluation failed after 5 attempts: GitHub unavailable",
    },
  ])("finalizes an existing policy check after a $name evaluation failure", async (failure) => {
    const queue = buildQueueWithJob();
    const recovery = { jobError: failure.error.message, summary: failure.summary, decisionId: "decision-1" };
    queue.claimNext
      .mockResolvedValueOnce({
        ...jobRecord,
        kind: "evaluate_human_review_policy",
        status: "running",
        payload: policyJobPayload,
        attemptCount: failure.attemptCount,
        maxAttempts: failure.maxAttempts,
      })
      .mockResolvedValueOnce({
        ...jobRecord,
        kind: "evaluate_human_review_policy",
        status: "running",
        payload: { ...policyJobPayload, policyCheckFailureRecovery: recovery },
        attemptCount: failure.attemptCount + 1,
        maxAttempts: failure.attemptCount + 3,
      });
    const failPolicyCheck = vi.fn(async () => {});
    const policyServices = {
      failPolicyCheck,
      policyCheckFailureDecisionId: () => "decision-1",
    } as unknown as HumanReviewPolicyServices;
    const processHumanReviewPolicyJob = vi.fn(async () => {
      throw failure.error;
    });
    const processRoutingJob = vi.fn(async () => {});
    const input = {
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
      processHumanReviewPolicyJob,
      buildHumanReviewPolicyServices: vi.fn(() => policyServices),
    };

    await runWorkerOnce(input);

    expect(queue.markFailed).toHaveBeenNthCalledWith(
      1,
      {
        ...jobScope,
        jobId: "job-1",
        lockedBy: "worker-1",
        lockedAt: expect.any(Date),
        attemptCount: failure.attemptCount,
        maxAttempts: failure.maxAttempts,
      },
      failure.error.message,
      expect.any(Date),
      {
        retryable: true,
        recovery: {
          payload: { ...policyJobPayload, policyCheckFailureRecovery: recovery },
          maxAttempts: failure.attemptCount + 3,
        },
      },
    );

    await runWorkerOnce(input);

    expect(failPolicyCheck).toHaveBeenCalledWith(failure.summary, "decision-1");
    expect(processHumanReviewPolicyJob).toHaveBeenCalledOnce();
    expect(processRoutingJob).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenNthCalledWith(
      2,
      {
        ...jobScope,
        jobId: "job-1",
        lockedBy: "worker-1",
        lockedAt: expect.any(Date),
        attemptCount: failure.attemptCount + 1,
        maxAttempts: failure.attemptCount + 3,
      },
      failure.error.message,
      expect.any(Date),
      { retryable: false },
    );
  });

  it("marks permission failures permanent without another retry", async () => {
    const queue = buildQueueWithJob();

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {
        throw new PermanentJobError("GitHub permission denied");
      }),
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "GitHub permission denied",
      expect.any(Date),
      { retryable: false },
    );
  });

  it("records a delayed enforce head mismatch and does not retry the job", async () => {
    const queue = buildQueueWithJob();
    const services: RoutingJobServices = {
      resolveConfiguration: vi.fn(async () => effectiveConfiguration("enforce")),
      provider: {
        fetchChangeRequestMetadata: vi.fn(async () => ({
          author: "@user-c91e46",
          sourceBranch: "feature",
          targetBranch: "develop",
          currentHeadRevision: "abc123",
        })),
        fetchChangedFiles: vi.fn(async () => []),
        fetchCommitMessages: vi.fn(async () => []),
        fetchCurrentRevisionApprovals: vi.fn(async () => []),
        fetchRequestedReviewers: vi.fn(async () => []),
        applyActions: vi.fn(async (input) => {
          if (input.expectedHeadRevision === "abc123") {
            throw new PermanentJobError("pull request head changed before enforce actions");
          }
        }),
      },
      reviewerLoad: vi.fn(async () => ({})),
      availability: { findActive: vi.fn(async () => []) },
      decisions: {
        persistWithEvent: vi.fn(async (_input, event) => {
          const persisted = {
            decisionId: "decision-1",
            actionStatus: "pending" as const,
            actionError: null,
            actionAppliedAt: null,
          };
          event({ ...persisted, occurredAt: new Date("2026-08-18T09:59:00.000Z") });
          return persisted;
        }),
        markActionSucceeded: vi.fn(async () => {}),
        markActionFailed: vi.fn(async () => {}),
      },
      enqueueReviewPolicy: vi.fn(async () => {}),
      clock: { now: () => new Date("2026-08-18T10:00:00.000Z") },
    };

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => services),
    });

    expect(services.decisions.markActionFailed).toHaveBeenCalledWith(
      "decision-1",
      "pull request head changed before enforce actions",
      expect.any(Date),
    );
    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "pull request head changed before enforce actions",
      expect.any(Date),
      { retryable: false },
    );
    expect(queue.markSucceeded).not.toHaveBeenCalled();
  });

  it.each([401, 403, 422])("classifies GitHub status %i as permanent", async (status) => {
    const queue = buildQueueWithJob();

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {
        throw Object.assign(new Error("GitHub rejected the request"), { status });
      }),
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "GitHub rejected the request",
      expect.any(Date),
      { retryable: false },
    );
  });

  it.each([
    ["explicit transient error", new TransientJobError("temporary failure")],
    ["GitHub rate limit", Object.assign(new Error("rate limited"), { status: 429 })],
    ["GitHub server failure", Object.assign(new Error("GitHub unavailable"), { status: 503 })],
    ["network failure", Object.assign(new Error("connection reset"), { code: "ECONNRESET" })],
    ["database failure", Object.assign(new Error("database unavailable"), { code: "57P01", severity: "FATAL" })],
  ])("requeues %s", async (_caseName, processError) => {
    const queue = buildQueueWithJob();

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {
        throw processError;
      }),
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      processError.message,
      expect.any(Date),
      { retryable: true },
    );
  });

  it("durably retries a rejected policy finalizer after routing attempts are exhausted", async () => {
    const queue = buildQueueWithJob();
    const recovery = {
      jobError: "GitHub unavailable",
      summary: "TriagePilot routing action failed after 5 attempts: GitHub unavailable",
    };
    queue.claimNext
      .mockResolvedValueOnce({
        ...jobRecord,
        status: "running",
        attemptCount: 5,
        maxAttempts: 5,
      })
      .mockResolvedValueOnce({
        ...jobRecord,
        status: "running",
        payload: { ...jobRecord.payload as object, policyCheckFailureRecovery: recovery },
        attemptCount: 6,
        maxAttempts: 8,
      })
      .mockResolvedValueOnce({
        ...jobRecord,
        status: "running",
        payload: { ...jobRecord.payload as object, policyCheckFailureRecovery: recovery },
        attemptCount: 7,
        maxAttempts: 8,
      });
    const failPolicyCheck = vi.fn()
      .mockRejectedValueOnce(new TransientJobError("GitHub still unavailable"))
      .mockResolvedValueOnce(undefined);
    const services = { failPolicyCheck } as unknown as RoutingJobServices;
    const processRoutingJob = vi.fn(async () => {
      throw new TransientJobError("GitHub unavailable");
    });
    const input = {
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => services),
    };

    await runWorkerOnce(input);

    expect(failPolicyCheck).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenNthCalledWith(
      1,
      { ...jobScope, jobId: "job-1", lockedBy: "worker-1", lockedAt: expect.any(Date), attemptCount: 5, maxAttempts: 5 },
      "GitHub unavailable",
      expect.any(Date),
      {
        retryable: true,
        recovery: {
          payload: { ...jobRecord.payload as object, policyCheckFailureRecovery: recovery },
          maxAttempts: 8,
        },
      },
    );

    await runWorkerOnce(input);

    expect(failPolicyCheck).toHaveBeenNthCalledWith(1, recovery.summary);
    expect(processRoutingJob).toHaveBeenCalledOnce();
    expect(queue.markFailed).toHaveBeenNthCalledWith(
      2,
      { ...jobScope, jobId: "job-1", lockedBy: "worker-1", lockedAt: expect.any(Date), attemptCount: 6, maxAttempts: 8 },
      "GitHub still unavailable",
      expect.any(Date),
      { retryable: true },
    );

    await runWorkerOnce(input);

    expect(failPolicyCheck).toHaveBeenNthCalledWith(2, recovery.summary);
    expect(processRoutingJob).toHaveBeenCalledOnce();
    expect(queue.markFailed).toHaveBeenNthCalledWith(
      3,
      { ...jobScope, jobId: "job-1", lockedBy: "worker-1", lockedAt: expect.any(Date), attemptCount: 7, maxAttempts: 8 },
      "GitHub unavailable",
      expect.any(Date),
      { retryable: false },
    );
  });

  it("leaves the policy check unchanged while transient routing retries remain", async () => {
    const queue = buildQueueWithJob();
    const failPolicyCheck = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {
        throw new TransientJobError("GitHub unavailable");
      }),
      buildRoutingServices: vi.fn(() => ({ failPolicyCheck }) as unknown as RoutingJobServices),
    });

    expect(failPolicyCheck).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "GitHub unavailable",
      expect.any(Date),
      { retryable: true },
    );
  });

  it("rejects malformed routing payloads permanently", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      status: "running",
      payload: { ...(jobRecord.payload as object), eventName: 99 },
    });
    const processRoutingJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(processRoutingJob).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "routing job payload is malformed",
      expect.any(Date),
      { retryable: false },
    );
  });

  it("rejects malformed human-review policy payloads permanently", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      kind: "evaluate_human_review_policy",
      status: "running",
      payload: {
        ...policyJobPayload,
        changeRequest: {
          ...policyJobPayload.changeRequest,
          repository: { ...policyJobPayload.changeRequest.repository, owner: "" },
        },
      },
    });
    const processHumanReviewPolicyJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
      processHumanReviewPolicyJob,
      buildHumanReviewPolicyServices: vi.fn(() => ({}) as never),
    });

    expect(processHumanReviewPolicyJob).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "human-review policy job payload is malformed",
      expect.any(Date),
      { retryable: false },
    );
  });

  it.each([
    ["repository ID", { changeRequest: {
      ...routingJobPayload.changeRequest,
      repository: { ...routingJobPayload.changeRequest.repository, externalId: "" },
    } }],
    ["pull number", { changeRequest: {
      ...routingJobPayload.changeRequest,
      number: Number.MAX_SAFE_INTEGER + 1,
    } }],
  ])("rejects an invalid %s permanently", async (_field, unsafeValue) => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      status: "running",
      payload: { ...(jobRecord.payload as object), ...unsafeValue },
    });
    const processRoutingJob = vi.fn(async () => {});

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob,
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(processRoutingJob).not.toHaveBeenCalled();
    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "routing job payload is malformed",
      expect.any(Date),
      { retryable: false },
    );
  });

  it("rejects unsupported job kinds permanently", async () => {
    const queue = buildQueueWithJob();
    queue.claimNext.mockResolvedValue({
      ...jobRecord,
      kind: "run_sla_checks",
      status: "running",
    } as unknown as JobRecord);

    await runWorkerOnce({
      jobClaimer: queue,
      workspaceQueue: () => queue,
      workerId: "worker-1",
      now: new Date("2026-08-18T10:00:00.000Z"),
      processRoutingJob: vi.fn(async () => {}),
      buildRoutingServices: vi.fn(() => ({}) as never),
    });

    expect(queue.markFailed).toHaveBeenCalledWith(
      jobLease,
      "unsupported job kind: run_sla_checks",
      expect.any(Date),
      { retryable: false },
    );
  });

  it("surfaces a stale completion lease without trying to regress the job", async () => {
    const queue = buildQueueWithJob();
    queue.markSucceeded.mockResolvedValue({ updated: false, reason: "stale_lease" });

    await expect(
      runWorkerOnce({
        jobClaimer: queue,
        workspaceQueue: () => queue,
        workerId: "worker-1",
        now: new Date("2026-08-18T10:00:00.000Z"),
        processRoutingJob: vi.fn(async () => {}),
        buildRoutingServices: vi.fn(() => ({}) as never),
      }),
    ).rejects.toThrow(StaleJobLeaseError);
    expect(queue.markFailed).not.toHaveBeenCalled();
  });
});

function activationJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    ...jobRecord,
    kind: "activate_reviewer_absence" as never,
    status: "running",
    payload: {
      kind: "activate_reviewer_absence",
      workspaceId: "ws_local",
      providerConnectionId: "123",
      absenceId: "absence-1",
      absenceRevision: 3,
    },
    ...overrides,
  };
}

function serializedRecovery(
  phase: "persist_replacement" | "run_finalizer" | "complete_replacement",
  providerEffectsApplied = true,
) {
  const at = new Date("2026-09-01T12:00:00.000Z");
  const mutationIntentId = parseReviewerMutationIntentId("intent-1");
  const persistence = {
    provider: "github" as const,
    providerConnectionId: "123",
    absenceId: "absence-1",
    absenceRevision: 3,
    decisionId: "decision-1",
    expectedHeadRevision: "head-1",
    unavailableActorId: "@user-a62c84",
    replacementActorId: "@user-b71d93",
    mutationIntentId,
    outcome: "replaced" as const,
    reason: "replacement applied",
    state: "finalizer_pending" as const,
    lastError: null,
    startedAt: at,
    completedAt: at,
    replaceCohort: true as const,
    event: {
      schemaVersion: 1 as const,
      eventType: "reviewer_replacement" as const,
      eventId: "replacement-event-1",
      occurredAt: at.toISOString(),
      workspaceId: "ws_local",
      provider: "github" as const,
      providerConnectionId: "123",
      absenceId: "absence-1",
      absenceRevision: 3,
      decisionId: "decision-1",
      repositoryId: "repository-1",
      changeRequestId: "change-request-1",
      unavailableActor: "@user-a62c84",
      replacementActor: "@user-b71d93",
      outcome: "replaced" as const,
    },
  };
  return JSON.parse(JSON.stringify({
    kind: "reviewer_replacement_finalizer",
    phase,
    provider: "github",
    unavailableActorId: "@user-a62c84",
    job: {
      kind: "activate_reviewer_absence",
      workspaceId: "ws_local",
      providerConnectionId: "123",
      absenceId: "absence-1",
      absenceRevision: 3,
    },
    finalizer: { action: "reevaluate_policy", decisionId: "decision-1", summary: null },
    replacementId: phase === "persist_replacement" ? null : "replacement-1",
    outcome: "replaced",
    replacementActorId: "@user-b71d93",
    mutationIntentId,
    providerEffectsApplied,
    persistence: phase === "persist_replacement" ? persistence : null,
    lastError: "database unavailable",
    retryable: true,
  })) as Record<string, unknown>;
}

import { createHash } from "node:crypto";
import {
  createInstallationRequester,
  GitHubAdapter,
  GitHubConfigurationSource,
  type GitHubAppCredentials,
} from "@triagepilot/provider-github";
import { resolveConfiguration as resolveEffectiveConfiguration } from "@triagepilot/config";
import {
  trustedBaseSha,
  buildRoutingKey,
  type Clock,
  type ConfigurationSource,
  type CredentialProvider,
  type PlatformEventSink,
  type ProviderKind,
  type HumanReviewPolicyJobPayload,
  type RepositoryRef,
  type ReviewerLoadObservation,
  type ScoreComponent,
} from "@triagepilot/contracts";
import {
  createWorkspaceReviewerAvailability,
  createWorkspaceJobQueue,
  prepareClaimedReviewerMutationIntent,
  ReviewerMutationLeaseUnavailableError,
  runClaimedReviewerProviderMutation,
  findLatestHumanReviewPolicyDecision,
  findSucceededRoutingDecision,
  findUnfinishedRoutingDecision,
  ProviderConnectionUnavailableError,
  markActionFailed as persistActionFailed,
  markActionSucceeded as persistActionSucceeded,
  persistDecisionWithEvent,
  recordPolicyCheck,
  updatePolicyCheckState,
  type createDatabase,
  type JobLease,
} from "@triagepilot/db";
import {
  CLASSIFIER_VERSION,
  type RiskScoringResult,
  activeApprovedReviewers,
  evaluateHumanReviewPolicy,
  type ChangedFileMetadata,
  type ReviewMetadata,
} from "@triagepilot/core";
import {
  assertReviewerReplacementFinalizerRecord,
  assertReviewerReplacementRecoveryRecord,
  parseReviewerMutationIntentId,
  type ReviewPolicyApplicationPorts,
  type ReviewerAvailabilityPorts,
  type ReviewerMutationIntent,
  type ReviewerReplacementFinalizerRecord,
  type ReviewerReplacementRecoveryRecord,
  type RoutingApplicationPorts,
  type ReviewerBacklogService,
} from "@triagepilot/application";

import type { RoutingJobMessage, RoutingJobServices } from "./processor.js";
import { classifyWorkerError, PermanentJobError } from "./errors.js";
import { processHumanReviewPolicyJob, type HumanReviewPolicyServices } from "./review-policy-processor.js";
import type { ReviewerAbsenceActivationJobMessage } from "./availability-processor.js";

type Requester = Awaited<ReturnType<typeof createInstallationRequester>>;
type DatabaseClient = ReturnType<typeof createDatabase>;
type AdapterFactory = (requester: Requester) => GitHubAdapter;
type ConfigurationSourceFactory = (requester: Requester) => ConfigurationSource;

interface WorkerServiceFactoryInput {
  db: DatabaseClient;
  github?: GitHubAppCredentials;
  credentialProvider?: CredentialProvider<GitHubAppCredentials>;
  createRequester?: typeof createInstallationRequester;
  createAdapter?: AdapterFactory;
  createConfigurationSource?: ConfigurationSourceFactory;
  clock?: Clock;
  providerMutationTimeoutMs?: number;
  reviewerBacklog?: ReviewerBacklogService;
  githubOrganization?: string;
}

export function createNoopPlatformEventSink(): PlatformEventSink {
  return { async emit() {} };
}

function staticCredentialProvider(
  github: GitHubAppCredentials | undefined,
): CredentialProvider<GitHubAppCredentials> {
  if (github === undefined) {
    throw new Error("GitHub credential provider is required");
  }
  return {
    async getCredential() {
      return github;
    },
  };
}

export function createWorkerRoutingServiceFactory(input: WorkerServiceFactoryInput) {
  const credentialProvider = input.credentialProvider ?? staticCredentialProvider(input.github);
  const createAdapter = input.createAdapter ?? ((requester: Requester) => new GitHubAdapter(requester));
  const createConfigurationSource =
    input.createConfigurationSource ?? ((requester: Requester) => new GitHubConfigurationSource(requester));
  return (message: RoutingJobMessage) => {
    const { changeRequest } = message;
    const { repository } = changeRequest;
    let requesterPromise: Promise<Requester> | null = null;
    let requesterConnectionId: string | null = null;
    let pullRequestPromise: Promise<unknown> | null = null;
    let persistedDecisionId: string | null = null;
    let trustedConfigurationRevision = trustedBaseSha(message);
    const clock = input.clock ?? { now: () => new Date() };
    const availability = createWorkspaceReviewerAvailability(input.db, message.workspaceId);

    async function requester(): Promise<Requester> {
      const current = await knownRepository();
      if (requesterConnectionId !== null && requesterConnectionId !== current.externalConnectionId) throw new ProviderConnectionUnavailableError("Cached installation identity changed");
      requesterConnectionId = current.externalConnectionId;
      const credentials = await credentialProvider.getCredential({
        workspaceId: message.workspaceId,
        providerConnectionId: message.providerConnectionId,
      });
      requesterPromise ??= (input.createRequester ?? createInstallationRequester)({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
        installationId: toSafeInteger(current.externalConnectionId),
      });
      const raw = await requesterPromise;
      return { async request(route, parameters) {
        const live = await findKnownRepository(input.db, message, input.githubOrganization);
        if (live.externalConnectionId !== requesterConnectionId) throw new ProviderConnectionUnavailableError("Cached installation identity changed");
        return raw.request(route, parameters);
      } };
    }

    async function repositoryId(): Promise<string> {
      return (await knownRepository()).repositoryId;
    }

    async function knownRepository(): Promise<KnownRepository> {
      return findKnownRepository(input.db, message, input.githubOrganization);
    }

    async function pullRequest(): Promise<unknown> {
      await knownRepository();
      pullRequestPromise ??= (async () => {
        const response = await (await requester()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
          owner: repository.owner,
          repo: repository.name,
          pull_number: changeRequest.number,
        });
        return response.data;
      })();
      return pullRequestPromise;
    }

    async function rerouteCurrent(current: unknown): Promise<never> {
      const sourceBranch = readNestedString(current, ["head", "ref"]);
      const targetBranch = readNestedString(current, ["base", "ref"]);
      const baseRevision = readNestedString(current, ["base", "sha"]);
      const headRevision = readNestedString(current, ["head", "sha"]);
      if (!sourceBranch || !targetBranch || !baseRevision || !headRevision || readNestedString(current, ["state"]) !== "open"
        || typeof current !== "object" || current === null || !("draft" in current) || typeof current.draft !== "boolean") {
        throw new PermanentJobError("current pull request routing context is unavailable for rerouting");
      }
      // Both identities include the parent and complete live context: retries reuse
      // one job, while another retarget cannot collide with its persisted delivery.
      const contextId = createHash("sha256").update(JSON.stringify([
        message.routingKey, sourceBranch, targetBranch, baseRevision, headRevision, current.draft,
      ])).digest("hex");
      const routingKey = `${buildRoutingKey({
        workspaceId: message.workspaceId,
        provider: repository.provider,
        repositoryId: repository.externalId,
        changeRequestId: changeRequest.externalId,
        trustedConfigRevision: baseRevision,
        headRevision,
        isDraft: current.draft,
      })}:context:${contextId}`;
      const currentRepository = await knownRepository();
      await createWorkspaceJobQueue(input.db, message.workspaceId).enqueue({
        provider: repository.provider,
        providerConnectionId: message.providerConnectionId,
        externalInstallationId: currentRepository.externalConnectionId,
        externalRepositoryId: repository.externalId,
        kind: "process_pull_request",
        payload: {
          ...message,
          deliveryId: `reroute:${contextId}`,
          eventName: "routing.context_changed",
          changeRequest: { ...changeRequest, baseRevision, headRevision, sourceBranch, targetBranch },
          isDraft: current.draft,
          routingKey,
        },
        idempotencyKey: routingKey,
      });
      throw new PermanentJobError("pull request routing context changed before enforce actions; fresh routing queued");
    }

    const services: RoutingJobServices = {
      async resolveConfiguration() {
        const trustedRevision = trustedBaseSha(message) ?? readNestedString(await pullRequest(), ["base", "sha"]);
        if (!trustedRevision) throw new Error("pull request base SHA is unavailable");
        trustedConfigurationRevision = trustedRevision;
        const result = await resolveEffectiveConfiguration({
          workspaceId: message.workspaceId,
          repository,
          trustedRevision,
          source: createConfigurationSource(await requester()),
          allowOrganizationEnforce: false,
        });
        await input.db
          .updateTable("repositories")
          .set({
            config_state: result.ok ? "valid" : "invalid",
            last_config_mode: result.ok ? result.config.mode : "shadow",
            updated_at: new Date(),
          })
          .where("workspace_id", "=", message.workspaceId)
          .where("id", "=", await repositoryId())
          .execute();
        return result;
      },

      provider: {
        async fetchChangeRequestMetadata() {
          const pullRequestData = await pullRequest();
          const currentHeadRevision = readNestedString(pullRequestData, ["head", "sha"]);
          const sourceBranch = readNestedString(pullRequestData, ["head", "ref"]);
          const targetBranch = readNestedString(pullRequestData, ["base", "ref"]);
          const contextChanged = (changeRequest.targetBranch !== undefined && changeRequest.targetBranch !== targetBranch)
            || (changeRequest.sourceBranch !== undefined && changeRequest.sourceBranch !== sourceBranch)
            || (trustedConfigurationRevision !== undefined && trustedConfigurationRevision !== readNestedString(pullRequestData, ["base", "sha"]));
          if (currentHeadRevision === changeRequest.headRevision && contextChanged) {
            return rerouteCurrent(pullRequestData);
          }
          const author = readNestedString(pullRequestData, ["user", "login"]);
          return {
            author,
            sourceBranch,
            targetBranch,
            currentHeadRevision,
          };
        },

        async fetchChangedFiles() {
          const files: ChangedFileMetadata[] = [];
          for (let page = 1; ; page += 1) {
            const response = await (await requester()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
              owner: repository.owner,
              repo: repository.name,
              pull_number: changeRequest.number,
              page,
              per_page: 100,
            });
            if (!Array.isArray(response.data)) return files;
            files.push(...response.data.map(toChangedFile));
            if (response.data.length < 100) return files;
          }
        },

        async fetchCommitMessages() {
          const response = await (await requester()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", {
            owner: repository.owner,
            repo: repository.name,
            pull_number: changeRequest.number,
            per_page: 100,
          });
          return Array.isArray(response.data)
            ? response.data.map((commit) => readNestedString(commit, ["commit", "message"])).filter(Boolean)
            : [];
        },

        async fetchCurrentRevisionApprovals() {
          const reviews = await createAdapter(await requester()).listPullRequestReviews({
            pullRequest: { owner: repository.owner, repo: repository.name, pullNumber: changeRequest.number },
            strict: true,
          });
          return activeApprovedReviewers(reviews.map(toReviewMetadata));
        },

        async fetchRequestedReviewers() {
          return createAdapter(await requester()).listRequestedReviewers({
            pullRequest: { owner: repository.owner, repo: repository.name, pullNumber: changeRequest.number },
            humanOnly: true,
          });
        },

        async applyActions(action) {
          persistedDecisionId = action.decisionId;
          const githubRequester = await requester();
          const pullRequest = {
            owner: repository.owner,
            repo: repository.name,
            pullNumber: changeRequest.number,
          };
          async function validateCurrentContext() {
            const { data: current } = await githubRequester.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
              owner: repository.owner,
              repo: repository.name,
              pull_number: changeRequest.number,
            });
            if (readNestedString(current, ["head", "sha"]) !== action.expectedHeadRevision) {
              throw new PermanentJobError("pull request head changed before enforce actions");
            }
            if (action.risk === null) {
              const source = readNestedString(current, ["head", "ref"]);
              const target = readNestedString(current, ["base", "ref"]);
              const baseRevision = readNestedString(current, ["base", "sha"]);
              const excludedBranch = action.branchExclusion.type === "target_branch" ? target : source;
              if (readNestedString(current, ["state"]) !== "open") {
                throw new PermanentJobError("pull request is not open before exclusion writes");
              }
              const draft = typeof current === "object" && current !== null && "draft" in current ? current.draft : undefined;
              if (source !== action.expectedBranches.source || target !== action.expectedBranches.target
                || baseRevision !== action.expectedBaseRevision || excludedBranch !== action.branchExclusion.branch
                || draft !== message.isDraft) {
                return rerouteCurrent(current);
              }
            } else if (trustedConfigurationRevision !== undefined
              && trustedConfigurationRevision !== readNestedString(current, ["base", "sha"])) {
              return rerouteCurrent(current);
            }
          }
          await validateCurrentContext();

          // Adapter operations can perform several reads/writes internally. Check
          // every exclusion mutation, including the final approval, at that boundary.
          let contextValidationFailed = false;
          const actionRequester: Requester = action.risk === null ? {
            async request(route, parameters) {
              if (!route.startsWith("GET ")) {
                try {
                  await validateCurrentContext();
                } catch (error) {
                  if (error instanceof PermanentJobError) contextValidationFailed = true;
                  throw error;
                }
              }
              return githubRequester.request(route, parameters);
            },
          } : githubRequester;
          const adapter = createAdapter(actionRequester);
          const route = action.action === "policy_approval"
            ? "no_human"
            : action.action === "no_eligible_reviewer"
              ? "no_eligible_reviewer"
              : "human_review";
          const evaluation = evaluateHumanReviewPolicy({
            route,
            selectedReviewers: action.selectedActors,
            requiredApprovalCount: action.requiredApprovalCount,
            reviews: route === "no_human" ? [] : (await adapter.listPullRequestReviews({
              pullRequest, strict: true,
            })).map(toReviewMetadata),
          });
          const checkRun = { owner: repository.owner, repo: repository.name, headSha: action.expectedHeadRevision };
          const policyCheckRunId = await ensureInitialPolicyCheck({
            db: input.db,
            workspaceId: message.workspaceId,
            adapter,
            checkRun,
            decisionId: action.decisionId,
            appId: toSafeInteger((await credentialProvider.getCredential({
              workspaceId: message.workspaceId,
              providerConnectionId: message.providerConnectionId,
            })).appId),
            state: evaluation.state,
            summary: evaluation.summary,
          });

          try {
            await adapter.writeRoutingCheck({
              checkRun,
              decisionId: action.decisionId,
              conclusion: "success",
              summary: action.noHumanReason ?? (action.selectedActors.join(", ") || action.action),
            });
            await adapter.syncRiskLabel({ pullRequest, tier: action.risk === null ? "ignored" : action.risk.tier });
            if (action.risk !== null) {
              await adapter.upsertRoutingComment({
                pullRequest,
                decisionId: action.decisionId,
                body: formatRoutingComment({ action: action.action, riskTier: action.risk.tier, risk: action.risk,
                  ...(action.reviewerShortfall > 0 ? { guidance: manualReviewGuidance({
                    requiredApprovalCount: action.requiredApprovalCount,
                    selectedActors: action.selectedActors,
                    riskTier: action.risk.tier,
                    reason: action.noHumanReason,
                  }) } : {}),
                }),
              });
            }
            if (route === "human_review" && action.actorsToRequest.length > 0) {
              try {
                await adapter.requestHumanReviewers({ pullRequest, reviewers: action.actorsToRequest });
              } finally {
                input.reviewerBacklog?.invalidate({ workspaceId: message.workspaceId, providerConnectionId: message.providerConnectionId });
              }
            }
            if (action.action === "policy_approval") {
              await adapter.submitPolicyApproval({
                pullRequest,
                expectedHeadSha: action.expectedHeadRevision,
                decisionId: action.decisionId,
                body: "TriagePilot policy approval",
              });
            }
          } catch (error) {
            const classified = classifyWorkerError(error);
            if (classified instanceof PermanentJobError && !contextValidationFailed) {
              const summary = `TriagePilot routing action failed: ${classified.message}`;
              // Failure reporting must not repeat a failed PR-context read. The
              // requester still validates live provider authority before this write.
              await createAdapter(githubRequester).updateHumanReviewPolicyCheck({ checkRun, checkRunId: policyCheckRunId, state: "failure", summary });
              await updatePolicyCheckState(input.db, message.workspaceId, { decisionId: action.decisionId, state: "failure" });
            }
            throw error;
          }
        },
      },

      async enqueueReviewPolicy(policy) {
        const source = await input.db.selectFrom("jobs").select(["external_installation_id", "external_repository_id"])
          .where("workspace_id", "=", message.workspaceId).where("provider", "=", repository.provider)
          .where("provider_connection_id", "=", message.providerConnectionId).where("kind", "=", "process_pull_request")
          .where("idempotency_key", "=", message.routingKey).executeTakeFirst();
        const current = await knownRepository();
        if (!source?.external_installation_id || source.external_installation_id !== current.externalConnectionId
          || source.external_repository_id !== repository.externalId) {
          throw new ProviderConnectionUnavailableError("Routing job installation provenance is unavailable or stale");
        }
        await createWorkspaceJobQueue(input.db, message.workspaceId).enqueue({
          provider: repository.provider,
          providerConnectionId: message.providerConnectionId,
          kind: "evaluate_human_review_policy",
          externalInstallationId: source.external_installation_id,
          externalRepositoryId: source.external_repository_id,
          payload: policy,
          idempotencyKey: `review-policy:${policy.deliveryId}`,
        });
      },

      ...(input.reviewerBacklog ? {
        async resolveTrackedPullRequest() {
          return { repositoryRecordId: await repositoryId(), repository, providerConnectionId: message.providerConnectionId, changeRequestId: changeRequest.externalId, changeRequestNumber: changeRequest.number };
        },
        async reviewerBacklog(loadInput: Parameters<ReviewerBacklogService["readLoad"]>[0]) {
          const known = await knownRepository();
          if (loadInput.workspaceId !== message.workspaceId || loadInput.providerConnectionId !== message.providerConnectionId
            || loadInput.exclude.repositoryRecordId !== known.repositoryId
            || JSON.stringify(loadInput.exclude.repository) !== JSON.stringify(repository)
            || loadInput.exclude.changeRequestId !== changeRequest.externalId || loadInput.exclude.changeRequestNumber !== changeRequest.number) {
            throw new ProviderConnectionUnavailableError("Backlog query does not match routing job");
          }
          return input.reviewerBacklog!.readLoad(loadInput);
        },
      } : {}),
      async reviewerLoad(reviewersInput) {
        if (!input.reviewerBacklog) return Object.fromEntries(reviewersInput.actors.map((actor) => [actor, 0]));
        const observation = await input.reviewerBacklog.readLoad({ workspaceId: message.workspaceId, providerConnectionId: message.providerConnectionId, actors: reviewersInput.actors,
          exclude: { repositoryRecordId: await repositoryId(), repository, providerConnectionId: message.providerConnectionId, changeRequestId: changeRequest.externalId, changeRequestNumber: changeRequest.number } });
        return observation.status === "complete" ? observation.loads : {};
      },

      availability: {
        async findActive(availabilityInput) {
          if (
            availabilityInput.workspaceId !== message.workspaceId
            || availabilityInput.providerConnectionId !== message.providerConnectionId
          ) throw new Error("availability lookup scope does not match routing job");
          return await availability.findActiveAbsences({
            providerConnectionId: availabilityInput.providerConnectionId,
            actors: availabilityInput.actors,
            at: availabilityInput.at,
          });
        },
      },

      decisions: {
        async findCompleted(job) {
          if (job.workspaceId !== message.workspaceId || job.providerConnectionId !== message.providerConnectionId
            || JSON.stringify(job.changeRequest) !== JSON.stringify(message.changeRequest)) {
            throw new ProviderConnectionUnavailableError("Completed lookup does not match routing job");
          }
          await knownRepository();
          return findSucceededRoutingDecision(input.db, message.workspaceId, job);
        },
        async findUnfinished(job) {
          if (job.workspaceId !== message.workspaceId || job.providerConnectionId !== message.providerConnectionId
            || JSON.stringify(job.changeRequest) !== JSON.stringify(message.changeRequest) || job.routingKey !== message.routingKey) {
            throw new ProviderConnectionUnavailableError("Unfinished lookup does not match routing job");
          }
          await knownRepository();
          const row = await findUnfinishedRoutingDecision(input.db, message.workspaceId, job);
          if (!row || row.mode !== "enforce" || (row.action !== "request_human_review" && row.action !== "no_eligible_reviewer")) return null;
          const risk = readRoutingCommentRisk(row.details);
          const details = row.details as { routing?: { requestedReviewerCount?: unknown } } | null;
          const quota = details?.routing?.requestedReviewerCount;
          if (!risk || risk.classifierVersion !== CLASSIFIER_VERSION || (risk.tier !== "medium" && risk.tier !== "high") || (quota !== 1 && quota !== 2)
            || !Array.isArray(row.selectedActors) || !row.selectedActors.every((actor): actor is string => typeof actor === "string" && /^@[^@\s/]+$/.test(actor))) {
            throw new PermanentJobError("Unfinished routing intent is malformed");
          }
          return {
            persisted: { decisionId: row.decisionId, actionStatus: row.actionStatus, actionError: row.actionError, actionAppliedAt: row.actionAppliedAt },
            mode: row.mode, action: row.action, risk: { ...risk, tier: risk.tier, classifierVersion: CLASSIFIER_VERSION },
            selectedActors: row.selectedActors, requiredApprovalCount: quota,
          };
        },
        async persistWithEvent(decision, event) {
          const persisted = await persistDecisionWithEvent(input.db, message.workspaceId, {
            decision: {
              repositoryId: await repositoryId(),
              deliveryId: decision.deliveryId,
              routingKey: decision.routingKey,
              changeRequestId: decision.changeRequestId,
              pullNumber: decision.changeRequestNumber,
              headSha: decision.headRevision,
              mode: decision.mode,
              action: decision.action,
              actionStatus: decision.actionStatus,
              riskScore: decision.riskScore,
              ...(decision.selectedActors === undefined ? {} : { selectedReviewers: decision.selectedActors }),
              ...(decision.noHumanReason === undefined ? {} : { noHumanReason: decision.noHumanReason }),
              details: decision.details,
              organizationConfigVersion: decision.organizationConfigVersion,
              repositoryConfigPath: decision.repositoryConfigPath,
              repositoryConfigRevision: decision.repositoryConfigRevision,
              effectiveConfigHash: decision.effectiveConfigHash ?? "invalid",
              inheritanceMode: decision.inheritanceMode,
              configDiagnostics: decision.configDiagnostics,
              configSources: decision.configSources,
            },
            event,
            ...(decision.legacySizeScoringHash === undefined ? {} : { compatibleConfigHash: decision.legacySizeScoringHash }),
          });
          persistedDecisionId = persisted.decisionId;
          return persisted;
        },

        async markActionSucceeded(decisionId, at) {
          await persistActionSucceeded(input.db, message.workspaceId, decisionId, at);
        },

        async markActionFailed(decisionId, error, at) {
          await persistActionFailed(input.db, message.workspaceId, decisionId, error, at);
        },
      },

      clock,

      async failPolicyCheck(summary) {
        persistedDecisionId ??= await findDecisionIdForDelivery(
          input.db,
          message.workspaceId,
          message.deliveryId,
          changeRequest.headRevision,
        );
        if (persistedDecisionId === null) return;
        const adapter = createAdapter(await requester());
        const checkRun = { owner: repository.owner, repo: repository.name, headSha: changeRequest.headRevision };
        const recordedCheckRunId = await findRecordedPolicyCheckRunId(
          input.db,
          message.workspaceId,
          persistedDecisionId,
          changeRequest.headRevision,
        );
        const recovered = recordedCheckRunId === null
          ? await adapter.findHumanReviewPolicyCheck({
              checkRun,
              decisionId: persistedDecisionId,
              appId: toSafeInteger((await credentialProvider.getCredential({
                workspaceId: message.workspaceId,
                providerConnectionId: message.providerConnectionId,
              })).appId),
            })
          : null;
        const checkRunId = recordedCheckRunId ?? recovered?.checkRunId ?? null;
        if (checkRunId === null) return;
        await adapter.updateHumanReviewPolicyCheck({
          checkRun,
          checkRunId,
          state: "failure",
          summary,
        });
        await recordPolicyCheck(input.db, message.workspaceId, {
          decisionId: persistedDecisionId,
          checkRunId,
          state: "failure",
        });
      },
    };
    const applicationServices = services as RoutingApplicationPorts;
    const compatibilityServices = Object.assign(services, {
      async fetchConfig(_job?: RoutingJobMessage) {
        const trustedRevision = trustedBaseSha(message) ?? readNestedString(await pullRequest(), ["base", "sha"]);
        if (!trustedRevision) throw new Error("pull request base SHA is unavailable");
        const document = await createConfigurationSource(await requester()).loadRepository({
          workspaceId: message.workspaceId,
          repository,
          trustedRevision,
        });
        return document?.content ?? "";
      },
      fetchChangedFiles: applicationServices.provider.fetchChangedFiles,
      fetchCommitMessages: applicationServices.provider.fetchCommitMessages,
      async fetchPullRequestMetadata() {
        const metadata = await applicationServices.provider.fetchChangeRequestMetadata(message);
        return {
          authorLogin: metadata.author.replace(/^@/, ""),
          authorHandle: metadata.author ? `@${metadata.author.replace(/^@/, "")}` : "",
          branchName: metadata.sourceBranch,
          targetBranchName: metadata.targetBranch,
        };
      },
      fetchActiveApprovedReviewers: applicationServices.provider.fetchCurrentRevisionApprovals,
      async enqueueHumanReviewPolicyEvaluation(policy: Omit<HumanReviewPolicyJobPayload, "kind">) {
        await applicationServices.enqueueReviewPolicy({ kind: "evaluate_human_review_policy", ...policy });
      },
      async getReviewerLoad(loadInput: { reviewers: string[] }) {
        return applicationServices.reviewerLoad({ workspaceId: message.workspaceId, actors: loadInput.reviewers });
      },
      async updateRepositoryConfigState(state: { configState: "valid" | "invalid"; mode: "shadow" | "enforce" }) {
        await input.db
          .updateTable("repositories")
          .set({ config_state: state.configState, last_config_mode: state.mode, updated_at: new Date() })
          .where("workspace_id", "=", message.workspaceId)
          .where("id", "=", await repositoryId())
          .execute();
      },
      markActionSucceeded: applicationServices.decisions.markActionSucceeded,
      markActionFailed: applicationServices.decisions.markActionFailed,
      async applyDecisionActions(action: {
        action: string;
        expectedHeadSha: string;
        decisionId: string;
        riskTier: "low" | "medium" | "high";
        risk?: Omit<RiskScoringResult, "tier"> & Partial<Pick<RiskScoringResult, "tier">>;
        requiredApprovalCount: number;
        reviewerShortfall?: number;
        selectedReviewers?: string[];
        reviewersToRequest?: string[];
        noHumanReason?: string;
      }) {
        await applicationServices.provider.applyActions({
          workspaceId: message.workspaceId,
          providerConnectionId: message.providerConnectionId,
          repository,
          changeRequestId: changeRequest.externalId,
          changeRequestNumber: changeRequest.number,
          expectedHeadRevision: action.expectedHeadSha,
          decisionId: action.decisionId,
          action: action.action as "policy_approval" | "request_human_review" | "no_eligible_reviewer",
          risk: {
            classifierVersion: action.risk?.classifierVersion ?? CLASSIFIER_VERSION,
            score: action.risk?.score ?? 0,
            tier: action.riskTier,
            components: action.risk?.components ?? [],
          },
          requiredApprovalCount: action.requiredApprovalCount,
          reviewerShortfall: action.reviewerShortfall ?? Math.max(action.requiredApprovalCount - (action.selectedReviewers?.length ?? 0), 0),
          selectedActors: action.selectedReviewers ?? [],
          actorsToRequest: action.reviewersToRequest ?? action.selectedReviewers ?? [],
          ...(action.noHumanReason === undefined ? {} : { noHumanReason: action.noHumanReason }),
        });
      },
    });
    return compatibilityServices;
  };
}

export function createWorkerReviewerAvailabilityServiceFactory(input: WorkerServiceFactoryInput) {
  const credentialProvider = input.credentialProvider ?? staticCredentialProvider(input.github);
  const createAdapter = input.createAdapter ?? ((requester: Requester) => new GitHubAdapter(requester));
  return (message: ReviewerAbsenceActivationJobMessage, lease?: JobLease): ReviewerAvailabilityPorts => {
    if (message.provider !== "github") {
      throw new PermanentJobError(`reviewer availability provider is not configured: ${message.provider}`);
    }
    if (
      message.workspaceId.trim().length === 0
      || message.providerConnectionId.trim().length === 0
      || message.absenceId.trim().length === 0
      || !Number.isSafeInteger(message.absenceRevision)
      || message.absenceRevision <= 0
    ) throw new PermanentJobError("reviewer absence activation job scope is malformed");
    const classifyAdapter = new GitHubAdapter({ request: async () => {
      throw new Error("Reviewer replacement classifier does not perform provider requests");
    } } as Requester);
    const availability = createWorkspaceReviewerAvailability(input.db, message.workspaceId);
    const requesterPromises = new Map<string, Promise<Requester>>();

    function assertTargetScope(target: {
      workspaceId: string;
      providerConnectionId: string;
      repository: RepositoryRef;
    }): void {
      if (
        target.workspaceId !== message.workspaceId
        || target.providerConnectionId !== message.providerConnectionId
        || target.repository.provider !== message.provider
      ) throw new PermanentJobError("reviewer availability target scope does not match claimed job");
    }

    async function requesterFor(target: {
      workspaceId: string;
      providerConnectionId: string;
      repository: RepositoryRef;
    }): Promise<Requester> {
      assertTargetScope(target);
      const current = await findKnownRepository(input.db, { workspaceId: message.workspaceId,
        providerConnectionId: message.providerConnectionId, changeRequest: { repository: target.repository } });
      const key = `${target.repository.externalId}:${current.externalConnectionId}`;
      let requester = requesterPromises.get(key);
      if (requester === undefined) {
        requester = (async () => {
          const known = await findKnownRepository(input.db, {
            workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId,
            changeRequest: { repository: target.repository },
          });
          const credentials = await credentialProvider.getCredential({
            workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId,
          });
          return await (input.createRequester ?? createInstallationRequester)({
            appId: credentials.appId,
            privateKey: credentials.privateKey,
            installationId: toSafeInteger(known.externalConnectionId),
          });
        })();
        requesterPromises.set(key, requester);
      }
      const raw = await requester;
      return { async request(route, parameters) {
        const live = await findKnownRepository(input.db, { workspaceId: message.workspaceId,
          providerConnectionId: message.providerConnectionId, changeRequest: { repository: target.repository } });
        if (live.externalConnectionId !== current.externalConnectionId) {
          throw new ProviderConnectionUnavailableError("Cached installation identity changed");
        }
        return raw.request(route, parameters);
      } };
    }

    async function adapterFor(target: {
      workspaceId: string;
      providerConnectionId: string;
      repository: RepositoryRef;
    }): Promise<GitHubAdapter> {
      return createAdapter(await requesterFor(target));
    }

    const services: ReviewerAvailabilityPorts = {
      clock: input.clock ?? { now: () => new Date() },
      availability: {
        async listPendingFinalizers(finalizerInput) {
          const records = await availability.listPendingFinalizers(finalizerInput);
          return records.map(toApplicationFinalizerRecord);
        },
        async loadReplacement(replacementId) {
          const record = await availability.loadReplacement(replacementId);
          return record === null ? null : toApplicationRecoveryRecord(record);
        },
        async loadActivation(absenceId, revision) {
          const activation = await availability.loadActivation(absenceId, revision);
          if (activation === null) return null;
          if (
            activation.provider !== message.provider
            || activation.providerConnectionId !== message.providerConnectionId
          ) throw new PermanentJobError("reviewer absence activation scope does not match claimed job");
          return {
            ...activation,
            candidates: activation.candidates.map((candidate) => ({
              decisionId: candidate.decisionId,
              provider: candidate.provider,
              providerConnectionId: candidate.providerConnectionId,
              repository: {
                provider: candidate.provider,
                externalId: candidate.repositoryId,
                owner: candidate.owner,
                name: candidate.repositoryName,
              },
              changeRequestId: candidate.changeRequestId,
              changeRequestNumber: candidate.changeRequestNumber,
              routedHeadRevision: candidate.routedHeadRevision,
              mode: candidate.mode,
              selectedActors: candidate.selectedActors,
              originalPreferredActors: candidate.originalPreferredActors,
              originalEligibleActors: candidate.originalEligibleActors,
              requestedReviewerCount: candidate.requestedReviewerCount,
              policyCheckState: candidate.policyCheckState,
            })),
          };
        },
        async listUnfinalizedMutationIntents(intentInput) {
          const intents = await availability.listUnfinalizedMutationIntents(intentInput);
          return intents.map(toApplicationMutationIntent);
        },
        async loadMutationIntent(intentInput) {
          assertAvailabilityScope(message, intentInput.workspaceId, intentInput.providerConnectionId);
          const intent = await availability.loadMutationIntent(intentInput);
          return intent === null ? null : toApplicationMutationIntent(intent);
        },
        async prepareMutationIntent(intentInput) {
          assertAvailabilityScope(message, intentInput.workspaceId, intentInput.providerConnectionId);
          if (intentInput.provider !== message.provider) {
            throw new PermanentJobError("reviewer mutation intent provider does not match claimed job");
          }
          if (lease === undefined) {
            throw new PermanentJobError("reviewer mutation intent prepare requires a claimed activation lease");
          }
          return toApplicationMutationIntent(await prepareClaimedReviewerMutationIntent(input.db, lease, intentInput));
        },
        async findActive(activeInput) {
          assertAvailabilityScope(message, activeInput.workspaceId, activeInput.providerConnectionId);
          return await availability.findActiveAbsences({
            providerConnectionId: activeInput.providerConnectionId,
            actors: activeInput.actors,
            at: activeInput.at,
          });
        },
        async persistReplacement(persistence) {
          if (persistence.provider !== message.provider || persistence.providerConnectionId !== message.providerConnectionId) {
            throw new PermanentJobError("reviewer replacement persistence scope does not match claimed job");
          }
          const persisted = await availability.persistReplacement({
            ...persistence,
            mutationIntentId: persistence.mutationIntentId,
          });
          return {
            inserted: persisted.inserted,
            activationCurrent: persisted.activationCurrent,
            replacement: persisted.replacement === null
              ? null
              : { id: persisted.replacement.id, state: persisted.replacement.state },
          };
        },
        async persistMutationIntentRecovery(persistence) {
          if (persistence.provider !== message.provider || persistence.providerConnectionId !== message.providerConnectionId) {
            throw new PermanentJobError("reviewer mutation recovery scope does not match claimed job");
          }
          const persisted = await availability.persistMutationIntentRecovery(persistence);
          return {
            inserted: persisted.inserted,
            activationCurrent: persisted.activationCurrent,
            replacement: persisted.replacement === null
              ? null
              : { id: persisted.replacement.id, state: persisted.replacement.state },
          };
        },
        async updateReplacementState(state) {
          const updated = await availability.updateReplacementState(state);
          return updated === null ? null : { id: updated.id, state: updated.state };
        },
      },
      provider: {
        async inspectChangeRequest(target) {
          assertTargetScope(target);
          const adapter = await adapterFor(target);
          return await adapter.inspectReviewerReplacement({
            pullRequest: {
              owner: target.repository.owner,
              repo: target.repository.name,
              pullNumber: target.changeRequestNumber,
            },
          });
        },
        async reconcileReviewRequest(target) {
          assertTargetScope(target);
          if (lease === undefined) {
            throw new PermanentJobError("reviewer provider mutation requires a claimed activation lease");
          }
          return await runClaimedReviewerProviderMutation(input.db, lease, message, async (authority) => {
            const adapter = await adapterFor(target);
            return await adapter.reconcileReviewerReplacement({
              pullRequest: {
                owner: target.repository.owner,
                repo: target.repository.name,
                pullNumber: target.changeRequestNumber,
              },
              unavailableActor: target.unavailableActor,
              replacementActor: target.replacementActor,
              signal: authority.signal,
              assertAuthorized: authority.assertActive,
            });
          }, input.providerMutationTimeoutMs === undefined
            ? {}
            : { timeoutMs: input.providerMutationTimeoutMs });
        },
        classifyError(error) {
          if (error instanceof ReviewerMutationLeaseUnavailableError) {
            return { kind: "obsolete_claim", message: error.message };
          }
          return classifyAdapter.classifyReviewerReplacementError(error);
        },
      },
      ...(input.reviewerBacklog ? {
        async resolveTrackedPullRequest(target: Parameters<NonNullable<ReviewerAvailabilityPorts["resolveTrackedPullRequest"]>>[0]) {
          assertTargetScope(target);
          const known = await findKnownRepository(input.db, { workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId, changeRequest: { repository: target.repository } });
          return { repositoryRecordId: known.repositoryId, repository: target.repository,
            providerConnectionId: message.providerConnectionId, changeRequestId: target.changeRequestId,
            changeRequestNumber: target.changeRequestNumber };
        },
        async reviewerBacklog(loadInput: Parameters<ReviewerBacklogService["readLoad"]>[0]) {
          assertAvailabilityScope(message, loadInput.workspaceId, loadInput.providerConnectionId);
          assertTargetScope({ ...loadInput, repository: loadInput.exclude.repository });
          const known = await findKnownRepository(input.db, { workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId, changeRequest: { repository: loadInput.exclude.repository } });
          if (loadInput.exclude.providerConnectionId !== message.providerConnectionId
            || loadInput.exclude.repositoryRecordId !== known.repositoryId) {
            throw new PermanentJobError("Replacement backlog identity does not match authorized repository");
          }
          return input.reviewerBacklog!.readLoad(loadInput);
        },
        invalidateReviewerBacklog(scope: { workspaceId: string; providerConnectionId: string }) {
          assertAvailabilityScope(message, scope.workspaceId, scope.providerConnectionId);
          input.reviewerBacklog!.invalidate(scope);
        },
      } : {}),
      async reviewerLoad(loadInput) {
        assertAvailabilityScope(message, loadInput.workspaceId, message.providerConnectionId);
        return Object.fromEntries(loadInput.actors.map((actor) => [actor, 0]));
      },
      finalizers: {
        async run(finalizer) {
          assertAvailabilityScope(message, finalizer.workspaceId, finalizer.providerConnectionId);
          if (lease === undefined) {
            throw new PermanentJobError("reviewer replacement policy finalizer requires a claimed activation lease");
          }
          const policyMessage = await loadReviewerReplacementPolicyMessage(input.db, message, finalizer.decisionId);
          try {
            await runClaimedReviewerProviderMutation(input.db, lease, message, async (authority) => {
              const baseRequester = input.createRequester ?? createInstallationRequester;
              const policyServices = createWorkerHumanReviewPolicyServiceFactory({
                ...input,
                credentialProvider,
                createAdapter,
                createRequester: async (credentials) => authorizedRequester(
                  await baseRequester(credentials),
                  authority,
                ),
              })(policyMessage);
              if (finalizer.action !== "reevaluate_policy") {
                throw new PermanentJobError("legacy shortage finalizer must be validated and normalized before execution");
              }
              await processHumanReviewPolicyJob(policyMessage, policyServices);
              const shortage = await input.db.selectFrom("reviewer_replacements").select(["id", "reason"])
                .where("workspace_id", "=", message.workspaceId)
                .where("provider", "=", message.provider)
                .where("provider_connection_id", "=", message.providerConnectionId)
                .where("absence_id", "=", message.absenceId)
                .where("absence_revision", "=", message.absenceRevision)
                .where("decision_id", "=", finalizer.decisionId)
                .where("outcome", "=", "no_replacement_available")
                .executeTakeFirst();
              if (shortage === undefined) return;
              const decision = await policyServices.decisions.findLatest({ workspaceId: message.workspaceId,
                repository: policyMessage.changeRequest.repository, changeRequestId: policyMessage.changeRequest.externalId,
                changeRequestNumber: policyMessage.changeRequest.number });
              if (decision === null || decision.decisionId !== finalizer.decisionId || decision.mode !== "enforce"
                || decision.policyCheckState !== "in_progress") return;
              if (decision.requiredApprovalCount !== 1 && decision.requiredApprovalCount !== 2) return;
              const current = await policyServices.provider.fetchChangeRequestState(policyMessage);
              if (current.state !== "open" || current.currentHeadRevision !== decision.headRevision) return;
              const snapshot = await input.db.selectFrom("routing_decisions").select("details")
                .where("workspace_id", "=", message.workspaceId)
                .where("id", "=", decision.decisionId).executeTakeFirstOrThrow();
              const risk = readRoutingCommentRisk(snapshot.details);
              const credentials = await credentialProvider.getCredential({ workspaceId: message.workspaceId,
                providerConnectionId: message.providerConnectionId });
              const requester = authorizedRequester(await baseRequester({ appId: credentials.appId,
                privateKey: credentials.privateKey,
                installationId: toSafeInteger((await findKnownRepository(input.db, policyMessage)).externalConnectionId),
              }), authority);
              await createAdapter(requester).upsertRoutingComment({
                pullRequest: { owner: decision.repository.owner, repo: decision.repository.name,
                  pullNumber: decision.changeRequestNumber }, decisionId: decision.decisionId,
                body: [
                  formatRoutingComment({ action: decision.action, riskTier: risk?.tier ?? "",
                    ...(risk ? { risk } : {}) }),
                  "",
                  manualReviewGuidance({ requiredApprovalCount: decision.requiredApprovalCount,
                    selectedActors: decision.selectedActors, reason: shortage.reason || "no_replacement_available",
                    ...(risk ? { riskTier: risk.tier } : {}) }),
                ].join("\n"),
              });
            }, input.providerMutationTimeoutMs === undefined
              ? {}
              : { timeoutMs: input.providerMutationTimeoutMs });
          } catch (error) {
            if (error instanceof ReviewerMutationLeaseUnavailableError) {
              const status = await providerConnectionStatus(input.db, message);
              if (status === null || status === "revoked") {
                throw new PermanentJobError("reviewer replacement policy finalizer rejected revoked provider connection");
              }
            }
            throw error;
          }
        },
        classifyError(error) {
          const classified = classifyWorkerError(error);
          return {
            kind: classified instanceof PermanentJobError ? "permanent" : "retryable",
            message: classified.message,
          };
        },
      },
    };
    return services;
  };
}

function readRoutingCommentRisk(details: unknown): {
  tier: string;
  score: number;
  classifierVersion: string;
  components: ScoreComponent[];
} | undefined {
  if (typeof details !== "object" || details === null || !("risk" in details)) return undefined;
  const risk = details.risk;
  if (typeof risk !== "object" || risk === null
    || !("tier" in risk) || (risk.tier !== "low" && risk.tier !== "medium" && risk.tier !== "high")
    || !("score" in risk) || typeof risk.score !== "number" || !Number.isFinite(risk.score)
    || !("classifierVersion" in risk) || typeof risk.classifierVersion !== "string"
    || !("components" in risk) || !Array.isArray(risk.components)
    || !risk.components.every((component): component is ScoreComponent =>
      typeof component === "object" && component !== null
      && typeof component.reason === "string" && typeof component.detail === "string"
      && typeof component.score === "number" && Number.isFinite(component.score))) return undefined;
  return { tier: risk.tier, score: risk.score, classifierVersion: risk.classifierVersion, components: risk.components };
}

function formatRoutingComment(input: {
  action: string;
  riskTier: string;
  guidance?: string;
  risk?: {
    score: number;
    classifierVersion: string;
    components: ScoreComponent[];
  };
}): string {
  if (!input.risk) return `TriagePilot decision: ${input.action}`;

  const components = input.risk.components
    .map((component) => `- **${formatComponentScore(component)} ${labelForRiskComponent(component.reason)}** — ${component.detail}`)
    .join("\n");

  return [
    `TriagePilot decision: ${input.action}`,
    ...(input.guidance ? ["", input.guidance] : []),
    "",
    `**Risk score:** ${input.risk.score}/100 · **Tier:** ${input.riskTier}`,
    `**Classifier:** ${input.risk.classifierVersion}`,
    "",
    "<details>",
    "<summary>Score breakdown</summary>",
    "",
    components || "No score components were recorded.",
    "</details>",
  ].join("\n");
}

function manualReviewGuidance(input: {
  requiredApprovalCount: number;
  selectedActors: string[];
  riskTier?: string;
  reason?: string | undefined;
}): string {
  const reason = input.reason === "no_replacement_available"
    ? "No replacement is available for an absent required reviewer."
    : input.reason && input.reason !== "no_eligible_reviewer"
      ? input.reason
      : input.selectedActors.length === 0
        ? "TriagePilot couldn’t automatically select reviewers because no configured reviewer is currently eligible."
        : "TriagePilot couldn’t automatically select enough eligible reviewers.";
  const selected = input.selectedActors.length > 0
    ? ` Automatically selected reviewers: ${input.selectedActors.join(", ")}.` : "";
  return `${reason}\n\nThis ${input.riskTier ? `${input.riskTier}-risk ` : ""}PR requires **${input.requiredApprovalCount} human approval${input.requiredApprovalCount === 1 ? "" : "s"}**.${selected} Please manually request ${input.selectedActors.length > 0 ? "any additional " : ""}reviews from suitable reviewers in GitHub. TriagePilot will update the required check automatically when enough approvals are received.`;
}

function formatComponentScore(component: ScoreComponent): string {
  return component.reason === "docs_or_test_suppressor" ? "cap" : component.score >= 0 ? `+${component.score}` : String(component.score);
}

function labelForRiskComponent(reason: string): string {
  const labels: Record<string, string> = {
    changed_file_count: "Changed file count",
    large_line_delta: "Large line delta",
    dependency_lockfile_change: "Dependency lockfile change",
    migration_or_schema_change: "Migration or schema change",
    ai_authorship_signal: "AI authorship signal",
    docs_or_test_suppressor: "Documentation or test-only cap",
  };
  if (reason.startsWith("author_rule:")) return `Author rule: ${reason.slice("author_rule:".length)}`;
  if (reason.startsWith("high_risk_path:")) return `High-risk path: ${reason.slice("high_risk_path:".length)}`;
  return labels[reason] ?? reason.replaceAll("_", " ");
}

export function createWorkerHumanReviewPolicyServiceFactory(input: WorkerServiceFactoryInput) {
  const credentialProvider = input.credentialProvider ?? staticCredentialProvider(input.github);
  const createAdapter = input.createAdapter ?? ((requester: Requester) => new GitHubAdapter(requester));
  return (message: HumanReviewPolicyJobPayload) => {
    const { changeRequest } = message;
    const { repository } = changeRequest;
    let requesterPromise: Promise<Requester> | null = null;
    let knownRepositoryPromise: Promise<KnownRepository> | null = null;
    let evaluatedDecisionId: string | null = null;

    async function repositoryId(): Promise<string> {
      return (await knownRepository()).repositoryId;
    }

    async function knownRepository(): Promise<KnownRepository> {
      knownRepositoryPromise ??= findKnownRepository(input.db, message);
      return knownRepositoryPromise;
    }

    async function requester(): Promise<Requester> {
      await repositoryId();
      const credentials = await credentialProvider.getCredential({
        workspaceId: message.workspaceId,
        providerConnectionId: message.providerConnectionId,
      });
      requesterPromise ??= (input.createRequester ?? createInstallationRequester)({
        appId: credentials.appId,
        privateKey: credentials.privateKey,
        installationId: toSafeInteger((await knownRepository()).externalConnectionId),
      });
      return requesterPromise;
    }

    function pullRequestRef() {
      return { owner: repository.owner, repo: repository.name, pullNumber: changeRequest.number };
    }

    async function findDecision() {
      const decision = await findLatestHumanReviewPolicyDecision(input.db, message.workspaceId, {
        repositoryId: await repositoryId(),
        pullNumber: changeRequest.number,
      });
      evaluatedDecisionId = decision?.decisionId ?? null;
      return decision;
    }

    const services: HumanReviewPolicyServices = {
      decisions: {
        async findLatest(decisionInput) {
          if (
            decisionInput.workspaceId !== message.workspaceId ||
            decisionInput.repository.externalId !== repository.externalId ||
            decisionInput.changeRequestId !== changeRequest.externalId ||
            decisionInput.changeRequestNumber !== changeRequest.number
          ) return null;
          const found = await findDecision();
          if (found === null) return null;
          return {
            decisionId: found.decisionId,
            workspaceId: message.workspaceId,
            repository,
            changeRequestId: changeRequest.externalId,
            changeRequestNumber: found.pullNumber,
            headRevision: found.headSha,
            mode: found.mode,
            action: found.action,
            selectedActors: found.selectedReviewers,
            ...(found.requiredApprovalCount === undefined ? {} : { requiredApprovalCount: found.requiredApprovalCount }),
            policyCheckRunId: found.policyCheckRunId,
            policyCheckState: found.policyCheckState,
          };
        },

        async persistState(state) {
          await updatePolicyCheckState(input.db, state.workspaceId, {
            decisionId: state.decisionId,
            state: state.state,
          });
        },
      },

      provider: {
        async fetchChangeRequestState() {
          const response = await (await requester()).request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
            owner: repository.owner,
            repo: repository.name,
            pull_number: changeRequest.number,
          });
          return {
            state: readString(response.data, "state"),
            currentHeadRevision: readNestedString(response.data, ["head", "sha"]),
          };
        },

        async fetchReviews() {
          const reviews = await createAdapter(await requester()).listPullRequestReviews({ pullRequest: pullRequestRef() });
          return reviews.map(toReviewMetadata);
        },

        async updatePolicyCheck(check) {
        if (check.state === "in_progress") {
          if (check.decision.policyCheckState === "failure") return;
          const adapter = createAdapter(await requester());
          const checkRun = {
            owner: check.decision.repository.owner,
            repo: check.decision.repository.name,
            headSha: check.decision.headRevision,
          };
          const existing = await adapter.findHumanReviewPolicyCheck({
            checkRun,
            decisionId: check.decision.decisionId,
            appId: toSafeInteger((await credentialProvider.getCredential({
              workspaceId: message.workspaceId,
              providerConnectionId: message.providerConnectionId,
            })).appId),
          });
          if (existing?.state === "failure") {
            await updatePolicyCheckState(input.db, message.workspaceId, {
              decisionId: check.decision.decisionId,
              state: "failure",
            });
            throw new PermanentJobError("human-review policy check is already failed");
          }
          if (existing?.state === "in_progress") {
            await adapter.updateHumanReviewPolicyCheck({
              checkRun, checkRunId: existing.checkRunId, state: "in_progress", summary: check.summary,
            });
            if (
              existing.checkRunId !== check.decision.policyCheckRunId ||
              check.decision.policyCheckState !== "in_progress"
            ) {
              await recordPolicyCheck(input.db, message.workspaceId, {
                decisionId: check.decision.decisionId,
                checkRunId: existing.checkRunId,
                state: "in_progress",
              });
            }
            return;
          }
          const created = await adapter.createHumanReviewPolicyCheck({
            checkRun,
            decisionId: check.decision.decisionId,
            state: "in_progress",
            summary: check.summary,
          });
          await recordPolicyCheck(input.db, message.workspaceId, {
            decisionId: check.decision.decisionId,
            checkRunId: created.checkRunId,
            state: "in_progress",
          });
          return;
        }
        const adapter = createAdapter(await requester());
        const checkRun = {
          owner: check.decision.repository.owner,
          repo: check.decision.repository.name,
          headSha: check.decision.headRevision,
        };
        const existing = await adapter.findHumanReviewPolicyCheck({
          checkRun,
          decisionId: check.decision.decisionId,
          appId: toSafeInteger((await credentialProvider.getCredential({
            workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId,
          })).appId),
        });
        if (existing?.state === "failure") {
          await recordPolicyCheck(input.db, message.workspaceId, {
            decisionId: check.decision.decisionId,
            checkRunId: existing.checkRunId,
            state: "failure",
          });
          if (check.state !== "failure") {
            throw new PermanentJobError("human-review policy check is already failed");
          }
          return;
        }
        const checkRunId = existing?.checkRunId ?? check.decision.policyCheckRunId;
        if (checkRunId === null) {
          throw new Error("human-review policy check run is unavailable");
        }
        await adapter.updateHumanReviewPolicyCheck({
          checkRun,
          checkRunId,
          state: check.state,
          summary: check.summary,
        });
        if (checkRunId !== check.decision.policyCheckRunId) {
          await recordPolicyCheck(input.db, message.workspaceId, {
            decisionId: check.decision.decisionId,
            checkRunId,
            state: check.state,
          });
        }
      },
      },

      policyCheckFailureDecisionId() {
        return evaluatedDecisionId;
      },

      async failPolicyCheck(summary, decisionId) {
        const decision = decisionId
          ? await findPolicyCheckDecision(input.db, {
              workspaceId: message.workspaceId,
              decisionId,
              repositoryId: await repositoryId(),
              pullNumber: changeRequest.number,
              owner: repository.owner,
              repo: repository.name,
            })
          : await findDecision();
        if (!decision || decision.policyCheckState === "failure") return;
        const adapter = createAdapter(await requester());
        const checkRun = { owner: decision.owner, repo: decision.repo, headSha: decision.headSha };
        const recovered = await adapter.findHumanReviewPolicyCheck({
          checkRun,
          decisionId: decision.decisionId,
          appId: toSafeInteger((await credentialProvider.getCredential({
            workspaceId: message.workspaceId,
            providerConnectionId: message.providerConnectionId,
          })).appId),
        });
        if (recovered?.state === "failure") {
          await recordPolicyCheck(input.db, message.workspaceId, {
            decisionId: decision.decisionId,
            checkRunId: recovered.checkRunId,
            state: "failure",
          });
          return;
        }
        const checkRunId = recovered?.checkRunId ?? decision.policyCheckRunId;
        if (checkRunId === null) return;
        await adapter.updateHumanReviewPolicyCheck({
          checkRun,
          checkRunId,
          state: "failure",
          summary,
        });
        await recordPolicyCheck(input.db, message.workspaceId, {
          decisionId: decision.decisionId,
          checkRunId,
          state: "failure",
        });
      },
    };
    const applicationServices = services as ReviewPolicyApplicationPorts;
    const compatibilityServices = Object.assign(services, {
      async findDecision(decisionInput: { repositoryId?: string; pullNumber: number }) {
        if (decisionInput.pullNumber !== changeRequest.number) return null;
        return findDecision();
      },
      async fetchPullRequest(_job?: HumanReviewPolicyJobPayload) {
        const state = await applicationServices.provider.fetchChangeRequestState(message);
        return { state: state.state, headSha: state.currentHeadRevision };
      },
      async fetchReviews(_job?: HumanReviewPolicyJobPayload) {
        return createAdapter(await requester()).listPullRequestReviews({ pullRequest: pullRequestRef() });
      },
      async updateCheck(check: {
        decision: Awaited<ReturnType<typeof findDecision>> extends infer T ? NonNullable<T> : never;
        state: "in_progress" | "success" | "failure";
        summary: string;
      }) {
        await applicationServices.provider.updatePolicyCheck({
          decision: {
            decisionId: check.decision.decisionId,
            workspaceId: message.workspaceId,
            repository,
            changeRequestId: changeRequest.externalId,
            changeRequestNumber: check.decision.pullNumber,
            headRevision: check.decision.headSha,
            mode: check.decision.mode,
            action: check.decision.action,
            selectedActors: check.decision.selectedReviewers,
            ...(check.decision.requiredApprovalCount === undefined ? {} : { requiredApprovalCount: check.decision.requiredApprovalCount }),
            policyCheckRunId: check.decision.policyCheckRunId,
            policyCheckState: check.decision.policyCheckState,
          },
          state: check.state,
          summary: check.summary,
        });
      },
      async persistState(state: { decisionId: string; state: "in_progress" | "success" | "failure" }) {
        await applicationServices.decisions.persistState({ workspaceId: message.workspaceId, ...state });
      },
    });
    return compatibilityServices;
  };
}

function assertAvailabilityScope(
  message: ReviewerAbsenceActivationJobMessage,
  workspaceId: string,
  providerConnectionId: string,
): void {
  if (workspaceId !== message.workspaceId || providerConnectionId !== message.providerConnectionId) {
    throw new PermanentJobError("reviewer availability target scope does not match claimed job");
  }
}

function toApplicationMutationIntent(intent: {
  selectionContext?: ReviewerLoadObservation | null;
  id: string;
  workspaceId: string;
  provider: "github" | "gitlab" | "bitbucket";
  providerConnectionId: string;
  absenceId: string;
  absenceRevision: number;
  decisionId: string;
  repositoryId: string;
  changeRequestId: string;
  expectedHeadRevision: string;
  unavailableActorId: string;
  replacementActorId: string;
}): ReviewerMutationIntent {
  return {
    ...intent,
    id: parseReviewerMutationIntentId(intent.id),
  };
}

function toApplicationFinalizerRecord(record: {
  selectionContext?: ReviewerLoadObservation | null;
  id: string;
  workspaceId: string;
  provider: ProviderKind;
  providerConnectionId: string;
  absenceId: string;
  absenceRevision: number;
  decisionId: string;
  unavailableActorId: string;
  state: string;
  outcome: string;
  replacementActorId: string | null;
  mutationIntentId: string | null;
}): ReviewerReplacementFinalizerRecord {
  const value: unknown = {
    id: record.id,
    selectionContext: record.selectionContext ?? null,
    workspaceId: record.workspaceId,
    provider: record.provider,
    providerConnectionId: record.providerConnectionId,
    absenceId: record.absenceId,
    absenceRevision: record.absenceRevision,
    decisionId: record.decisionId,
    unavailableActorId: record.unavailableActorId,
    state: record.state,
    outcome: record.outcome,
    replacementActorId: record.replacementActorId,
    mutationIntentId: record.mutationIntentId === null
      ? null
      : parseReviewerMutationIntentId(record.mutationIntentId),
  };
  assertReviewerReplacementFinalizerRecord(value);
  return value;
}

function toApplicationRecoveryRecord(record: {
  selectionContext?: ReviewerLoadObservation | null;
  id: string;
  workspaceId: string;
  provider: ProviderKind;
  providerConnectionId: string;
  absenceId: string;
  absenceRevision: number;
  decisionId: string;
  unavailableActorId: string;
  state: string;
  outcome: string;
  replacementActorId: string | null;
  mutationIntentId: string | null;
  lastError: string | null;
}): ReviewerReplacementRecoveryRecord {
  const value: unknown = {
    id: record.id,
    selectionContext: record.selectionContext ?? null,
    workspaceId: record.workspaceId,
    provider: record.provider,
    providerConnectionId: record.providerConnectionId,
    absenceId: record.absenceId,
    absenceRevision: record.absenceRevision,
    decisionId: record.decisionId,
    unavailableActorId: record.unavailableActorId,
    state: record.state,
    outcome: record.outcome,
    replacementActorId: record.replacementActorId,
    mutationIntentId: record.mutationIntentId === null ? null : parseReviewerMutationIntentId(record.mutationIntentId),
    lastError: record.lastError,
  };
  try {
    assertReviewerReplacementRecoveryRecord(value);
  } catch {
    throw new PermanentJobError("persisted reviewer replacement recovery is malformed");
  }
  return value;
}

async function loadReviewerReplacementPolicyMessage(
  db: DatabaseClient,
  message: ReviewerAbsenceActivationJobMessage,
  decisionId: string,
): Promise<HumanReviewPolicyJobPayload> {
  const decision = await db
    .selectFrom("routing_decisions")
    .innerJoin("repositories", (join) => join
      .onRef("repositories.workspace_id", "=", "routing_decisions.workspace_id")
      .onRef("repositories.id", "=", "routing_decisions.repository_id"))
    .innerJoin("provider_connections", (join) => join
      .onRef("provider_connections.workspace_id", "=", "repositories.workspace_id")
      .onRef("provider_connections.provider", "=", "repositories.provider")
      .onRef("provider_connections.id", "=", "repositories.provider_connection_id"))
    .select([
      "routing_decisions.change_request_id as changeRequestId",
      "routing_decisions.pull_number as changeRequestNumber",
      "repositories.provider",
      "repositories.external_repository_id as repositoryId",
      "repositories.owner",
      "repositories.name as repositoryName",
    ])
    .where("routing_decisions.workspace_id", "=", message.workspaceId)
    .where("routing_decisions.id", "=", decisionId)
    .where("repositories.provider", "=", message.provider)
    .where("repositories.provider_connection_id", "=", message.providerConnectionId)
    .executeTakeFirst();
  if (
    decision === undefined
    || decision.changeRequestId === null
    || decision.changeRequestId.trim().length === 0
    || decision.changeRequestNumber === null
    || !Number.isSafeInteger(decision.changeRequestNumber)
    || decision.changeRequestNumber <= 0
  ) throw new PermanentJobError("reviewer replacement policy finalizer source is unavailable");
  return {
    kind: "evaluate_human_review_policy",
    deliveryId: `reviewer-replacement-finalizer:${decisionId}`,
    workspaceId: message.workspaceId,
    providerConnectionId: message.providerConnectionId,
    changeRequest: {
      repository: {
        provider: decision.provider,
        externalId: decision.repositoryId,
        owner: decision.owner,
        name: decision.repositoryName,
      },
      externalId: decision.changeRequestId,
      number: decision.changeRequestNumber,
    },
  };
}

async function findKnownRepository(
  db: DatabaseClient,
  message: {
    workspaceId: string;
    providerConnectionId: string;
    changeRequest: { repository: RepositoryRef };
    externalInstallationId?: string | null;
    externalRepositoryId?: string | null;
  },
  githubOrganization?: string,
): Promise<KnownRepository> {
  const repository = await db
    .selectFrom("repositories")
    .innerJoin("provider_connections", (join) => join
      .onRef("provider_connections.id", "=", "repositories.provider_connection_id")
      .onRef("provider_connections.workspace_id", "=", "repositories.workspace_id"))
    .select([
      "repositories.id as repositoryId",
      "provider_connections.external_connection_id as externalConnectionId",
      "provider_connections.workspace_login as workspaceLogin",
      "provider_connections.account_type as accountType",
    ])
    .where("repositories.workspace_id", "=", message.workspaceId)
    .where((eb) => eb.and([
      eb("repositories.provider", "=", message.changeRequest.repository.provider),
      eb("repositories.external_repository_id", "=", message.changeRequest.repository.externalId),
      eb("repositories.owner", "=", message.changeRequest.repository.owner),
      eb("repositories.name", "=", message.changeRequest.repository.name),
    ]))
    .where((eb) => eb.and([
      eb("provider_connections.id", "=", message.providerConnectionId),
      eb("provider_connections.provider", "=", message.changeRequest.repository.provider),
      eb("provider_connections.status", "=", "active"),
      eb.not(eb.exists(eb.selectFrom("provider_connection_revocations").select("revoked_connection_id")
      .whereRef("provider_connection_revocations.workspace_id", "=", "provider_connections.workspace_id")
      .whereRef("provider_connection_revocations.provider", "=", "provider_connections.provider")
      .whereRef("provider_connection_revocations.external_connection_id", "=", "provider_connections.external_connection_id"))),
    ]))
    .executeTakeFirst();
  if (!repository || (message.externalInstallationId !== undefined && (message.externalInstallationId !== repository.externalConnectionId || message.externalRepositoryId !== message.changeRequest.repository.externalId)) || (githubOrganization !== undefined && (
    message.changeRequest.repository.owner.toLowerCase() !== githubOrganization.toLowerCase()
    || repository.workspaceLogin.toLowerCase() !== githubOrganization.toLowerCase()
    || repository.accountType?.toLowerCase() !== "organization"
  ))) {
    throw new ProviderConnectionUnavailableError(`repository ${message.changeRequest.repository.externalId} is not known`);
  }
  return repository;
}

function authorizedRequester(
  requester: Requester,
  authority: { signal: AbortSignal; assertActive(): Promise<void> },
): Requester {
  return {
    async request(route, parameters) {
      await authority.assertActive();
      authority.signal.throwIfAborted();
      const existingRequest = typeof parameters.request === "object" && parameters.request !== null
        ? parameters.request as Record<string, unknown>
        : {};
      return await requester.request(route, {
        ...parameters,
        request: { ...existingRequest, signal: authority.signal },
      });
    },
  };
}

async function providerConnectionStatus(
  db: DatabaseClient,
  message: {
    workspaceId: string;
    provider: ProviderKind;
    providerConnectionId: string;
  },
): Promise<"active" | "suspended" | "revoked" | null> {
  const connection = await db.selectFrom("provider_connections")
    .select("status")
    .where("workspace_id", "=", message.workspaceId)
    .where("provider", "=", message.provider)
    .where("id", "=", message.providerConnectionId)
    .executeTakeFirst();
  return connection?.status ?? null;
}

interface KnownRepository {
  repositoryId: string;
  externalConnectionId: string;
}

async function findRecordedPolicyCheckRunId(
  db: DatabaseClient,
  workspaceId: string,
  decisionId: string,
  headSha: string,
): Promise<string | null> {
  const decision = await db
    .selectFrom("routing_decisions")
    .select(["policy_check_run_id as checkRunId", "head_sha as headSha"])
    .where((eb) => eb.and([eb("workspace_id", "=", workspaceId), eb("id", "=", decisionId)]))
    .executeTakeFirst();
  if (!decision || decision.headSha !== headSha) return null;
  return decision.checkRunId;
}

async function findDecisionIdForDelivery(
  db: DatabaseClient,
  workspaceId: string,
  deliveryId: string,
  headSha: string,
): Promise<string | null> {
  const decision = await db
    .selectFrom("routing_decisions")
    .select(["id as decisionId", "head_sha as headSha"])
    .where((eb) => eb.and([eb("workspace_id", "=", workspaceId), eb("delivery_id", "=", deliveryId)]))
    .executeTakeFirst();
  return decision?.headSha === headSha ? decision.decisionId : null;
}

async function findPolicyCheckDecision(
  db: DatabaseClient,
  input: {
    workspaceId: string;
    decisionId: string;
    repositoryId: string;
    pullNumber: number;
    owner: string;
    repo: string;
  },
): Promise<{
  decisionId: string;
  owner: string;
  repo: string;
  headSha: string;
  policyCheckRunId: string | null;
  policyCheckState: "not_started" | "in_progress" | "success" | "failure";
} | null> {
  const decision = await db
    .selectFrom("routing_decisions")
    .select([
      "id as decisionId",
      "repository_id as repositoryId",
      "pull_number as pullNumber",
      "head_sha as headSha",
      "mode",
      "policy_check_run_id as policyCheckRunId",
      "policy_check_state as policyCheckState",
    ])
    .where((eb) => eb.and([
      eb("workspace_id", "=", input.workspaceId),
      eb("id", "=", input.decisionId),
    ]))
    .executeTakeFirst();
  if (
    !decision ||
    decision.repositoryId !== input.repositoryId ||
    decision.pullNumber !== input.pullNumber ||
    decision.headSha === null ||
    decision.mode !== "enforce"
  ) return null;
  return {
    decisionId: decision.decisionId,
    owner: input.owner,
    repo: input.repo,
    headSha: decision.headSha,
    policyCheckRunId: decision.policyCheckRunId,
    policyCheckState: decision.policyCheckState,
  };
}

async function ensureInitialPolicyCheck(input: {
  db: DatabaseClient;
  workspaceId: string;
  adapter: GitHubAdapter;
  checkRun: { owner: string; repo: string; headSha: string };
  decisionId: string;
  appId: number;
  state: "in_progress" | "success" | "failure";
  summary: string;
}): Promise<string> {
  const recordedCheckRunId = await findRecordedPolicyCheckRunId(
    input.db,
    input.workspaceId,
    input.decisionId,
    input.checkRun.headSha,
  );
  if (recordedCheckRunId !== null) return recordedCheckRunId;

  const existing = await input.adapter.findHumanReviewPolicyCheck({
    checkRun: input.checkRun,
    decisionId: input.decisionId,
    appId: input.appId,
  });
  if (existing !== null) {
    await recordPolicyCheck(input.db, input.workspaceId, {
      decisionId: input.decisionId,
      checkRunId: existing.checkRunId,
      state: existing.state,
    });
    return existing.checkRunId;
  }

  const created = await input.adapter.createHumanReviewPolicyCheck({
    checkRun: input.checkRun,
    decisionId: input.decisionId,
    state: input.state,
    summary: input.summary,
  });
  await recordPolicyCheck(input.db, input.workspaceId, {
    decisionId: input.decisionId,
    checkRunId: created.checkRunId,
    state: input.state,
  });
  return created.checkRunId;
}


function toChangedFile(file: unknown): ChangedFileMetadata {
  return {
    path: readString(file, "filename"),
    additions: readNumber(file, "additions"),
    deletions: readNumber(file, "deletions"),
  };
}

function toReviewMetadata(review: {
  userLogin: string;
  userType?: string;
  state: string;
  submittedAt: string | null;
}): ReviewMetadata {
  const actorType = review.userType === undefined || review.userType === "User" ? "human" : "bot";
  return {
    actor: review.userLogin,
    actorType,
    state: review.state.toLowerCase(),
    submittedAt: review.submittedAt,
  };
}

function readString(value: unknown, key: string): string {
  if (typeof value !== "object" || value === null || !(key in value)) return "";
  return String(value[key as keyof typeof value]);
}

function readNumber(value: unknown, key: string): number {
  if (typeof value !== "object" || value === null || !(key in value)) return 0;
  const parsed = Number(value[key as keyof typeof value]);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readNestedString(value: unknown, path: string[]): string {
  let current = value;
  for (const part of path) {
    if (typeof current !== "object" || current === null || !(part in current)) return "";
    current = current[part as keyof typeof current];
  }
  return typeof current === "string" ? current : "";
}

function toSafeInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value) {
    throw new Error("GitHub ID must be a safe decimal integer");
  }
  return parsed;
}

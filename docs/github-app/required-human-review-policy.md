# Required Human-Review Policy

TriagePilot can publish the `triagepilot/human-review-policy` GitHub App check for an enforce-mode pull request. The check makes TriagePilot's risk-based required human-approval count enforceable by a GitHub branch ruleset. Selected reviewers are advisory routing targets; any active individual human approval counts. The check does not replace the repository's other merge policy.

## Prerequisites

Use individual GitHub user handles in `.triagepilot.yml`; team handles such as `@organization/team` are not supported. Configure **Commit statuses: Read and write** (`statuses:write`) and the other App permissions, then subscribe to **Pull request review** events as described in the [GitHub App setup guide](setup.md). Existing installations must approve the permission update or be reinstalled before enforce mode is resumed. The policy check is created only when the trusted base configuration explicitly uses `mode: enforce`.

## Ruleset configuration

For the protected target branch, create or update your GitHub branch ruleset with these settings:

| Ruleset setting | Value |
| --- | --- |
| Require pull request before merging | Required approvals = `0` |
| Require status checks | `triagepilot/human-review-policy` (expected source: **TriagePilot**), CodeRabbit, and CI |
| Require conversation resolution | Optional organization policy |

Set native required approvals to `0`. GitHub's numeric approval requirement is global and cannot represent TriagePilot's conditional per-pull-request count. CodeRabbit and CI remain separate required checks; TriagePilot never evaluates, replaces, or satisfies them.

TriagePilot never creates, edits, or manages this ruleset. Self-hosters choose the protected branches and required checks in GitHub.

Reviewer availability is centrally administered. It may change future selected cohorts and outstanding cohorts without an effective approval, but it cannot expand repository-configured eligibility or revoke an effective GitHub approval. If no eligible replacement is available, or replacement ends in a permanent provider/finalizer failure, TriagePilot keeps the original required count and the required check remains blocking.

## Check lifecycle

- A no-human route completes the check successfully. A branch exclusion is a no-human route: it approves the validated head without risk scoring or reviewer selection and records zero required human approvals.
- Existing active approvals by individual users count toward the required approval total, including approvals that predate TriagePilot or the current head. Bot reviews do not count.
- TriagePilot requests reviewers to guide human attention, but any individual reviewers can satisfy the required approval count.
- A human-review route immediately evaluates GitHub's active review state, then re-evaluates after each later review event. A later request for changes or dismissal from an approving reviewer removes that approval from the total.
- A new pull-request head receives a new policy check and preserves the pull request's active approval total.
- TriagePilot does not re-request reviewers when a pull request receives a new head. A developer must explicitly request another review in GitHub when a follow-up change needs one.
- Empty or partially filled reviewer assignments leave the check in progress. The routing comment explains the shortage, total approval quota, automatically selected reviewers when present, and how to request additional reviews manually in GitHub. Requesting reviews alone does not satisfy the policy.
- Low-risk PRs require no approvals, medium-risk PRs require one, and high-risk PRs require the configured one or two. Assignment shortages and reviewer absences never reduce this quota. Waiting summaries refresh after review events with the remaining approval count, and sufficient existing approvals can satisfy the initial evaluation.
- If no one can provide the required approvals, the PR remains blocked until the quota is met.
- A permanent configuration, authorization, or GitHub API evaluation failure also completes the check as a failure and blocks merge while it remains required.

In enforce mode, replacing an outstanding reviewer request uses **Pull requests: Read and write**. Re-evaluating or failing this policy check uses **Commit statuses: Read and write** (`statuses:write`). Shadow-mode replacement simulations call neither write path. Approve both permissions on an existing App installation before relying on availability replacement under a required ruleset.

The policy check is distinct from the informational `triagepilot/routing` check and from TriagePilot's routing action outcome. The dashboard exposes its state and the selected reviewers without exposing raw review bodies or credentials.

Branch exclusions (`exclude_target_branches` exact names and `exclude_source_branch_patterns` globs) use `triagepilot:ignored`, created in neutral gray with the description “TriagePilot review bypassed by branch exclusion.” This replaces any TriagePilot risk label; a subsequent scored route removes the ignored label. The informational routing check explains the exclusion, and this path adds no routing comment. Shadow mode records the decision without approvals, checks, comments, or label writes. Drafts are still skipped by default, and invalid configuration or a stale head cannot trigger an exclusion approval. Branch names and the trusted base revision are revalidated before exclusion writes; a changed context is rerouted using the current base configuration. A later base-branch edit also triggers routing, including when both branches point at the same commit.

After upgrading, existing enforce-mode exclusions automatically approve matching PRs. Previously skipped PRs require routing recovery or a later routing event; upgrades do not bulk replay them.

Historical failed policy checks remain terminal after an upgrade. Use the administrator dashboard's **Re-run routing** action to evaluate the current PR context and create a fresh decision and check, including on the same head. The earlier failed record is preserved. Missing or malformed stored approval-quota evidence also fails evaluation and requires routing recovery; the selected-reviewer count is never used as a substitute.

## Rerouting and outstanding requests

Manual reruns keep the original risk-based approval requirement. Active individual human approvals count even when the approver is outside configured ownership or currently absent. Dismissed approvals, later changes requested, and bot reviews follow the same active-human-review rules as policy evaluation.

For uncovered slots, routing reuses outstanding individual human requests for configured, available, non-author reviewers before choosing new reviewers. Retained requests stay in the selected cohort even when workloads change, so later absence replacement can find them. An approver cannot also cover a pending slot. Only newly selected reviewers are sent to GitHub; existing requests, including surplus or unsuitable requests, are left untouched.

When approvals already meet the requirement, a rerun requests nobody and initializes the human-review-policy check from actual review state. It does not submit a bot policy approval. Shadow mode continues to record decisions without provider writes. This change does not replay historical decisions or clean up previously accumulated requests.

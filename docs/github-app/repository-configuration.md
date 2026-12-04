# Repository Configuration

The canonical repository configuration path is `.triagepilot.yml` at the repository root. GitHub repositories may retain `.github/triagepilot.yml` as a compatibility fallback. When both files exist, the root file takes precedence. TriagePilot always reads repository configuration from the trusted base revision, never from an unmerged pull-request head.

Missing configuration uses built-in safe defaults in shadow mode. Platforms may also supply workspace or organization configuration. A repository file replaces that configuration unless it opts into inheritance:

Reviewer-availability schedules are deliberately outside this contract. They are centrally administered, workspace- and provider-connection-scoped operational records stored in PostgreSQL. TriagePilot neither reads absences from repository YAML nor writes availability changes back to a repository. Availability may narrow the configured eligible pool at a routing or replacement instant, but it cannot add an owner or fallback reviewer that this file did not make eligible.

| Organization configuration | Repository configuration | Effective configuration |
| --- | --- | --- |
| absent | absent | built-in defaults (`mode: shadow`) |
| present | absent | organization configuration over built-in defaults |
| absent | present, `inheritance` omitted or `false` | repository configuration over built-in defaults |
| present | present, `inheritance` omitted or `false` | repository configuration over built-in defaults; organization values are ignored |
| absent | present, `inheritance: true` | repository configuration over built-in defaults |
| present | present, `inheritance: true` | repository configuration merged over organization configuration, then built-in defaults |

Organization documents use the same field names but may be partial and cannot declare `inheritance`. Repository documents in replacement mode may omit fields that have built-in defaults. `inheritance: true` additionally allows a repository to inherit omitted values from organization configuration. The `inheritance` control is removed before the effective configuration is validated for execution.

```yaml
version: 1
mode: shadow
routing:
  high_risk_reviewers: 2
  exclude_target_branches: ["main", "master"]
  exclude_source_branch_patterns: ["dependabot/**"]
  include_draft_pull_requests: false
risk:
  size:
    high_changed_files: 120
    high_changed_lines: 6000
  thresholds:
    low: 25
    high: 70
  paths:
    - pattern: "src/auth/**"
      weight: 30
      tag: auth
  authors:
    - authors: ["@alex", "@sam"]
      weight: 30
      tag: additional-review
  suppressors:
    - if_all_match: ["docs/**", "*.md", "*.mdx"]
      ceiling: 25
  ai_authorship:
    enabled: true
    modifier: 10
ownership:
  rules:
    - paths: ["src/auth/**"]
      reviewers: ["@sasha"]
  fallback_reviewers: ["@sasha"]
```

[Backlog-aware routing](../operations/analytics.md) compares pending review requests within the eligible ownership pool and preserves owner preference, exclusions, quotas, and default shadow mode. It adds no repository-YAML switch or GitHub permission. The analytics review-minute estimate is page/request state and does not affect this configuration.

## Inheritance and merge rules

Objects merge recursively. Repository scalar values replace organization values. Arrays place repository entries first, followed by organization entries whose normalized keys do not collide:

- `risk.paths` entries are keyed by normalized `pattern`;
- `risk.authors` entries are keyed by the sorted, case-insensitive set of author handles;
- `risk.suppressors` entries are keyed by the sorted, normalized `if_all_match` set;
- `ownership.rules` entries are keyed by the sorted, normalized `paths` set;
- scalar arrays are keyed by their trimmed, lowercase value.

Duplicate keyed entries and normalized duplicate values within one scalar array are invalid and reported at the duplicate entry. Version 1 has no deletion marker: `null` does not remove an inherited value, and empty arrays or objects do not clear inherited entries. Use replacement mode when organization values must be discarded.

Every resolved configuration includes a SHA-256 hash of canonical JSON and leaf-level source attribution (`default`, `organization`, or `repository`). Hashing sorts object keys recursively while retaining effective array order. The dashboard and execution path consume this same resolved result, so the displayed source cannot drift from the value that is executed.

Reviewer values must be individual GitHub user handles such as `@sasha`; organization team handles are not supported. Path patterns use glob syntax.

Reviewer availability is set centrally by the administrator, not in this repository file. It may change future selected cohorts and outstanding cohorts without an effective approval, but it cannot expand this configuration's eligibility or revoke an effective GitHub approval.

Routing is intentionally bounded by risk tier:

- low risk receives a policy approval and requests no human reviewer;
- medium risk requests one human reviewer;
- high risk requests one human reviewer by default, or up to two when `routing.high_risk_reviewers: 2` is set.

`high_risk_reviewers` accepts only `1` or `2`. When equally loaded candidates are available, TriagePilot uses a stable pull-request-specific ordering instead of always favoring the alphabetically first handle. If fewer reviewers are eligible than requested, it records the shortfall and requests only the available reviewers. TriagePilot never requests more than two human reviewers for one decision.

The pull-request author never counts toward this reviewer quota. Reviewers from matching ownership rules are selected first; when author exclusion, reviewer absence, or a small matched ownership set leaves the quota unfilled, TriagePilot supplements the remaining slots from `ownership.fallback_reviewers`. A fallback reviewer never displaces an available reviewer from a matching ownership rule.

In enforce mode, TriagePilot also synchronizes one risk label on each routed pull request: `triagepilot:risk-low`, `triagepilot:risk-medium`, or `triagepilot:risk-high`. It creates these labels with green, amber, and red colors when needed. On a later routing decision it replaces only an older `triagepilot:risk-*` label; labels managed by the repository team are left unchanged. Shadow mode never creates or changes labels.

`exclude_target_branches` accepts exact target branch names and defaults to an empty list. `exclude_source_branch_patterns` accepts source branch glob patterns and also defaults to an empty list. A pull request matching either exclusion bypasses risk scoring and reviewer selection. TriagePilot records a `policy_approval` decision with zero required human approvals, the exclusion type, branch, matching rule, and configuration provenance. If both match, the target exclusion is recorded first. No diffs, commits, reviewer availability, or workload are fetched for this path.

In enforce mode, TriagePilot approves the validated head, completes `triagepilot/human-review-policy` successfully, and publishes an informational routing check with the exclusion reason. It applies the neutral gray `triagepilot:ignored` label, replacing any managed risk label while preserving unrelated labels. Normal routing removes a stale ignored label. Before every exclusion write, the worker revalidates both branches, the trusted base revision, the head, and the draft state, and requires the pull request to remain open. A closed pull request or changed head stops the obsolete action permanently. A changed branch, base revision, or draft state queues fresh routing using the current base configuration and stops further GitHub writes for the obsolete decision. Later base-branch edits also trigger a fresh routing run, even if the commit SHAs are unchanged; title/body edits do not. This path adds no routing comment. Shadow mode records the same intended approval without GitHub writes. Decision history displays **Ignored — risk not evaluated**; analytics treats these decisions as unassessed and excludes them from scored-risk and savings calculations.

For example, `exclude_target_branches: ["main"]` automatically approves release pull requests from `develop` into `main` in enforce mode; `exclude_source_branch_patterns: ["dependabot/**"]` does the same for matching Dependabot branches. Source exclusions are opt-in for each repository. Existing enforce-mode exclusions adopt automatic approval after upgrading; use [routing recovery](../troubleshooting/jobs.md) for previously skipped PRs. There is no automatic bulk replay.

Draft pull requests are silently skipped by default: TriagePilot does not score them, select reviewers, store a decision, or make a GitHub write. Set `routing.include_draft_pull_requests: true` to route drafts normally. When the default is retained, GitHub's `ready_for_review` event routes the pull request using the trusted base configuration at that time.

An administrator-triggered routing recovery uses the same contract. It fetches the pull request's current base, head, and draft state, then queues a fresh operator routing run. The worker resolves this file from the current trusted base when it processes that job; recovery does not snapshot, copy, or edit repository configuration through the operations UI.

The only accepted mode values are `shadow` and `enforce`. In the OSS self-hosted composition, only a trusted repository document can authorize writes. Organization-only `mode: enforce` is forced to shadow; a repository using `inheritance: true` may deliberately inherit organization enforce because the trusted repository document opted into that policy. TriagePilot never reads this policy from the unmerged head commit, so a pull request cannot enable writes for itself. Missing configuration stays in shadow mode; invalid effective configuration records a configuration-failure decision and performs no write. Follow the [rollout guide](../operations/shadow-to-enforce.md) before enabling enforce mode.

## Required human-review policy

In enforce mode, `triagepilot/human-review-policy` requires the number of individual human approvals determined by the risk tier: one for medium risk and the configured one or two for high risk. TriagePilot may request selected reviewers, but they are not an approval cohort. Any active individual approval on the pull request counts, including approval that predates TriagePilot; a later request for changes or dismissal from that reviewer removes it. New commits preserve active approvals and do not trigger automatic reviewer re-requests; developers request a fresh review manually in GitHub when needed. The check succeeds for a no-human route and when the required count is met. It remains in progress while more approvals are needed, and fails when a human-review route has no eligible individual reviewer or TriagePilot reaches a permanent evaluation failure. Team reviewer targets are invalid and result in no GitHub writes.

Use the [required human-review policy guide](required-human-review-policy.md) to configure this check in a GitHub ruleset. Subscribe the GitHub App to `Pull request review` events as described in the [setup guide](setup.md); those events trigger the policy re-evaluation.

## Size-based risk scoring

TriagePilot counts changed files and sums additions plus deletions, excluding test files from both counts. File scoring divides the file count by the interval and rounds up to a whole number. It multiplies that number by the points per interval and applies the file cap. Line scoring awards its points once when the changed-line count reaches the threshold.

| Setting | Default | Accepted values |
| --- | ---: | --- |
| `risk.size.file_scoring.interval` | 5 | Positive safe integer |
| `risk.size.file_scoring.points_per_interval` | 5 | Integer from 0 to 100 |
| `risk.size.file_scoring.cap` | 20 | Integer from 0 to 100 |
| `risk.size.line_scoring.threshold` | 200 | Positive safe integer |
| `risk.size.line_scoring.points` | 15 | Integer from 0 to 100 |

```yaml
risk:
  size:
    file_scoring:
      interval: 10
      points_per_interval: 4
      cap: 12
    line_scoring:
      threshold: 400
      points: 8
```

With this example, 11 non-test files earn 8 points and 400 non-test changed lines earn another 8 points before other rules apply. A zero file cap or zero points per interval disables file scoring. Zero line points disables line scoring. Disabled components are omitted from the score breakdown.

With `inheritance: true`, each repository setting, including an explicit zero, overrides the corresponding organization value. Omitted settings inherit organization values where available, then use the built-in defaults. In replacement mode, omitted settings use the built-in defaults.

The separate automatic thresholds `risk.size.high_changed_files` and `risk.size.high_changed_lines` default to 100 non-test files and 5,000 non-test changed lines. Reaching either forces high risk and bypasses suppressors, even when both point components are disabled. Below those thresholds, size points follow the usual total-score cap of 100, suppressors, and tier thresholds.

New routing decisions include all five settings in their configuration hash. A retry of a decision recorded before these settings were introduced keeps its original hash when the current policy is equivalent.

## Author risk rules

`risk.authors` assigns a weight to one or more individual GitHub accounts. A rule matches the pull request author case-insensitively and adds its weight once to the total risk score. Rules with overlapping author lists each add their weight. Authors not listed add no points. Each rule requires a nonempty `authors` list of `@handles`, an integer `weight` from 0 to 100, and a nonempty `tag`. The default is an empty list.

When inheriting organization configuration, a repository rule replaces an organization rule only when their complete author sets match, regardless of ordering or case. Other groups remain and may overlap. Existing thresholds, score caps and suppressors apply, so a matching rule does not guarantee human review. Configuration is read from the trusted base revision.

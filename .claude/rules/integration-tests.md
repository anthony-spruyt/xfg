---
paths: [packages/xfg/test/integration/**/*, packages/xfg/test/fixtures/integration-*, .github/workflows/ci.yaml, .github/workflows/ci-repo.yaml, .github/workflows/_integration-tests.yaml, .github/scripts/*]
---

# Integration Test Guidelines

## Ephemeral Repo Pattern

All GitHub integration tests use **ephemeral repos** with unique names per run. No persistent test repos exist.

### CLI Tests

Each CLI test file creates its own ephemeral repo in `before()` and deletes it in `after()`. Configs are written inline via `writeConfig()` (from `packages/xfg/test/integration/test-helpers.ts`):

```typescript
const OWNER = "spruyt-labs";
let repoName: string;
let testRepo: string;

before(async () => {
  repoName = generateRepoName("<purpose>");
  testRepo = `${OWNER}/${repoName}`;
  await createRepo(OWNER, repoName);
});

after(async () => {
  await deleteRepo(OWNER, repoName);
});
```

### Action Tests

Action jobs use `create-ephemeral-repo-config.sh --fixture` to generate configs from templates with `OWNER/REPO_PLACEHOLDER` substitution. Cleanup uses `delete-ephemeral-repo.sh` with `if: always()`.

### Lifecycle Tests

Lifecycle tests (create/fork/migrate) create and delete repos as part of their test logic. Use `generateRepoName("lifecycle")` for unique names.

## Key Rules

- **All tests use `gh repo create` / `gh repo delete`** for ephemeral repos
- **Never reuse a deleted repo name** - GitHub has eventual consistency; use unique timestamp+random names
- **Never share a repo** between two test jobs
- An integration test for a fix must assert something only the fixed code path produces; check that no later step in the same run would make it pass without the fix
- Inline configs via `writeConfig()` (from `packages/xfg/test/integration/test-helpers.ts`) - no static fixture files for CLI tests
- Action fixture templates use `OWNER/REPO_PLACEHOLDER` placeholder
- All GitHub jobs use `GH_PAT_ORG` secret; the ADO and GitLab jobs use `AZURE_DEVOPS_EXT_PAT` and `GITLAB_TOKEN`. All integration secrets are stored only in the `integration` and `integration-main` environments, and every job that reads one runs in one of them with `deployment: false`: lanes in `_integration-tests.yaml` use `environment: ${{ inputs.environment }}`, and the main-only cleanup jobs use `integration-main` directly (enforced by `test/unit/ci/integration-workflow.test.ts`, which also treats `secrets['NAME']` and `secrets: inherit` into a workflow outside this repo as reads; a local called workflow's jobs are checked themselves)
- A reusable workflow sees an environment secret only when the caller passes it by name, even if the caller has no value for it: every secret `_integration-tests.yaml` uses must be declared in its `workflow_call.secrets` and passed by `ci-repo.yaml` (enforced by `test/unit/ci/integration-workflow.test.ts`)
- **No concurrency groups** on GitHub jobs (ephemeral repos can't collide)
- **No `needs` between GitHub jobs**: approval is per waiting job, so a chained job asks the owner again. Add new suites as steps in an existing lane, or as a new parallel lane when the critical path needs it
- Every lane that uses `GH_PAT_ORG` records its rate-limit headroom with `rate-limit-summary.sh start` and `end` (enforced by `test/unit/ci/integration-workflow.test.ts`). `test-helpers.ts` also writes per-process request counts to the job summary
- `github.test.ts` is split across lanes with `XFG_TEST_SHARD` (`1/2`, `2/2`). Add shards as whole sets; the unit test checks each suite's shards are complete
- `exec()` in `test-helpers.ts` paces GitHub reads, mutations and content-creating calls separately, under a per-process secondary-limit budget sized for 8 lanes on one PAT. The budget excludes xfg's own CLI requests and non-GitHub tools. Revisit it, using the rate-limit summaries, before adding lanes
- Every environment job runs `require-env-secrets.sh` before any step that uses a secret, listing each environment secret it uses; `test/unit/ci/integration-workflow.test.ts` enforces this and `timeout-minutes` on every lane; the one exception is a harden-runner step 0 (the shared `anthony-spruyt/repo-operator/.github/actions/harden-runner` action or a direct `step-security/harden-runner` step), whose secret references (an egress allow-list entry) must still be listed in the preflight
- ADO and GitLab jobs use persistent repos with cross-run concurrency groups. A PR job waiting for approval holds its group: main's job waits behind it, and a third run in the group cancels the waiting one. Approve or reject PR runs promptly

## CI Workflow

- `ci.yaml` (synced from repo-operator) runs `lint`, then `repo`, which calls `ci-repo.yaml` (`check-changes`, `build`, `integration-tests`), plus `image` and `sonar`, then `summary`. The `ci-repo.yaml` jobs show as `repo / <job>`, and `summary / Check Results` is the one required check
- A label never starts a `CI` run. Adding `run-integration` makes `label-rerun.yaml` (synced from repo-operator) re-run the PR's `CI` run, and `check-changes` reads the PR's labels from the API, because a re-run gets the original event (enforced by `test/unit/ci/integration-workflow.test.ts`)
- Integration tests always run on `push` to `main` (when source changes detected), using the `integration-main` environment (main branch only, no approval)
- On PRs, integration tests only run when:
  - The PR has the `run-integration` label, OR
  - Integration test files (`packages/xfg/test/integration/`) are in the PR diff
- PR runs use the `integration` environment: the owner approves once per run, then all lanes start together. Merge-queue and fork PRs skip integration
- GitHub tests run in 6 parallel lanes plus the action lane, sized to stay under API secondary rate limits

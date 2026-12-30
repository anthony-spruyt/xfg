import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);
const PREFLIGHT = ".github/scripts/require-env-secrets.sh";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}

interface Job {
  environment?: { name: string; deployment?: boolean } | string;
  "timeout-minutes"?: number;
  env?: Record<string, string>;
  steps: Step[];
}

function jobs(workflow: string): [string, Job][] {
  const parsed = parse(
    readFileSync(join(repoRoot, ".github/workflows", workflow), "utf-8")
  ) as { jobs: Record<string, Job> };
  return Object.entries(parsed.jobs);
}

function runsAiSuite(job: Job): boolean {
  return job.steps.some((step) => step.run?.includes("github-ai.test.ts"));
}

const SECRET_REF =
  /secrets(?:\.([A-Za-z0-9_]+)|\[\s*['"]([A-Za-z0-9_]+)['"]\s*\])/g;

function secretRefs(text: string): string[] {
  return [...text.matchAll(SECRET_REF)].map((match) => match[1] ?? match[2]);
}

function secretsUsed(steps: Step[]): Set<string> {
  const names = new Set<string>();
  for (const step of steps) {
    const values = [
      ...Object.values(step.env ?? {}),
      ...Object.values(step.with ?? {}),
    ];
    for (const value of values) {
      for (const name of secretRefs(String(value))) names.add(name);
    }
  }
  return names;
}

const SHARED_HARDEN_RUNNER =
  "anthony-spruyt/repo-operator/.github/actions/harden-runner@";

const SHARED_HARDEN_RUNNER_INPUTS = [
  "allowed-endpoints",
  "disable-sudo-and-containers",
];

function isSharedHardenRunner(step: Step): boolean {
  return step.uses?.startsWith(SHARED_HARDEN_RUNNER) ?? false;
}

// Harden Runner is exempt from the preflight ordering only as step 0; its secret use only feeds an allow-list
function isHardenRunner(step: Step): boolean {
  return (
    isSharedHardenRunner(step) ||
    (step.uses?.startsWith("step-security/harden-runner@") ?? false)
  );
}

// setup-node downloads Node from here when the runner image's tool cache lacks that version
const SETUP_NODE_DOWNLOAD_HOST = "release-assets.githubusercontent.com:443";

function localActionSteps(uses: string): Step[] {
  const file = ["action.yml", "action.yaml"]
    .map((name) => join(repoRoot, uses, name))
    .find(existsSync);
  if (!file) return [];
  const action = parse(readFileSync(file, "utf-8")) as {
    runs?: { steps?: Step[] };
  };
  return action.runs?.steps ?? [];
}

function runsSetupNode(step: Step): boolean {
  if (step.uses?.startsWith("actions/setup-node@")) return true;
  if (!step.uses?.startsWith("./")) return false;
  return localActionSteps(step.uses).some(runsSetupNode);
}

function exemptStep(steps: Step[]): number {
  return steps.length > 0 && isHardenRunner(steps[0]) ? 0 : -1;
}

function firstSecretUse(steps: Step[], preflightIndex: number): number {
  const exempt = exemptStep(steps);
  return steps.findIndex(
    (step, i) =>
      i !== preflightIndex && i !== exempt && secretsUsed([step]).size > 0
  );
}

function secretsAfterPreflight(steps: Step[], preflightIndex: number) {
  const exempt = exemptStep(steps);
  return secretsUsed([
    ...(exempt >= 0 && exempt < preflightIndex ? [steps[exempt]] : []),
    ...steps.slice(preflightIndex + 1),
  ]);
}

function strings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (node === null || typeof node !== "object") return [];
  return Object.values(node).flatMap(strings);
}

// `secrets: inherit` hands every secret to a reusable workflow, so it reads them all
function reads(node: unknown, secret: string): boolean {
  if ((node as { secrets?: unknown } | undefined)?.secrets === "inherit") {
    return true;
  }
  return strings(node).some((value) => secretRefs(value).includes(secret));
}

describe("secret reference matching", () => {
  for (const [name, node] of Object.entries({
    "dot syntax": { env: { A: "${{ secrets.GITLAB_TOKEN }}" } },
    "single-quoted index": { env: { A: "${{ secrets['GITLAB_TOKEN'] }}" } },
    "double-quoted index": { env: { A: '${{ secrets[ "GITLAB_TOKEN" ] }}' } },
    "secrets: inherit": {
      uses: "./.github/workflows/x.yaml",
      secrets: "inherit",
    },
  })) {
    test(`reads() sees ${name}`, () => {
      assert.equal(reads(node, "GITLAB_TOKEN"), true);
    });
  }

  test("reads() ignores other secrets", () => {
    assert.equal(
      reads({ env: { A: "${{ secrets['GITLAB_TOKEN_2'] }}" } }, "GITLAB_TOKEN"),
      false
    );
  });

  test("secretsUsed() sees index syntax", () => {
    assert.deepEqual(
      [...secretsUsed([{ env: { A: "${{ secrets['GH_PAT_ORG'] }}" } }])],
      ["GH_PAT_ORG"]
    );
  });
});

describe("harden-runner exemption", () => {
  const harden: Step = {
    uses: "step-security/harden-runner@abc",
    with: { "allowed-endpoints": "${{ secrets.HOST }}" },
  };
  const preflight: Step = { run: PREFLIGHT };
  const user: Step = { env: { A: "${{ secrets.TOKEN }}" } };

  test("applies when harden-runner is step 0", () => {
    assert.equal(exemptStep([harden, preflight]), 0);
  });

  test("applies when the shared action is step 0", () => {
    assert.equal(
      exemptStep([
        { ...harden, uses: `${SHARED_HARDEN_RUNNER}abc` },
        preflight,
      ]),
      0
    );
  });

  test("does not apply when harden-runner is not step 0", () => {
    assert.equal(exemptStep([user, harden, preflight]), -1);
    assert.equal(exemptStep([preflight, harden]), -1);
  });

  test("its secrets count as used", () => {
    assert.deepEqual(
      [...secretsAfterPreflight([harden, preflight, user], 1)].sort(),
      ["HOST", "TOKEN"]
    );
  });

  test("a later harden-runner is not exempt and counts as a first use", () => {
    assert.equal(firstSecretUse([user, harden, preflight], 2), 0);
    assert.equal(firstSecretUse([preflight, harden], 0), 1);
  });
});

const environmentJobs = [
  ...jobs("_integration-tests.yaml"),
  ...jobs("cleanup-test-repos.yaml"),
].filter(([, job]) => job.environment !== undefined);

describe("environment-gated jobs", () => {
  test("exist", () => {
    assert.ok(environmentJobs.length >= 11, "expected 9 lanes + 2 cleanups");
  });

  for (const [name, job] of environmentJobs) {
    test(`${name} checks its environment secrets before using them`, () => {
      const index = job.steps.findIndex((step) =>
        step.run?.includes(PREFLIGHT)
      );
      assert.ok(index >= 0, `${name} has no preflight step`);

      const firstUse = firstSecretUse(job.steps, index);
      assert.ok(
        firstUse === -1 || index < firstUse,
        `${name}: preflight must run before the first step using a secret`
      );

      const preflight = job.steps[index];
      const checked = secretsUsed([preflight]);
      const used = secretsAfterPreflight(job.steps, index);
      for (const secret of used) {
        assert.ok(checked.has(secret), `${name}: preflight skips ${secret}`);
        assert.equal(
          preflight.env?.[secret],
          `\${{ secrets.${secret} }}`,
          `${name}: ${secret} must be passed under its own name`
        );
        assert.match(
          preflight.run ?? "",
          new RegExp(`\\b${secret}\\b`),
          `${name}: preflight does not name ${secret}`
        );
      }
    });
  }
});

interface CallerJob {
  uses?: string;
  secrets?: unknown;
}

function inheritsIntoRemote(job: CallerJob): boolean {
  return job.secrets === "inherit" && !job.uses?.startsWith("./");
}

describe("inherited secrets", () => {
  test("into a workflow outside this repo count as reads", () => {
    assert.equal(
      inheritsIntoRemote({
        uses: "o/r/.github/workflows/x.yaml@sha",
        secrets: "inherit",
      }),
      true
    );
  });

  test("into a local workflow are checked through its own jobs", () => {
    assert.equal(
      inheritsIntoRemote({
        uses: "./.github/workflows/ci-repo.yaml",
        secrets: "inherit",
      }),
      false
    );
  });
});

const EXTERNAL_PLATFORM_SECRETS = ["AZURE_DEVOPS_EXT_PAT", "GITLAB_TOKEN"];
// Reusable lanes take the environment as an input; standalone workflows run on main only
const GATED_ENVIRONMENTS = ["${{ inputs.environment }}", "integration-main"];

describe("ADO and GitLab credentials", () => {
  const workflowFiles = readdirSync(join(repoRoot, ".github/workflows"))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();
  const readers = workflowFiles.flatMap((file) =>
    jobs(file)
      // Jobs that call a reusable workflow have no steps; the called jobs are checked
      // instead, unless the caller inherits secrets into a workflow outside this repo
      .filter(
        ([, job]) =>
          Array.isArray(job.steps) || inheritsIntoRemote(job as CallerJob)
      )
      .map(([name, job]): [string, Job, string[]] => [
        `${file}: ${name}`,
        job,
        EXTERNAL_PLATFORM_SECRETS.filter((secret) => reads(job, secret)),
      ])
      .filter(([, , secrets]) => secrets.length > 0)
  );

  test("are read by the ADO, GitLab and lifecycle lanes", () => {
    const names = readers.map(([name]) => name);
    for (const lane of [
      "integration-test-cli-sync-ado-pat",
      "integration-test-cli-sync-gitlab-pat",
      "integration-test-github-lifecycle",
    ]) {
      assert.ok(
        names.includes(`_integration-tests.yaml: ${lane}`),
        `${lane} no longer reads ADO/GitLab credentials`
      );
    }
  });

  for (const [name, job, secrets] of readers) {
    test(`${name} reads ${secrets.join(", ")} only behind the integration environment`, () => {
      assert.ok(
        typeof job.environment === "object" &&
          GATED_ENVIRONMENTS.includes(job.environment.name) &&
          job.environment.deployment === false,
        `${name} must run in the integration environment with deployment: false`
      );

      const steps = job.steps ?? [];
      const index = steps.findIndex((step) => step.run?.includes(PREFLIGHT));
      assert.ok(index >= 0, `${name} has no preflight step`);
      const preflight = steps[index];
      for (const secret of secrets) {
        assert.ok(
          !reads(job.env, secret),
          `${name}: ${secret} must not be in job-level env, which runs before the preflight`
        );
        assert.equal(
          preflight.env?.[secret],
          `\${{ secrets.${secret} }}`,
          `${name}: preflight does not receive ${secret}`
        );
        assert.match(
          preflight.run ?? "",
          new RegExp(`\\b${secret}\\b`),
          `${name}: preflight does not name ${secret}`
        );
        const firstUse = steps.findIndex(
          (step, i) => i !== index && reads(step, secret)
        );
        assert.ok(
          firstUse === -1 || index < firstUse,
          `${name}: preflight must run before the first step using ${secret}`
        );
      }
    });
  }
});

interface Workflow {
  on: { workflow_call?: { secrets?: Record<string, unknown> } };
  jobs: Record<string, Job & { secrets?: Record<string, string> }>;
}

function workflow(name: string): Workflow {
  return parse(
    readFileSync(join(repoRoot, ".github/workflows", name), "utf-8")
  ) as Workflow;
}

describe("integration workflow secrets", () => {
  const called = workflow("_integration-tests.yaml");
  const declared = Object.keys(called.on.workflow_call?.secrets ?? {});
  const passed =
    workflow("ci-repo.yaml").jobs["integration-tests"].secrets ?? {};

  test("every secret the lanes use is declared", () => {
    const used = new Set<string>();
    for (const job of Object.values(called.jobs)) {
      for (const secret of secretsUsed(job.steps)) used.add(secret);
    }
    for (const secret of used) {
      assert.ok(declared.includes(secret), `${secret} is not declared`);
    }
  });

  // A called workflow only sees secrets its caller passes, environment secrets included
  for (const secret of declared) {
    test(`ci-repo.yaml passes ${secret} by name`, () => {
      assert.equal(passed[secret], `\${{ secrets.${secret} }}`);
    });
  }
});

describe("ci.yaml", () => {
  const ci = parse(
    readFileSync(join(repoRoot, ".github/workflows/ci.yaml"), "utf-8")
  ) as {
    on: { pull_request: { types?: string[] } };
    jobs: Record<
      string,
      CallerJob & { needs?: string[]; if?: string; permissions?: unknown }
    >;
  };
  // GitHub judges a required check by the newest run, so a run started by a label would replace the result
  test("a label never starts a run", () => {
    assert.ok(!ci.on.pull_request.types?.includes("labeled"));
  });

  test("repo runs ci-repo.yaml after lint with inherited secrets", () => {
    const repo = ci.jobs.repo;
    assert.equal(repo.uses, "./.github/workflows/ci-repo.yaml");
    assert.deepEqual(repo.needs, ["lint"]);
    assert.equal(repo.secrets, "inherit");
    assert.deepEqual(repo.permissions, {
      contents: "read",
      "pull-requests": "read",
    });
  });

  test("image runs the shared _images.yaml after lint and repo", () => {
    const image = ci.jobs.image;
    assert.match(
      image.uses ?? "",
      /^anthony-spruyt\/repo-operator\/\.github\/workflows\/_images\.yaml@[0-9a-f]{40}$/
    );
    assert.deepEqual(image.needs, ["lint", "repo"]);
    assert.deepEqual(image.permissions, { contents: "read" });
  });

  test("sonar runs the shared _sonar-new-issues.yaml without permissions", () => {
    const sonar = ci.jobs.sonar;
    assert.match(
      sonar.uses ?? "",
      /^anthony-spruyt\/repo-operator\/\.github\/workflows\/_sonar-new-issues\.yaml@[0-9a-f]{40}$/
    );
    assert.equal(sonar.needs, undefined);
    assert.deepEqual(sonar.permissions, {});
  });

  test("summary judges lint, repo, image and sonar even when they fail", () => {
    assert.deepEqual(ci.jobs.summary.needs, ["lint", "repo", "image", "sonar"]);
    assert.equal(ci.jobs.summary.if, "always()");
  });

  test("summary needs every other job", () => {
    const needs = ci.jobs.summary.needs ?? [];
    for (const name of Object.keys(ci.jobs).filter((n) => n !== "summary")) {
      assert.ok(needs.includes(name), `summary does not need ${name}`);
    }
  });
});

describe("check-changes run-integration label", () => {
  const job = workflow("ci-repo.yaml").jobs["check-changes"] as Job & {
    permissions?: unknown;
  };
  const step = job.steps.find(
    (candidate) => candidate.name === "Check for integration-relevant changes"
  );

  // The label label-rerun.yaml re-runs CI for, so the two cannot drift apart
  function label(): string {
    const rerun = workflow("label-rerun.yaml").jobs.rerun as Job & {
      if: string;
    };
    const name = /github\.event\.label\.name == '([^']+)'/.exec(rerun.if)?.[1];
    assert.ok(name, "label-rerun.yaml names no label");
    return name;
  }

  // Runs the step on a change outside the package, so only the label can turn anything on
  function check(event: string, labels: string[], ghFails = false) {
    const dir = mkdtempSync(join(tmpdir(), "check-changes-"));
    const output = join(dir, "output");
    const calls = join(dir, "calls");
    writeFileSync(output, "");
    writeFileSync(calls, "");
    writeFileSync(join(dir, "git"), "#!/bin/sh\necho README.md\n", {
      mode: 0o755,
    });
    writeFileSync(
      join(dir, "gh"),
      [
        "#!/bin/sh",
        'echo "$*" >>"$FAKE_CALLS"',
        'if [ -n "$FAKE_FAIL" ]; then echo "gh: HTTP 502" >&2; exit 1; fi',
        '[ "$1 $2 $3" = "api --paginate repos/o/r/issues/7/labels" ] || exit 1',
        'printf "%b" "$FAKE_LABELS"',
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    const result = spawnSync("/bin/bash", ["-e", "-c", step?.run ?? ""], {
      encoding: "utf-8",
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        BASE_REF: "main",
        COMMIT_SHA: "head",
        EVENT_NAME: event,
        HEAD_REF: "feat",
        IS_FORK: "false",
        REPO: "o/r",
        PR_NUMBER: event === "pull_request" ? "7" : "",
        GITHUB_OUTPUT: output,
        FAKE_CALLS: calls,
        FAKE_FAIL: ghFails ? "1" : "",
        FAKE_LABELS: labels.map((name) => `${name}\\n`).join(""),
      },
    });
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      outputs: readFileSync(output, "utf-8").trim(),
      calls: readFileSync(calls, "utf-8"),
    };
  }

  test("a PR that has the label, read from the API, builds and runs integration tests", () => {
    const result = check("pull_request", ["blocked", label()]);

    assert.equal(result.status, 0, result.log);
    assert.equal(
      result.outputs,
      "build-needed=true\nintegration-needed=true",
      result.log
    );
  });

  test("a PR without that exact label skips both", () => {
    const result = check("pull_request", ["blocked", `${label()}-later`]);

    assert.equal(result.status, 0, result.log);
    assert.equal(
      result.outputs,
      "build-needed=false\nintegration-needed=false",
      result.log
    );
  });

  test("a failed label lookup fails the step, so it never skips the tests by mistake", () => {
    const result = check("pull_request", [], true);

    assert.notEqual(result.status, 0, result.log);
    assert.equal(result.outputs, "");
  });

  test("a push looks up no labels", () => {
    const result = check("push", []);

    assert.equal(result.status, 0, result.log);
    assert.equal(result.calls, "");
  });

  test("the step can call the API, with permission to read the PR's labels", () => {
    assert.deepEqual(job.permissions, {
      contents: "read",
      "pull-requests": "read",
    });
    assert.equal(step?.env?.GH_TOKEN, "${{ github.token }}");
    assert.equal(step?.env?.REPO, "${{ github.repository }}");
    assert.equal(
      step?.env?.PR_NUMBER,
      "${{ github.event.pull_request.number }}"
    );
  });
});

describe("integration lanes", () => {
  const lanes = jobs("_integration-tests.yaml");

  const aiLane = lanes.find(([, job]) => runsAiSuite(job));

  test("the AI lane blocks egress except for an allow-list", () => {
    assert.ok(aiLane, "no lane runs github-ai.test.ts");
    const [name, job] = aiLane;
    const harden = job.steps.find(isHardenRunner);
    assert.ok(harden, `${name} has no Harden Runner step`);
    assert.equal(harden.with?.["egress-policy"], "block");
    assert.equal(String(harden.with?.["disable-telemetry"]), "true");

    const allowed = String(harden.with?.["allowed-endpoints"]).split(/\s+/);
    for (const endpoint of [
      "github.com:443",
      "api.github.com:443",
      "codeload.github.com:443",
      "registry.npmjs.org:443",
      "results-receiver.actions.githubusercontent.com:443",
    ]) {
      assert.ok(
        allowed.includes(endpoint),
        `${name} does not allow ${endpoint}`
      );
    }
  });

  test("the AI lane allows the gateway host only through the LITELLM_HOST secret", () => {
    assert.ok(aiLane, "no lane runs github-ai.test.ts");
    const harden = aiLane[1].steps.find(isHardenRunner);
    const allowed = String(harden?.with?.["allowed-endpoints"]);
    assert.match(
      allowed,
      /secrets\.LITELLM_HOST != '' && format\('\{0\}:443', secrets\.LITELLM_HOST\) \|\| ''/
    );
    assert.doesNotMatch(allowed, /openrouter/i);
  });

  for (const [name, job] of lanes) {
    test(`${name} has a timeout`, () => {
      assert.ok(
        Number.isInteger(job["timeout-minutes"]),
        `${name} has no timeout-minutes`
      );
    });
  }

  const RATE_LIMIT = ".github/scripts/rate-limit-summary.sh";
  for (const [name, job] of lanes.filter(([, job]) =>
    secretsUsed(job.steps).has("GH_PAT_ORG")
  )) {
    test(`${name} records GH_PAT_ORG rate-limit headroom at start and end`, () => {
      for (const phase of ["start", "end"]) {
        assert.ok(
          job.steps.some(
            (step) =>
              step.run?.includes(`${RATE_LIMIT} ${phase} `) &&
              step.env?.GH_TOKEN === "${{ secrets.GH_PAT_ORG }}"
          ),
          `${name} has no GH_PAT_ORG rate-limit ${phase} step`
        );
      }
    });
  }

  test("sharded lanes cover every shard of their suite exactly once", () => {
    const shards = new Map<string, string[]>();
    for (const [, job] of lanes) {
      for (const step of job.steps) {
        const shard = step.env?.XFG_TEST_SHARD;
        if (!shard || !step.run) continue;
        shards.set(step.run, [...(shards.get(step.run) ?? []), shard]);
      }
    }
    assert.ok(shards.size > 0, "no lane sets XFG_TEST_SHARD");
    for (const [run, seen] of shards) {
      const total = Number(seen[0].split("/")[1]);
      const expected = Array.from(
        { length: total },
        (_, i) => `${i + 1}/${total}`
      );
      assert.deepEqual(
        [...seen].sort(),
        expected,
        `${run}: ${seen.join(", ")}`
      );
    }
  });
});

describe("harden-runner", () => {
  const aiLane = jobs("_integration-tests.yaml").find(([, job]) =>
    runsAiSuite(job)
  );
  const direct = [`_integration-tests.yaml: ${aiLane?.[0]}`];
  const workflowFiles = readdirSync(join(repoRoot, ".github/workflows"))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();
  const hardened = workflowFiles.flatMap((file) =>
    jobs(file)
      .filter(([, job]) => Array.isArray(job.steps))
      .flatMap(([name, job]): [string, Step][] =>
        job.steps
          .filter(isHardenRunner)
          .map((step): [string, Step] => [`${file}: ${name}`, step])
      )
  );

  test("guards at least one job", () => {
    assert.ok(hardened.length > 0);
  });

  for (const [name, step] of hardened) {
    test(`${name} allows an allow-list of endpoints`, () => {
      assert.ok(
        String(step.with?.["allowed-endpoints"] ?? "").trim().length > 0,
        `${name} allows no endpoints`
      );
    });

    test(`${name} uses the shared action or blocks egress directly`, () => {
      if (isSharedHardenRunner(step)) {
        assert.match(step.uses ?? "", /@[0-9a-f]{40}$/);
        assert.deepEqual(
          Object.keys(step.with ?? {}).filter(
            (key) => !SHARED_HARDEN_RUNNER_INPUTS.includes(key)
          ),
          [],
          `${name} passes inputs the shared action does not take`
        );
      } else {
        assert.ok(
          direct.includes(name),
          `${name} calls harden-runner directly`
        );
        assert.equal(step.with?.["egress-policy"], "block");
      }
    });
  }

  const setupNodeJobs = workflowFiles.flatMap((file) =>
    jobs(file)
      .filter(
        ([, job]) =>
          Array.isArray(job.steps) &&
          job.steps.some(isHardenRunner) &&
          job.steps.some(runsSetupNode)
      )
      .map(([name, job]): [string, Job] => [`${file}: ${name}`, job])
  );

  test("guards the lanes that reach setup-node through the local action", () => {
    assert.ok(
      setupNodeJobs.some(([name]) => name.startsWith("_integration-tests.yaml"))
    );
  });

  for (const [name, job] of setupNodeJobs) {
    test(`${name} allows the host setup-node downloads Node from`, () => {
      const allowed = new Set(
        String(
          job.steps.find(isHardenRunner)?.with?.["allowed-endpoints"]
        ).split(/\s+/)
      );
      assert.ok(
        allowed.has(SETUP_NODE_DOWNLOAD_HOST),
        `${name} does not allow ${SETUP_NODE_DOWNLOAD_HOST}`
      );
    });
  }
});

import { test, describe } from "node:test";
import { strict as assert } from "node:assert";
import {
  AiChangeDescriber,
  buildUserPrompt,
  isConventionalSubject,
  parseDescription,
} from "../../../src/ai/change-describer.js";
import type {
  AiOptions,
  IAiClient,
  JsonSchema,
} from "../../../src/ai/types.js";
import type { FileChangeDetail } from "../../../src/sync/types.js";

interface Call {
  system: string;
  user: string;
  schema?: JsonSchema;
}

function fakeClient(responses: Array<string | Error>): {
  client: IAiClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      async complete(system, user, schema) {
        calls.push({ system, user, schema });
        const next = responses.shift() ?? responses[responses.length - 1];
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
}

function fakeLog() {
  const warnings: string[] = [];
  return {
    warnings,
    log: { debug() {}, warn: (m: string) => warnings.push(m) },
  };
}

const OPTIONS: AiOptions = { provider: "anthropic" };

const FILES: FileChangeDetail[] = [
  {
    path: ".github/workflows/ci.yaml",
    action: "update",
    diffLines: [
      "@@ -1,1 +1,1 @@",
      "-uses: actions/checkout@v4",
      "+uses: actions/checkout@v5",
    ],
  },
];

const VALID = JSON.stringify({
  subject: "ci(workflows): pin actions/checkout to v5",
  body: "Bumps checkout from v4 to v5.",
  prSummary: "Updates the CI workflow to use actions/checkout v5.",
});

const TOO_LONG_SUBJECT = `ci(workflows): ${"x".repeat(58)}`;
const TOO_LONG = JSON.stringify({ subject: TOO_LONG_SUBJECT, prSummary: "s" });

describe("isConventionalSubject", () => {
  test("accepts valid subjects", () => {
    for (const s of [
      "feat: add thing",
      "fix(api): handle null",
      "build(devcontainer): bump node to 22",
      "chore!: drop node 18",
      "ci(workflows)!: require checks",
      "revert: undo x",
    ]) {
      assert.ok(isConventionalSubject(s), s);
    }
  });

  test("rejects invalid subjects", () => {
    for (const s of [
      "update stuff",
      "Feat: add thing",
      "feature: add thing",
      "fix:missing space",
      "fix: ",
      "fix(): empty scope",
      `feat: ${"x".repeat(80)}`,
      "fix: line\nbreak",
    ]) {
      assert.ok(!isConventionalSubject(s), s);
    }
  });
});

describe("parseDescription", () => {
  test("parses valid JSON", () => {
    assert.deepEqual(parseDescription(VALID), {
      subject: "ci(workflows): pin actions/checkout to v5",
      body: "Bumps checkout from v4 to v5.",
      prSummary: "Updates the CI workflow to use actions/checkout v5.",
    });
  });

  test("strips a markdown code fence", () => {
    const result = parseDescription("```json\n" + VALID + "\n```");
    assert.equal(result.subject, "ci(workflows): pin actions/checkout to v5");
  });

  test("drops empty body", () => {
    const result = parseDescription(
      JSON.stringify({ subject: "fix: x", body: "  ", prSummary: "s" })
    );
    assert.equal(result.body, undefined);
  });

  test("wraps @mentions in backticks so they do not notify", () => {
    const result = parseDescription(
      JSON.stringify({
        subject: "chore: bump @types/node",
        body: "Ask @alice or @org/platform-team.",
        prSummary: "cc @bob, mail a@b.com, uses actions/checkout@v5",
      })
    );
    assert.equal(result.subject, "chore: bump `@types/node`");
    assert.equal(result.body, "Ask `@alice` or `@org/platform-team`.");
    assert.equal(
      result.prSummary,
      "cc `@bob`, mail a@b.com, uses actions/checkout@v5"
    );
  });

  test("turns issue-closing keywords into plain references", () => {
    const result = parseDescription(
      JSON.stringify({
        subject: "fix: close #7",
        body: "Fixes #42 and resolves: org/repo#9.",
        prSummary:
          "Closes https://github.com/org/repo/issues/3, fixed the fixes",
      })
    );
    assert.equal(result.subject, "fix: refs #7");
    assert.equal(result.body, "Refs #42 and refs: org/repo#9.");
    assert.equal(
      result.prSummary,
      "Refs https://github.com/org/repo/issues/3, fixed the fixes"
    );
  });

  test("trims the subject", () => {
    const result = parseDescription(
      JSON.stringify({ subject: " fix: x ", prSummary: "s" })
    );
    assert.equal(result.subject, "fix: x");
  });

  test("throws on non-conventional subject", () => {
    assert.throws(
      () =>
        parseDescription(
          JSON.stringify({ subject: "Update files", prSummary: "s" })
        ),
      /conventional commit/
    );
  });

  test("throws on missing subject", () => {
    assert.throws(
      () => parseDescription(JSON.stringify({ prSummary: "s" })),
      /conventional commit/
    );
  });

  test("throws on missing prSummary", () => {
    assert.throws(
      () => parseDescription(JSON.stringify({ subject: "fix: x" })),
      /prSummary/
    );
  });

  test("throws on non-object JSON", () => {
    assert.throws(() => parseDescription("[]"), /JSON object/);
  });

  test("throws on invalid JSON", () => {
    assert.throws(() => parseDescription("not json"));
  });
});

describe("buildUserPrompt", () => {
  test("includes paths, actions and diffs", () => {
    const prompt = buildUserPrompt(FILES, 20000);
    assert.match(prompt, /update \.github\/workflows\/ci\.yaml/);
    assert.match(prompt, /\+uses: actions\/checkout@v5/);
  });

  test("notes files without a text diff", () => {
    const prompt = buildUserPrompt(
      [{ path: "logo.png", action: "create" }],
      20000
    );
    assert.match(prompt, /logo\.png/);
    assert.match(prompt, /no text diff/);
  });

  test("truncates a single long line without newlines", () => {
    const prompt = buildUserPrompt(
      [
        {
          path: "min.js",
          action: "create",
          diffLines: ["+" + "x".repeat(5000)],
        },
      ],
      500
    );
    assert.match(prompt, /truncated/);
    assert.ok(prompt.length < 1500, `prompt too long: ${prompt.length}`);
  });

  test("truncation note counts toward the cap", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `+line ${i}`);
    const header = "Changed files:\n\n### create a.txt\n";
    const prompt = buildUserPrompt(
      [{ path: "a.txt", action: "create", diffLines: lines }],
      1000
    );
    assert.ok(prompt.startsWith(header));
    const diff = prompt.slice(header.length);
    assert.ok(diff.length <= 1000, `diff too long: ${diff.length}`);
    const kept = diff.split("\n").length - 1;
    assert.match(diff, new RegExp(`truncated ${500 - kept} more lines`));
  });

  test("a line cut partway is reported as cut mid-line", () => {
    const prompt = buildUserPrompt(
      [
        {
          path: "min.js",
          action: "create",
          diffLines: ["+" + "x".repeat(5000)],
        },
      ],
      500
    );
    assert.match(prompt, /\n\.\.\. \(truncated mid-line\)$/);
  });

  test("a line cut partway also counts the lines after it", () => {
    const prompt = buildUserPrompt(
      [
        {
          path: "min.js",
          action: "create",
          diffLines: ["+" + "x".repeat(5000), "+a", "+b"],
        },
      ],
      500
    );
    assert.match(prompt, /truncated mid-line and 2 more lines/);
  });

  test("omits diffs whose share cannot fit the truncation note", () => {
    const files: FileChangeDetail[] = Array.from({ length: 20 }, (_, i) => ({
      path: `f${i}.txt`,
      action: "update" as const,
      diffLines: ["+" + "x".repeat(5000)],
    }));
    const prompt = buildUserPrompt(files, 100);
    assert.doesNotMatch(prompt, /truncated/);
    assert.equal(prompt.match(/\(diff omitted\)/g)?.length, 20);
  });

  test("keeps diff text plus notes within the cap", () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => `+line ${i}`);
    const files: FileChangeDetail[] = Array.from({ length: 7 }, (_, i) => ({
      path: `f${i}.txt`,
      action: "update" as const,
      diffLines: lines(300 + i * 50),
    }));
    const prompt = buildUserPrompt(files, 900);
    const diffText = prompt
      .split(/\n*### update f\d\.txt\n/)
      .slice(1)
      .join("");
    assert.ok(diffText.length <= 900, `diff text too long: ${diffText.length}`);
  });

  test("respects the diff cap and truncates fairly", () => {
    const big = (n: number) =>
      Array.from({ length: n }, (_, i) => `+line ${i}`);
    const files: FileChangeDetail[] = [
      { path: "small.txt", action: "create", diffLines: ["+tiny"] },
      { path: "a.txt", action: "create", diffLines: big(2000) },
      { path: "b.txt", action: "create", diffLines: big(2000) },
    ];
    const prompt = buildUserPrompt(files, 1000);
    const diffChars = prompt.length;
    assert.ok(diffChars < 1000 + 600, `prompt too long: ${diffChars}`);
    assert.match(prompt, /\+tiny/);
    assert.match(prompt, /a\.txt/);
    assert.match(prompt, /b\.txt/);
    assert.match(prompt, /\+line 0/);
    assert.match(prompt, /truncated/);
    const aStart = prompt.indexOf("a.txt");
    const bStart = prompt.indexOf("b.txt");
    const aLen = bStart - aStart;
    const bLen = prompt.length - bStart;
    assert.ok(Math.abs(aLen - bLen) < 100, `unfair split: ${aLen} vs ${bLen}`);
  });
});

describe("AiChangeDescriber", () => {
  test("returns parsed description and sends schema", async () => {
    const { client, calls } = fakeClient([VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);

    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });

    assert.equal(result?.subject, "ci(workflows): pin actions/checkout to v5");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].schema);
    assert.match(calls[0].user, /actions\/checkout@v5/);
  });

  test("system prompt names the keys the parser reads and no real sync as an example", async () => {
    const { client, calls } = fakeClient([VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    await describer.describe({ files: FILES, options: OPTIONS, retries: 0 });
    const { system } = calls[0];
    for (const key of ["subject", "body", "prSummary"]) {
      assert.match(system, new RegExp(`"${key}":`), `no "${key}" key`);
    }
    assert.doesNotMatch(
      system,
      /devcontainer|concurrency|agent rules|superseded/i,
      "examples must not echo a real sync the model could copy"
    );
  });

  test("appends custom prompt to the system prompt", async () => {
    const { client, calls } = fakeClient([VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    await describer.describe({
      files: FILES,
      options: { ...OPTIONS, prompt: "Mention the ticket XFG-1." },
      retries: 0,
    });
    assert.match(calls[0].system, /conventional commit/i);
    assert.match(calls[0].system, /Mention the ticket XFG-1\.$/);
  });

  test("returns null and warns on non-conventional subject", async () => {
    const { client } = fakeClient([
      JSON.stringify({ subject: "Update files", prSummary: "x" }),
    ]);
    const { log, warnings } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });
    assert.equal(result, null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /AI commit message generation failed/);
  });

  test("asks again when the subject is too long and uses the shorter one", async () => {
    const { client, calls } = fakeClient([TOO_LONG, VALID]);
    const { log, warnings } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });
    assert.equal(result?.subject, "ci(workflows): pin actions/checkout to v5");
    assert.equal(calls.length, 2);
    assert.equal(warnings.length, 0);
  });

  test("the second request names the rejected subject, its length and the limit", async () => {
    const { client, calls } = fakeClient([TOO_LONG, VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    await describer.describe({ files: FILES, options: OPTIONS, retries: 0 });
    const [first, second] = calls;
    assert.ok(second.user.startsWith(first.user), "diff prompt is missing");
    assert.match(second.user, /\+uses: actions\/checkout@v5/);
    assert.ok(second.user.includes(`"${TOO_LONG_SUBJECT}"`));
    assert.match(second.user, /\b73 characters\b/);
    assert.match(second.user, /\b72\b/);
    assert.equal(second.system, first.system);
    assert.deepEqual(second.schema, first.schema);
  });

  test("does not ask again when more than the subject length is wrong", async () => {
    for (const reply of [
      { subject: "Update files", prSummary: "s" },
      { subject: `Update ${"x".repeat(80)}`, prSummary: "s" },
      { subject: TOO_LONG_SUBJECT },
    ]) {
      const { client, calls } = fakeClient([JSON.stringify(reply), VALID]);
      const { log } = fakeLog();
      const describer = new AiChangeDescriber(() => client, log);
      const result = await describer.describe({
        files: FILES,
        options: OPTIONS,
        retries: 0,
      });
      assert.equal(result, null, JSON.stringify(reply));
      assert.equal(calls.length, 1, JSON.stringify(reply));
    }
  });

  test("a second too-long subject falls back without a third request", async () => {
    const { client, calls } = fakeClient([TOO_LONG, TOO_LONG, VALID]);
    const { log, warnings } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });
    assert.equal(result, null);
    assert.equal(calls.length, 2);
    assert.deepEqual(warnings, [
      `AI commit message generation failed, using default message: AI subject is not a valid conventional commit: "${TOO_LONG_SUBJECT}"`,
    ]);
  });

  test("the second request is retried on transient errors like the first", async () => {
    const { client, calls } = fakeClient([
      TOO_LONG,
      new Error("Anthropic API 503: overloaded"),
      VALID,
    ]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 1,
    });
    assert.ok(result);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].user, calls[1].user);
  });

  test("returns null when the client throws", async () => {
    const { client } = fakeClient([new Error("Anthropic API 400: bad")]);
    const { log, warnings } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });
    assert.equal(result, null);
    assert.match(warnings[0], /400/);
  });

  test("returns null when the client factory throws", async () => {
    const { log, warnings } = fakeLog();
    const describer = new AiChangeDescriber(() => {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 0,
    });
    assert.equal(result, null);
    assert.match(warnings[0], /ANTHROPIC_API_KEY/);
  });

  test("retries transient errors", async () => {
    const { client, calls } = fakeClient([
      new Error("Anthropic API 503: overloaded"),
      VALID,
    ]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const result = await describer.describe({
      files: FILES,
      options: OPTIONS,
      retries: 1,
    });
    assert.ok(result);
    assert.equal(calls.length, 2);
  });

  test("cache hit makes no second call", async () => {
    const { client, calls } = fakeClient([VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const input = { files: FILES, options: OPTIONS, retries: 0 };

    const first = await describer.describe(input);
    const second = await describer.describe({ ...input, files: [...FILES] });

    assert.deepEqual(first, second);
    assert.equal(calls.length, 1);
  });

  test("different options miss the cache", async () => {
    const { client, calls } = fakeClient([VALID]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    await describer.describe({ files: FILES, options: OPTIONS, retries: 0 });
    await describer.describe({
      files: FILES,
      options: { ...OPTIONS, model: "claude-sonnet-5-5" },
      retries: 0,
    });
    assert.equal(calls.length, 2);
  });

  test("failures are not cached", async () => {
    const { client, calls } = fakeClient([
      new Error("Anthropic API 400"),
      VALID,
    ]);
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(() => client, log);
    const input = { files: FILES, options: OPTIONS, retries: 0 };
    assert.equal(await describer.describe(input), null);
    assert.ok(await describer.describe(input));
    assert.equal(calls.length, 2);
  });
});

describe("AiChangeDescriber fallback", () => {
  const WITH_FALLBACK: AiOptions = {
    provider: "openai",
    model: "primary-model",
    baseUrl: "https://gateway.example.com/v1",
    apiKeyEnv: "GATEWAY_KEY",
    prompt: "Use chore only.",
    maxDiffChars: 5000,
    fallback: {
      provider: "openai",
      model: "fallback-model",
      baseUrl: "https://fallback.example.com/v1",
      apiKeyEnv: "FALLBACK_KEY",
    },
  };

  function routed(byModel: Record<string, Array<string | Error>>) {
    const calls: Array<Call & { model: string }> = [];
    const paths: Array<string | undefined> = [];
    const factory = (options: AiOptions, path?: string): IAiClient => {
      paths.push(path);
      const model = options.model ?? "";
      const handler = fakeClient([
        ...(byModel[model] ?? [new Error("no route")]),
      ]);
      return {
        async complete(system, user, schema) {
          const before = handler.calls.length;
          try {
            return await handler.client.complete(system, user, schema);
          } finally {
            calls.push({ ...handler.calls[before], model });
          }
        },
      };
    };
    return { factory, calls, paths };
  }

  const run = (
    describer: AiChangeDescriber,
    options: AiOptions = WITH_FALLBACK,
    retries = 0
  ) => describer.describe({ files: FILES, options, retries });

  test("uses the primary and never builds the fallback when it succeeds", async () => {
    const { factory, calls, paths } = routed({ "primary-model": [VALID] });
    const { log, warnings } = fakeLog();
    const result = await run(new AiChangeDescriber(factory, log));
    assert.ok(result);
    assert.deepEqual(
      calls.map((c) => c.model),
      ["primary-model"]
    );
    assert.deepEqual(paths, ["prOptions.ai"]);
    assert.equal(warnings.length, 0);
  });

  test("falls back when the primary returns an error status", async () => {
    const { factory, calls, paths } = routed({
      "primary-model": [new Error("OpenAI-compatible API 502: bad gateway")],
      "fallback-model": [VALID],
    });
    const { log, warnings } = fakeLog();
    const result = await run(new AiChangeDescriber(factory, log));
    assert.equal(result?.subject, "ci(workflows): pin actions/checkout to v5");
    assert.deepEqual(
      calls.map((c) => c.model),
      ["primary-model", "fallback-model"]
    );
    assert.deepEqual(paths, ["prOptions.ai", "prOptions.ai.fallback"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /502/);
    assert.match(warnings[0], /fallback/i);
  });

  test("falls back when the primary reply is not a valid commit message", async () => {
    const { factory, calls } = routed({
      "primary-model": [JSON.stringify({ subject: "Update files" })],
      "fallback-model": [VALID],
    });
    const { log } = fakeLog();
    const result = await run(new AiChangeDescriber(factory, log));
    assert.ok(result);
    assert.equal(calls.length, 2);
  });

  test("falls back after the primary's subject is too long twice", async () => {
    const { factory, calls } = routed({
      "primary-model": [TOO_LONG, TOO_LONG],
      "fallback-model": [VALID],
    });
    const { log } = fakeLog();
    const result = await run(new AiChangeDescriber(factory, log));
    assert.equal(result?.subject, "ci(workflows): pin actions/checkout to v5");
    assert.deepEqual(
      calls.map((c) => c.model),
      ["primary-model", "primary-model", "fallback-model"]
    );
  });

  test("falls back when the primary client cannot be built (missing key or header)", async () => {
    const { log, warnings } = fakeLog();
    const { client } = fakeClient([VALID]);
    const describer = new AiChangeDescriber((options) => {
      if (options.model === "primary-model") {
        throw new Error("CF_ACCESS_CLIENT_ID is not set");
      }
      return client;
    }, log);
    const result = await run(describer);
    assert.ok(result);
    assert.match(warnings[0], /CF_ACCESS_CLIENT_ID is not set/);
  });

  test("returns null and warns when the fallback fails too", async () => {
    const { factory } = routed({
      "primary-model": [new Error("OpenAI-compatible API 502: a")],
      "fallback-model": [new Error("OpenAI-compatible API 400: b")],
    });
    const { log, warnings } = fakeLog();
    const result = await run(new AiChangeDescriber(factory, log));
    assert.equal(result, null);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /502/);
    assert.match(warnings[1], /AI commit message generation failed/);
    assert.match(warnings[1], /400/);
  });

  test("does not retry the primary when a fallback is set, but retries the fallback", async () => {
    const { factory, calls } = routed({
      "primary-model": [new Error("OpenAI-compatible API 503: down")],
      "fallback-model": [new Error("OpenAI-compatible API 503: busy"), VALID],
    });
    const { log } = fakeLog();
    const result = await run(
      new AiChangeDescriber(factory, log),
      WITH_FALLBACK,
      2
    );
    assert.ok(result);
    assert.deepEqual(
      calls.map((c) => c.model),
      ["primary-model", "fallback-model", "fallback-model"]
    );
  });

  test("still retries the primary when there is no fallback", async () => {
    const { factory, calls } = routed({
      "primary-model": [new Error("OpenAI-compatible API 503: down"), VALID],
    });
    const { log } = fakeLog();
    const { fallback: _unused, ...noFallback } = WITH_FALLBACK;
    const result = await run(
      new AiChangeDescriber(factory, log),
      noFallback,
      1
    );
    assert.ok(result);
    assert.equal(calls.length, 2);
  });

  test("the fallback inherits prompt and maxDiffChars unless it sets its own", async () => {
    const { factory, calls } = routed({
      "primary-model": [new Error("OpenAI-compatible API 502")],
      "fallback-model": [VALID],
    });
    const { log } = fakeLog();
    await run(new AiChangeDescriber(factory, log));
    assert.match(calls[0].system, /Use chore only\./);
    assert.match(calls[1].system, /Use chore only\./);

    const own = routed({
      "primary-model": [new Error("OpenAI-compatible API 502")],
      "fallback-model": [VALID],
    });
    await run(new AiChangeDescriber(own.factory, log), {
      ...WITH_FALLBACK,
      fallback: {
        ...WITH_FALLBACK.fallback!,
        provider: "openai",
        prompt: "Own prompt.",
      },
    });
    assert.match(own.calls[1].system, /Own prompt\./);
    assert.doesNotMatch(own.calls[1].system, /Use chore only\./);
  });

  test("the fallback truncates the diff to its own maxDiffChars", async () => {
    const big: FileChangeDetail[] = [
      { path: "a.txt", action: "update", diffLines: ["+" + "x".repeat(3000)] },
    ];
    const { factory, calls } = routed({
      "primary-model": [new Error("OpenAI-compatible API 502")],
      "fallback-model": [VALID],
    });
    const { log } = fakeLog();
    await new AiChangeDescriber(factory, log).describe({
      files: big,
      options: {
        ...WITH_FALLBACK,
        maxDiffChars: 5000,
        fallback: {
          ...WITH_FALLBACK.fallback!,
          provider: "openai",
          maxDiffChars: 500,
        },
      },
      retries: 0,
    });
    assert.ok(calls[1].user.length < calls[0].user.length);
    assert.match(calls[1].user, /truncated/);
  });

  test("a different fallback misses the cache", async () => {
    const { factory, calls } = routed({
      "primary-model": [VALID],
      "fallback-model": [VALID],
      "other-model": [VALID],
    });
    const { log } = fakeLog();
    const describer = new AiChangeDescriber(factory, log);
    await run(describer);
    await run(describer);
    assert.equal(calls.length, 1);
    await run(describer, {
      ...WITH_FALLBACK,
      fallback: {
        ...WITH_FALLBACK.fallback!,
        provider: "openai",
        model: "other-model",
      },
    });
    assert.equal(calls.length, 2);
  });
});

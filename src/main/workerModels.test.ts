import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKER_MODELS, type WorkerModels } from "@shared/workerModels";
import { resetFakeUsage, setFakeUsage } from "../sandbox/fakeRunner";
import { type BackendTestOptions, makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";

const RULES: WorkerModels = {
  ...DEFAULT_WORKER_MODELS,
  enabled: true,
  simple: [{ model: "claude-sonnet-5-6", effort: "low" }],
  complex: [{ model: "claude-opus-5-6", effort: "high" }],
  allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6-luna"],
  minEffort: "low",
  maxEffort: "high",
};
/** RULES with Codex's GPT-6-Luna after Opus for complex tasks. */
const CROSS: WorkerModels = { ...RULES, complex: [...RULES.complex, { model: "gpt-6-luna", effort: "high" }] };
/** Both providers installed and on. */
const BOTH: BackendTestOptions = { backend: { findAgent: () => "/fake/agent" } };

/** A project with one local thread (the starter) in Bypass; with `report`, its first turn has reported plan usage. */
async function setUp({ report = true, options = {} }: { report?: boolean; options?: BackendTestOptions } = {}) {
  const t = await makeProject(options);
  // "quiet" keeps the fake agent from reporting usage.
  const self = await t.backend.createThread({
    projectId: t.project.id,
    prompt: report ? "hello" : "quiet hello",
    workspace: "local",
    permissionMode: "bypassPermissions",
  });
  await waitFor(() => t.statusOf(self.id) === "idle", "the first turn");
  const tools = nimisMcp(t.backend, self.id);
  const startFrom =
    (lead: ReturnType<typeof nimisMcp>) =>
    async (input: Record<string, unknown>): Promise<{ id: string; error?: string; [key: string]: unknown }> => {
      const result = await lead.call("create_thread", {
        watch: [],
        prompt: "Do the work",
        workspace: "local",
        ...input,
      });
      const text = result.content[0].text;
      return result.isError ? { id: "", error: text } : JSON.parse(text);
    };
  /** create_thread from a Codex thread that hasn't reported usage, for when the usage stop stops Claude's threads, the starter's among them. */
  const codexLead = async () => {
    const lead = await t.backend.createThread({ projectId: t.project.id, provider: "codex", prompt: "quiet hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(lead.id) === "idle", "the Codex lead's first turn");
    return startFrom(nimisMcp(t.backend, lead.id));
  };
  return { ...t, self: self.id, tools, start: startFrom(tools), codexLead };
}

describe("worker model rules in create_thread", () => {
  // The fake's 5-hour limit is at 46% after the first turn, its weekly one at 16%.
  beforeEach(resetFakeUsage);

  it("leaves the starter's choice alone while the rules are off", async () => {
    const t = await setUp();
    const created = await t.start({ model: "claude-haiku-5-5", effort: "max" });
    expect(t.runnerThreads.find((r) => r.id === created.id)).toMatchObject({
      model: "claude-haiku-5-5",
      effort: "max",
    });
  });

  it("picks by complexity, honours overrides within the rules, and says why", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ workerModels: RULES });
    expect(await t.start({})).toMatchObject({
      error: expect.stringMatching(/pass complexity \(simple or complex\) and a one-sentence reason/),
    });
    expect(await t.start({ complexity: "complex", reason: "  " })).toMatchObject({ error: expect.stringMatching(/reason/) });

    const complex = await t.start({
      complexity: "complex",
      reason: "A refactor across modules.",
    });
    expect(complex).toMatchObject({
      model: "claude-opus-5-6",
      effort: "high",
      // The rules change no permissions: the user's default, within the starter's.
      permissionMode: "auto",
      modelChoice: {
        complexity: "complex",
        reason: "A refactor across modules.",
        choice: "complex choice 1 of 1",
        decision: expect.stringMatching(/^Opus 5.6 at high effort as complex-task choice 1 \(Claude Code's [\w-]+ limit is at \d+%[^)]*\)\.$/),
      },
    });
    // The fake agent reports its own model once it starts, so check the one it was started with.
    expect(t.runnerThreads.find((r) => r.id === complex.id)).toMatchObject({
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect(t.thread(complex.id)).toMatchObject({ permissionMode: "auto" });
    expect(await t.start({ complexity: "simple", reason: "A typo." })).toMatchObject({ model: "claude-sonnet-5-6", effort: "low" });
    expect(
      await t.start({
        complexity: "simple",
        reason: "The user asked for Opus.",
        model: "claude-opus-5-6",
      }),
    ).toMatchObject({ model: "claude-opus-5-6", effort: "low", modelChoice: { choice: "an override", decision: expect.stringMatching(/as asked/) } });

    // Overrides outside the rules are refused, and nothing starts.
    const before = t.backend.listThreads().length;
    expect(
      await t.start({
        complexity: "simple",
        reason: "x",
        model: "claude-fable-5-2",
      }),
    ).toMatchObject({
      error: expect.stringMatching(/Fable 5.2 isn't one of the models workers may use.*tell the user/),
    });
    expect(await t.start({ complexity: "simple", reason: "x", effort: "max" })).toMatchObject({ error: expect.stringMatching(/not max/) });
    // Arguments that don't fit the choices can be fixed and retried, so they aren't refused as against the rules.
    const noCodex = await t.start({ complexity: "complex", reason: "x", provider: "codex" });
    expect(noCodex.error).toMatch(/pass one of its models\.$/);
    expect(noCodex.error).not.toMatch(/work around/);
    expect(t.backend.listThreads()).toHaveLength(before);
    // Naming the provider the rules chose is fine.
    expect(await t.start({ complexity: "complex", reason: "x", provider: "claude" })).toMatchObject({ model: "claude-opus-5-6" });
  });

  it("moves complex work to another provider's choice when one is stopped or over pace, keeps the order with usage unknown, and starts nothing once a limit is used up", async () => {
    const unknown = await setUp({ report: false });
    await unknown.backend.updateSettings({ workerModels: RULES });
    expect(await unknown.start({ complexity: "complex", reason: "Hard." })).toMatchObject({
      model: "claude-opus-5-6",
      effort: "high",
      modelChoice: { decision: expect.stringMatching(/complex-task choice 1.*hasn't reported plan usage/) },
    });

    const t = await setUp({ options: BOTH });
    // The usage stop is the cap: the fake's weekly limit is past 10%, so Claude can't run. Codex hasn't reported, so its usage is unknown and the order decides. The task stays complex.
    expect(t.backend.getUsage().claude!.windows.find((w) => w.id === "seven_day")!.utilization).toBeGreaterThanOrEqual(0.1);
    await t.backend.updateSettings({ providers: ["claude", "codex"], workerModels: CROSS, usageStopPercent: 10 });
    const fromCodex = await t.codexLead();
    expect(await fromCodex({ complexity: "complex", reason: "Hard." })).toMatchObject({
      provider: "Codex",
      model: "gpt-6-luna",
      effort: "high",
      permissionMode: "auto",
      modelChoice: { choice: "complex choice 2 of 2", decision: expect.stringMatching(/complex-task choice 2.*passed over: Opus 5.6 at high effort \(Claude Code's work is stopped at its usage limit\)/) },
    });
    // With no other choice, nothing starts.
    expect(await fromCodex({ complexity: "simple", reason: "Small." })).toMatchObject({ error: expect.stringMatching(/No worker can start: Sonnet 5.6 at low effort: Claude Code's work is stopped at its usage limit/) });

    // Over pace, from the provider's own report: the fake's week is about half gone, so 75% weekly is ahead of it.
    await waitFor(() => t.backend.listThreads().every((thread) => t.statusOf(thread.id) === "idle"), "every turn");
    await t.backend.updateSettings({ usageStopPercent: null });
    setFakeUsage({ weekly: 0.75 });
    t.backend.sendMessage(t.self, "go on");
    await waitFor(() => t.backend.getUsage().claude!.windows.some((w) => w.id === "seven_day" && w.utilization === 0.75), "the report");
    await waitFor(() => t.statusOf(t.self) === "idle", "the turn");
    expect(await t.start({ complexity: "complex", reason: "Hard." })).toMatchObject({
      model: "gpt-6-luna",
      modelChoice: { decision: expect.stringMatching(/passed over: Opus 5.6 at high effort \(Claude Code's weekly limit is at 75% with \d+% of the week gone, over pace\)/) },
    });
    // Naming the provider runs its choice over pace, as asked.
    expect(await t.start({ complexity: "complex", reason: "The user asked for Claude.", provider: "claude" })).toMatchObject({
      model: "claude-opus-5-6",
      modelChoice: { choice: "an override", decision: expect.stringMatching(/as asked \(.*over pace\)/) },
    });

    // Used up: the weekly limit at 100%, once the worker's turn has reported its own usage.
    await waitFor(() => t.backend.listThreads().every((thread) => t.statusOf(thread.id) === "idle"), "every turn");
    setFakeUsage({ weekly: 1 });
    t.backend.sendMessage(t.self, "go on");
    await waitFor(() => t.backend.getUsage().claude!.windows.some((w) => w.id === "seven_day" && w.utilization === 1), "the report");
    const before = t.backend.listThreads().length;
    expect(await t.start({ complexity: "simple", reason: "Small." })).toMatchObject({
      error: expect.stringMatching(/No worker can start: .*used up.*tell the user\.$/),
    });
    expect(t.backend.listThreads()).toHaveLength(before);
  });

  it("applies the requested usage exception only to that worker under model rules", async () => {
    const t = await setUp({ options: { backend: { findAgent: () => "/fake/agent" }, fake: { timeScale: 0.2 } } });
    await t.backend.updateSettings({ providers: ["claude", "codex"], workerModels: RULES, usageStopPercent: 10 });
    const lead = await t.backend.createThread({ projectId: t.project.id, provider: "codex", workspace: "local", prompt: "quiet slow" });
    const mcp = nimisMcp(t.backend, lead.id);
    const args = { prompt: "one", workspace: "local", watch: [], complexity: "simple", reason: "Small." };
    const once = await mcp.call("create_thread", { ...args, overrideUsageStop: true });
    expect(once.isError, once.content[0].text).toBeFalsy();
    expect(JSON.parse(once.content[0].text).model).toBe(RULES.simple[0].model);
    expect((await mcp.call("create_thread", args)).content[0].text).toMatch(/stopped at its usage limit.*tell the user\. If the user asks to start one turn anyway, pass overrideUsageStop\./);
  });

  it("never gets around the provider's usage stop", async () => {
    const t = await setUp();
    await t.backend.updateSettings({
      workerModels: RULES,
      usageStopPercent: 10,
    });
    const result = await t.start({ complexity: "simple", reason: "Small." });
    expect(result).toMatchObject({
      error: expect.stringMatching(/stopped at its usage limit/),
    });
  });

  it("passes over a choice whose provider isn't installed or is off", async () => {
    const t = await setUp({
      options: {
        backend: {
          findAgent: (p) => (p === "claude" ? "/usr/local/bin/claude" : null),
        },
      },
    });
    await t.backend.updateSettings({
      providers: ["claude", "codex"],
      workerModels: { ...RULES, complex: [{ model: "gpt-6-luna", effort: "high" }, ...RULES.complex] },
    });
    expect(await t.start({ complexity: "complex", reason: "Hard." })).toMatchObject({
      model: "claude-opus-5-6",
      modelChoice: { choice: "complex choice 2 of 2", decision: expect.stringMatching(/Codex isn't installed/) },
    });
    // Naming the provider that can't run still gets the next choice on the other.
    expect(await t.start({ complexity: "complex", reason: "Hard.", provider: "codex" })).toMatchObject({ model: "claude-opus-5-6", provider: "Claude Code" });
    await t.backend.updateSettings({ providers: ["claude"] });
    expect(await t.start({ complexity: "complex", reason: "Hard." })).toMatchObject({
      model: "claude-opus-5-6",
      modelChoice: { decision: expect.stringMatching(/Codex is turned off/) },
    });
    // A complex task never gets a simple choice: with no complex choice able to run, nothing starts.
    await t.backend.updateSettings({ workerModels: { ...RULES, complex: [{ model: "gpt-6-luna", effort: "high" }] } });
    expect(await t.start({ complexity: "complex", reason: "Hard." })).toMatchObject({ error: expect.stringMatching(/No worker can start: GPT-6-Luna at high effort: Codex is turned off/) });
  });

  it("treats a worker role's preset model and effort as overrides within the rules", async () => {
    const t = await setUp();
    await t.backend.updateSettings({ workerModels: RULES });
    const role = (model: string | null, effort: "low" | "max" | null) =>
      t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: `R ${model} ${effort}`, text: "Fix it.", workspace: "local", permissionMode: null, model, effort }).id;
    const sonnet = await t.start({ roleId: role("claude-sonnet-5-6", null), complexity: "complex", reason: "The role picks Sonnet." });
    expect(sonnet).toMatchObject({ model: "claude-sonnet-5-6", effort: "high", modelChoice: { decision: expect.stringMatching(/as the R claude-sonnet-5-6 null role sets/) } });
    expect(t.runnerThreads.find((r) => r.id === sonnet.id)).toMatchObject({ model: "claude-sonnet-5-6", effort: "high" });
    // A role with only an effort gets the rules' choice at that effort.
    expect(await t.start({ roleId: role(null, "low"), complexity: "complex", reason: "x" })).toMatchObject({ model: "claude-opus-5-6", effort: "low", modelChoice: { choice: "complex choice 1 of 1", decision: expect.stringMatching(/complex-task choice 1, as the R null low role sets/) } });
    // A role without presets gets the rules' choice.
    expect(await t.start({ roleId: role(null, null), complexity: "complex", reason: "x" })).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
    // Presets outside the rules are refused, and nothing starts.
    const before = t.backend.listThreads().length;
    expect(await t.start({ roleId: role("claude-haiku-5-5", null), complexity: "simple", reason: "x" })).toMatchObject({ error: expect.stringMatching(/Haiku .* isn't one of the models/) });
    expect(await t.start({ roleId: role(null, "max"), complexity: "simple", reason: "x" })).toMatchObject({ error: expect.stringMatching(/not max/) });
    expect(t.backend.listThreads()).toHaveLength(before);
    // The rules still need a complexity and reason.
    expect(await t.start({ roleId: role(null, null) })).toMatchObject({ error: expect.stringMatching(/pass complexity/) });
  });

  it("replaces project defaults, moves a role's preset its provider can't run to the task's choices, and works without a project", async () => {
    const t = await setUp({ options: BOTH });
    await t.backend.updateSettings({ providers: ["claude", "codex"], workerModels: CROSS });
    // The rules' choice wins over the destination project's defaults.
    t.backend.updateProject(t.project.id, { defaults: { model: "claude-haiku-5-5", effort: "medium", workspace: "local" } });
    expect(await t.start({ complexity: "complex", reason: "x" })).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
    const sonnetRole = t.backend.createTemplate({ kind: "role", projectId: t.project.id, name: "Sonnet", text: "Go.", workspace: "local", permissionMode: null, model: "claude-sonnet-5-6", effort: null }).id;
    await t.backend.updateSettings({ usageStopPercent: 10 });
    // The stop stops the Claude starter too, so a Codex thread starts the rest.
    const fromCodex = await t.codexLead();
    expect(await fromCodex({ roleId: sonnetRole, complexity: "complex", reason: "x" })).toMatchObject({
      model: "gpt-6-luna",
      effort: "high",
      modelChoice: { decision: expect.stringMatching(/complex-task choice 2.*passed over: Sonnet 5.6 at high effort \(Claude Code's work is stopped/) },
    });
    // A worker without a project follows the same rules.
    await t.backend.updateSettings({ workerModels: RULES, usageStopPercent: null });
    expect(await fromCodex({ project: "@no-project", complexity: "simple", reason: "x" })).toMatchObject({ project: "@no-project", model: "claude-sonnet-5-6", effort: "low" });
    expect(await fromCodex({ project: "@no-project", complexity: "simple", reason: "x", model: "claude-haiku-5-5" })).toMatchObject({ error: expect.stringMatching(/isn't one of the models/) });
  });

  it("loads missing or broken stored rules as the defaults, keeping them on if they were", async () => {
    const t = await setUp();
    expect(t.backend.getSettings().workerModels).toEqual(DEFAULT_WORKER_MODELS);
    t.store.setSetting("workerModels", { ...RULES, minEffort: "x" });
    expect(t.backend.getSettings().workerModels).toEqual({ ...DEFAULT_WORKER_MODELS, enabled: true });
    t.store.setSetting("workerModels", RULES);
    expect(t.backend.getSettings().workerModels).toEqual(RULES);
    // Rules saved before ranked choices load as one-choice lists, without the old budget: the usage stop is the one cap.
    t.store.setSetting("workerModels", { ...RULES, simple: RULES.simple[0], complex: RULES.complex[0], budgetPercent: 90 });
    expect(t.backend.getSettings().workerModels).toEqual(RULES);
    expect(await t.start({ complexity: "complex", reason: "x" })).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
    // A save in the old shape, from something that still sends it, is stored in the new one.
    await t.backend.updateSettings({ workerModels: { ...RULES, simple: { model: "claude-sonnet-5-5", effort: "low" }, complex: RULES.complex[0], allowedModels: [], budgetPercent: 80 } as unknown as WorkerModels });
    expect(t.backend.getSettings().workerModels).toEqual({ ...RULES, simple: [{ model: "claude-sonnet-5-5", effort: "low" }], allowedModels: [] });
  });

  it("shows the rules and today's choices in get_usage", async () => {
    // Codex counts as installed whatever the machine has, as in the other tests that turn it on.
    const t = await setUp({ options: BOTH });
    expect(JSON.parse((await t.tools.call("get_usage", {})).content[0].text).workerModels).toBeUndefined();
    await t.backend.updateSettings({ workerModels: RULES });
    const usage = JSON.parse((await t.tools.call("get_usage", {})).content[0].text);
    expect(usage.workerModels).toMatchObject({
      efforts: "low to high",
      overPace: expect.stringMatching(/^Weekly use 5 or more points ahead/),
      simple: { choices: [{ model: "claude-sonnet-5-6", effort: "low", status: expect.stringMatching(/^Has room: Claude Code's/) }], now: { model: "claude-sonnet-5-6", effort: "low", why: expect.stringMatching(/^Sonnet 5.6 at low effort/) } },
      complex: { choices: [{ model: "claude-opus-5-6", effort: "high" }], now: { model: "claude-opus-5-6", why: expect.stringMatching(/^Opus 5.6 at high effort/) } },
    });
    expect(usage.workerModels).not.toHaveProperty("cap");
    // Across providers: Claude stopped at the usage stop, Codex unreported, so the second choice is picked, each choice's state in order.
    await t.backend.updateSettings({ providers: ["claude", "codex"], workerModels: CROSS, usageStopPercent: 10 });
    expect(JSON.parse((await t.tools.call("get_usage", {})).content[0].text).workerModels.complex).toMatchObject({
      choices: [
        { model: "claude-opus-5-6", status: expect.stringMatching(/^Can't run: Claude Code's work is stopped/) },
        { model: "gpt-6-luna", status: expect.stringMatching(/^Usage unknown: Codex hasn't reported/) },
      ],
      now: { model: "gpt-6-luna", why: expect.stringMatching(/complex-task choice 2/) },
    });
    // Nothing able to run says so.
    await t.backend.updateSettings({ providers: ["claude"], workerModels: RULES });
    expect(JSON.parse((await t.tools.call("get_usage", {})).content[0].text).workerModels.simple).toMatchObject({ choices: [{ status: expect.stringMatching(/^Can't run: .*stopped/) }], now: { none: expect.stringMatching(/No worker can start/) } });
  });

  it("refuses rules that contradict themselves, keeping the saved ones", async () => {
    const t = await setUp();
    await expect(
      t.backend.updateSettings({
        workerModels: { ...RULES, allowedModels: ["claude-sonnet-5-6"] },
      }),
    ).rejects.toThrow(/must be one of the allowed models/);
    expect(t.backend.getSettings().workerModels).toEqual(DEFAULT_WORKER_MODELS);
  });
});

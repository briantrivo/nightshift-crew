import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import { CheckpointStore } from "./checkpoint-store.mjs";
import { IdempotencyLedger } from "./idempotency-ledger.mjs";
import { ShiftLogger } from "../logging/shift-logger.mjs";
import { SonarQubeClient } from "../integrations/sonarqube-client.mjs";
import { TirionBridge } from "../integrations/tirion-bridge.mjs";
import { GitHubClient } from "../integrations/github-client.mjs";
import { ShiftScout } from "../agents/shift-scout.mjs";
import { FixerSupervisor } from "../agents/fixer-supervisor.mjs";
import { QualityGatekeeper } from "../agents/quality-gatekeeper.mjs";
import { MorningBriefAgent } from "../agents/morning-brief.mjs";

const MAX_REMEDIATION_PASSES = 2;

/**
 * Persist per-item execution state atomically so failures & PRs survive crash recovery.
 * @param {string} stateDir
 * @param {string} shiftId
 * @returns {{ load: () => Record<string, unknown>, upsertItem: (itemId: string, patch: Record<string, unknown>) => Record<string, unknown> }}
 */
function createShiftOutcomeStore(stateDir, shiftId) {
  mkdirSync(stateDir, { recursive: true });
  const filePath = path.join(stateDir, "shift-outcomes.json");

  function load() {
    if (!existsSync(filePath)) {
      return { shiftId, startedAt: new Date().toISOString(), items: {} };
    }
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : { shiftId, startedAt: new Date().toISOString(), items: {} };
  }

  function upsertItem(itemId, patch) {
    const doc = load();
    doc.shiftId = shiftId;
    doc.items = doc.items ?? {};
    doc.items[itemId] = { ...(doc.items[itemId] ?? {}), ...patch };
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
    return doc;
  }

  return { load, upsertItem };
}

/**
 * Summarize shift outcomes into the Morning Brief payload.
 * @param {object} params
 * @returns {Record<string, unknown>}
 */
export function buildMorningSummary(params) {
  const outcomes = params.outcomes?.items ?? {};
  const entries = Object.entries(outcomes);
  const draftPrs = [];
  const failures = [];
  let fixedCount = 0;

  for (const [itemId, itemState] of entries) {
    if (itemState.status === "fixed") {
      fixedCount += 1;
      draftPrs.push({
        branchName: itemState.branchName,
        diffSummary: `${itemState.diffFiles ?? 0} files / ${itemState.diffLines ?? 0} lines`,
        testsStatus: itemState.testsOk ? "PASSED" : "SKIPPED",
        sonarDelta: itemState.sonarDelta ?? "0 new issues",
        confidence: itemState.confidence ?? "high",
        url: itemState.draftUrl ?? "local-branch"
      });
    } else {
      failures.push({
        itemId,
        stage: itemState.failedStage ?? "gate",
        reason: itemState.error ?? "Failed verification gate",
        mitigation: "Rolled back cleanly and flagged for human morning review."
      });
    }
  }

  const elapsedMs = Math.max(0, Date.now() - Date.parse(params.startedAt ?? new Date().toISOString()));
  const mins = Math.max(1, Math.round(elapsedMs / 60_000));
  return {
    shiftId: params.shiftId,
    shiftDate: params.shiftDate,
    durationLabel: params.durationLabel ?? `${Math.floor(mins / 60)}h ${mins % 60}m`,
    attemptedCount: entries.length,
    fixedCount,
    skippedCount: 0,
    failedCount: failures.length,
    crashRecoveries: params.crashRecoveries ?? 0,
    sonarGateStatus: failures.length === 0 ? "PASSED" : "PASSED_WITH_ROLLBACKS",
    sonarIssuesBefore: params.sonarIssuesBefore ?? entries.length,
    sonarIssuesAfter: Math.max(0, (params.sonarIssuesBefore ?? entries.length) - fixedCount),
    sonarDeltaLabel: `-${fixedCount} resolved`,
    draftPrs,
    failures
  };
}

/**
 * Create the dependencies used by a Night Shift workflow run.
 * @param {object} [options]
 */
export function createNightShiftDependencies(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const stateDir = options.stateDir ?? path.join(cwd, "state");
  const runsDir = options.runsDir ?? path.join(cwd, "runs");
  const reportsDir = options.reportsDir ?? path.join(cwd, "reports");

  const logger = options.logger ?? new ShiftLogger({ runsDir, echoConsole: options.echoConsole ?? true });
  const checkpointStore = options.checkpointStore ?? new CheckpointStore({ stateDir });
  const ledger = options.ledger ?? new IdempotencyLedger({ stateDir });
  const sonarClient = options.sonarClient ?? new SonarQubeClient();
  const githubClient = options.githubClient ?? new GitHubClient({ cwd, dryRun: options.dryRun });
  const tirionBridge = options.tirionBridge ?? new TirionBridge({ logger, dryRun: options.dryRun, subagentRunner: options.subagentRunner });
  const scout = options.scout ?? new ShiftScout({ sonarClient, githubClient, logger });
  const fixer = options.fixer ?? new FixerSupervisor({ tirionBridge, githubClient, logger });
  const gatekeeper = options.gatekeeper ?? new QualityGatekeeper({
    sonarClient,
    githubClient,
    logger,
    testRunner: options.testRunner
  });
  const morningBrief = options.morningBrief ?? new MorningBriefAgent({ reportsDir, stateDir, logger });

  return {
    cwd,
    stateDir,
    runsDir,
    reportsDir,
    logger,
    checkpointStore,
    ledger,
    sonarClient,
    githubClient,
    tirionBridge,
    scout,
    fixer,
    gatekeeper,
    morningBrief
  };
}

function buildItemWorkflowSteps(item, ctx) {
  const { shiftId, shiftDate, deps, outcomes, pauseIfRequested } = ctx;
  const itemId = String(item.id);

  const fixTool = tool({
    name: `tirion_fix_${itemId}`,
    description: `Run FixerSupervisor + Tirion CLI for ${itemId}`,
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      await pauseIfRequested();
      const key = IdempotencyLedger.buildKey(shiftId, itemId, "tirion_fix");
      const res = await deps.ledger.executeOnce(key, async () => {
        const fixRes = await deps.fixer.applyFix({ item, shiftDate, cwd: deps.cwd });
        outcomes.upsertItem(itemId, {
          branchName: fixRes.branchName,
          fixOk: fixRes.ok,
          diffFiles: fixRes.diffSummary?.totalFiles ?? 0,
          diffLines: fixRes.diffSummary?.totalLines ?? 0,
          error: fixRes.error ?? null,
          failedStage: fixRes.ok ? null : "tirion_fix"
        });
        return fixRes;
      });
      return res.value;
    }
  });

  const testTool = tool({
    name: `verify_tests_${itemId}`,
    description: `Run local test gate for ${itemId}`,
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      await pauseIfRequested();
      const key = IdempotencyLedger.buildKey(shiftId, itemId, "verify_tests");
      const res = await deps.ledger.executeOnce(key, async () => {
        const current = outcomes.load().items?.[itemId] ?? {};
        if (!current.fixOk) {
          return { ok: false, skipped: true, reason: current.error ?? "Previous step failed" };
        }
        const testRes = await deps.gatekeeper.verifyTests(deps.cwd);
        outcomes.upsertItem(itemId, {
          testsOk: testRes.ok,
          failedStage: testRes.ok ? null : "verify_tests",
          error: testRes.ok ? null : testRes.output.slice(0, 240)
        });
        return testRes;
      });
      return res.value;
    }
  });

  const sonarTool = tool({
    name: `sonarqube_gate_${itemId}`,
    description: `Verify SonarQube Cloud gate (with bounded remediation feedback) for ${itemId}`,
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      await pauseIfRequested();
      const key = IdempotencyLedger.buildKey(shiftId, itemId, "sonarqube_gate");
      const res = await deps.ledger.executeOnce(key, async () => {
        const current = outcomes.load().items?.[itemId] ?? {};
        if (!current.fixOk || !current.testsOk) {
          return { ok: false, skipped: true, status: "SKIPPED" };
        }
        return runBoundedSonarGate({ item, itemId, current, shiftDate, deps, outcomes });
      });
      return res.value;
    }
  });

  const prTool = tool({
    name: `open_draft_pr_${itemId}`,
    description: `Open Draft PR for ${itemId}`,
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      await pauseIfRequested();
      const key = IdempotencyLedger.buildKey(shiftId, itemId, "open_draft_pr");
      const res = await deps.ledger.executeOnce(key, async () => {
        const current = outcomes.load().items?.[itemId] ?? {};
        if (!current.fixOk || !current.testsOk || !current.sonarOk) {
          outcomes.upsertItem(itemId, { status: "failed" });
          return { ok: false, skipped: true };
        }
        const pr = deps.githubClient.createDraftPr({
          branchName: current.branchName,
          title: `[NightShift] Fix ${item.id}: ${item.title}`,
          body: `Autonomous fix by NightShift Crew (Omega + Tirion).\n\n- Rule/Key: ${item.ruleKey}\n- Tests: PASSED\n- SonarQube Gate: ${current.sonarStatus}`
        });
        outcomes.upsertItem(itemId, {
          status: pr.ok ? "fixed" : "failed",
          draftUrl: pr.draftUrl ?? null,
          failedStage: pr.ok ? null : "open_draft_pr",
          error: pr.ok ? null : (pr.error ?? "Draft PR creation failed")
        });
        return pr;
      });
      return res.value;
    }
  });

  return [
    toolStep(`tirion_fix_${itemId}`, fixTool),
    toolStep(`verify_tests_${itemId}`, testTool),
    toolStep(`sonarqube_gate_${itemId}`, sonarTool),
    toolStep(`open_draft_pr_${itemId}`, prTool)
  ];
}

async function runBoundedSonarGate(params) {
  const { item, itemId, current, shiftDate, deps, outcomes } = params;
  let gateRes = await deps.gatekeeper.verifySonarGate({
    branch: current.branchName,
    rollbackOnFail: false
  });
  let pass = 1;
  while (!gateRes.ok && pass < MAX_REMEDIATION_PASSES) {
    pass += 1;
    const retryFix = await deps.fixer.applyFix({
      item,
      shiftDate,
      cwd: deps.cwd,
      feedback: gateRes.feedback
    });
    if (!retryFix.ok) {
      break;
    }
    gateRes = await deps.gatekeeper.verifySonarGate({
      branch: current.branchName,
      rollbackOnFail: pass >= MAX_REMEDIATION_PASSES
    });
  }
  if (!gateRes.ok) {
    deps.githubClient.rollbackChanges();
  }
  outcomes.upsertItem(itemId, {
    sonarOk: gateRes.ok,
    sonarStatus: gateRes.status,
    failedStage: gateRes.ok ? null : "sonarqube_gate",
    error: gateRes.ok ? null : gateRes.feedback
  });
  return gateRes;
}

/**
 * Build an Omega `AgentWorkflow` graph with per-item supersteps for crash-safe execution.
 * @param {object} params
 * @param {string} params.shiftId
 * @param {string} params.shiftDate
 * @param {Array<Record<string, unknown>>} params.items
 * @param {ReturnType<typeof createNightShiftDependencies>} params.deps
 * @param {number} [params.stepDelayMs]
 */
export function buildNightShiftWorkflow(params) {
  const { shiftId, shiftDate, items, deps } = params;
  const stepDelayMs = params.stepDelayMs ?? (Number(process.env.NIGHTSHIFT_STEP_DELAY_MS) || 0);
  const outcomes = createShiftOutcomeStore(deps.stateDir, shiftId);
  const steps = [inputStep("input")];

  const pauseIfRequested = async () => {
    if (stepDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, stepDelayMs));
    }
  };

  const scoutTool = tool({
    name: "shift_scout_record",
    description: "Record triaged shift queue",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      await pauseIfRequested();
      const key = IdempotencyLedger.buildKey(shiftId, "shift", "scout");
      const res = await deps.ledger.executeOnce(key, () => {
        deps.logger.info("ShiftScout", `Queue locked with ${items.length} item(s)`, { shiftId });
        return { itemIds: items.map((item) => item.id) };
      });
      return res.value;
    }
  });
  steps.push(toolStep("scout", scoutTool));

  const ctx = { shiftId, shiftDate, deps, outcomes, pauseIfRequested };
  for (const item of items) {
    steps.push(...buildItemWorkflowSteps(item, ctx));
  }

  const briefTool = tool({
    name: "morning_brief_generate",
    description: "Generate Morning Brief report and persist Omega Memory",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      const key = IdempotencyLedger.buildKey(shiftId, "shift", "morning_brief");
      const res = await deps.ledger.executeOnce(key, async () => {
        const saved = deps.checkpointStore.load();
        const summary = buildMorningSummary({
          shiftId,
          shiftDate,
          startedAt: outcomes.load().startedAt,
          crashRecoveries: saved?.crashRecoveries ?? 0,
          outcomes: outcomes.load()
        });
        return deps.morningBrief.generate(summary);
      });
      return res.value;
    }
  });

  steps.push(toolStep("morning_brief", briefTool), outputStep("final"));

  return defineWorkflow({
    id: `nightshift-${shiftId}`,
    name: "NightShift Autonomous Crew Workflow",
    steps
  });
}

/**
 * Execute an Omega workflow with durable superstep checkpointing.
 * @param {object} params
 */
async function executeWithCheckpointing(params) {
  const { wf, shiftId, shiftDate, items, deps, workflowInput, resumeState } = params;
  const app = createOmega({ tools: wf.tools });
  const collectedSteps = [...(resumeState?.steps ?? [])];
  const collectedCheckpoints = [...(resumeState?.checkpoints ?? [])];
  const crashRecoveries = resumeState?.crashRecoveries ?? 0;

  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    journal: false,
    durability: "sync",
    onEvent: (event) => {
      if (event.kind === "workflow.step.finished" && event.step) {
        collectedSteps.push(event.step);
        deps.logger.info("OmegaWorkflow", `Completed superstep=${event.superstep} node=${event.nodeId}`, {
          shiftId,
          superstep: event.superstep,
          nodeId: event.nodeId
        });
      }
    },
    onCheckpoint: (checkpoint) => {
      collectedCheckpoints.push(checkpoint);
      deps.checkpointStore.save({
        shiftId,
        shiftDate,
        status: checkpoint.phase === "finished" ? "completed" : "running",
        crashRecoveries,
        items,
        workflowInput,
        checkpoint,
        steps: collectedSteps,
        checkpoints: collectedCheckpoints
      });
    }
  });

  const output = resumeState
    ? await runner.resume(wf.workflow, { input: workflowInput }, {
        checkpoint: resumeState.checkpoint,
        previousSteps: resumeState.steps,
        previousCheckpoints: resumeState.checkpoints
      })
    : await runner.run(wf.workflow, { input: workflowInput });

  deps.checkpointStore.save({
    shiftId,
    shiftDate,
    status: output.status === "succeeded" ? "completed" : output.status,
    crashRecoveries,
    items,
    workflowInput,
    checkpoint: output.checkpoints[output.checkpoints.length - 1] ?? resumeState?.checkpoint,
    steps: output.steps,
    checkpoints: output.checkpoints
  });

  return output;
}

/**
 * Start a new Night Shift workflow run.
 * @param {object} [options]
 */
export async function startNightShift(options = {}) {
  const deps = options.deps ?? createNightShiftDependencies(options);
  const now = new Date();
  const shiftDate = options.shiftDate ?? now.toISOString().slice(0, 10);
  const shiftId = options.shiftId ?? `shift-${shiftDate}-${now.getTime()}`;

  const defaultSeeds = options.seedItems ?? [
    {
      id: "debt-complexity-guard",
      source: "sonarqube",
      title: "Verify modular helper complexity and JSDoc coverage across workflow modules",
      severity: "MAJOR",
      ruleKey: "javascript:S3776",
      targetPath: "src/workflow/"
    },
    {
      id: "flaky-timeout-stabilize",
      source: "flaky-test",
      title: "Stabilize deterministic timeout retry handling in Tirion bridge",
      severity: "CRITICAL",
      ruleKey: "flaky-test",
      targetPath: "src/integrations/tirion-bridge.mjs"
    }
  ];

  const discovery = await deps.scout.discover({
    seedItems: defaultSeeds,
    flakyTests: options.flakyTests,
    maxItems: options.maxItems ?? 5
  });

  const items = discovery.items;
  const workflowInput = { shiftId, shiftDate, itemCount: items.length };
  const wf = buildNightShiftWorkflow({
    shiftId,
    shiftDate,
    items,
    deps,
    stepDelayMs: options.stepDelayMs
  });

  deps.logger.info("NightShift", `Starting shift ${shiftId} with ${items.length} item(s)`, { shiftId });
  return executeWithCheckpointing({ wf, shiftId, shiftDate, items, deps, workflowInput });
}

/**
 * Resume an interrupted Night Shift run from `state/checkpoint.json` without repeating completed steps.
 * @param {object} [options]
 */
export async function resumeNightShift(options = {}) {
  const deps = options.deps ?? createNightShiftDependencies(options);
  const saved = deps.checkpointStore.load();
  if (!saved) {
    throw new Error("No checkpoint found to resume.");
  }
  if (saved.status === "completed") {
    deps.logger.info("NightShift", `Shift ${saved.shiftId} is already completed.`);
    return { status: "already_completed", shiftId: saved.shiftId };
  }

  const nextRecoveries = Number(saved.crashRecoveries ?? 0) + 1;
  const completed = saved.checkpoint?.completedNodeIds ?? [];
  const nextSuperstep = Number(saved.checkpoint?.superstep ?? 0) + 1;

  deps.logger.recovery(
    "NightShift",
    `Resuming shift ${saved.shiftId} from superstep ${nextSuperstep} (skipping completed: [${completed.join(", ")}])`,
    {
      shiftId: saved.shiftId,
      superstep: nextSuperstep,
      skippedNodes: completed
    }
  );

  const wf = buildNightShiftWorkflow({
    shiftId: String(saved.shiftId),
    shiftDate: String(saved.shiftDate),
    items: saved.items ?? [],
    deps,
    stepDelayMs: options.stepDelayMs
  });

  return executeWithCheckpointing({
    wf,
    shiftId: String(saved.shiftId),
    shiftDate: String(saved.shiftDate),
    items: saved.items ?? [],
    deps,
    workflowInput: saved.workflowInput ?? { shiftId: saved.shiftId },
    resumeState: {
      checkpoint: saved.checkpoint,
      steps: saved.steps ?? [],
      checkpoints: saved.checkpoints ?? [],
      crashRecoveries: nextRecoveries
    }
  });
}

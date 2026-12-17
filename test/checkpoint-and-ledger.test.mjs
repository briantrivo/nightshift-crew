import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CheckpointStore } from "../src/workflow/checkpoint-store.mjs";
import { IdempotencyLedger } from "../src/workflow/idempotency-ledger.mjs";

test("CheckpointStore saves atomically and tracks pending recovery status", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ns-cp-"));
  try {
    const store = new CheckpointStore({ stateDir: dir });
    assert.equal(store.load(), null);
    assert.equal(store.hasPendingRecovery(), false);

    store.save({ shiftId: "shift-1", status: "running", superstep: 1 });
    assert.equal(store.hasPendingRecovery(), true);
    assert.equal(store.load()?.shiftId, "shift-1");

    store.save({ shiftId: "shift-1", status: "completed", superstep: 3 });
    assert.equal(store.hasPendingRecovery(), false);
    assert.equal(store.readHistory().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("IdempotencyLedger executeOnce runs external effect once and replays cached result", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ns-ledger-"));
  try {
    const ledger = new IdempotencyLedger({ stateDir: dir });
    const key = IdempotencyLedger.buildKey("shift-1", "task-a", "open_draft_pr");
    let invocations = 0;

    const first = await ledger.executeOnce(key, async () => {
      invocations += 1;
      return { prUrl: "https://github.com/org/repo/pull/1" };
    });
    const second = await ledger.executeOnce(key, async () => {
      invocations += 1;
      return { prUrl: "https://github.com/org/repo/pull/2" };
    });

    assert.equal(invocations, 1);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.value.prUrl, "https://github.com/org/repo/pull/1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNightShiftBranchName,
  isBlockedPath,
  validateDiffBudget,
  validateTargetBranch
} from "../src/workflow/safety-guardrails.mjs";

test("validateTargetBranch blocks main/master and enforces nightshift/<date>/<task>", () => {
  assert.equal(validateTargetBranch("main").allowed, false);
  assert.equal(validateTargetBranch("master").allowed, false);
  assert.equal(validateTargetBranch("feature/random").allowed, false);

  const branch = buildNightShiftBranchName("2026-12-17", "Fix S3776!");
  assert.equal(branch, "nightshift/2026-12-17/fix-s3776");
  assert.equal(validateTargetBranch(branch).allowed, true);
});

test("isBlockedPath detects sensitive files and lockfiles", () => {
  assert.equal(isBlockedPath(".env"), true);
  assert.equal(isBlockedPath("config/.env.production"), true);
  assert.equal(isBlockedPath(".github/workflows/sonarcloud.yml"), true);
  assert.equal(isBlockedPath("package-lock.json"), true);
  assert.equal(isBlockedPath("certs/signing.pem"), true);
  assert.equal(isBlockedPath("src/workflow/checkpoint-store.mjs"), false);
});

test("validateDiffBudget enforces max 5 files, max 250 lines, and blocked paths", () => {
  const valid = validateDiffBudget({
    files: [
      { path: "src/a.mjs", additions: 20, deletions: 10 },
      { path: "test/a.test.mjs", additions: 30, deletions: 5 }
    ]
  });
  assert.equal(valid.allowed, true);
  assert.equal(valid.totalFiles, 2);
  assert.equal(valid.totalLines, 65);

  const tooManyLines = validateDiffBudget({
    files: [{ path: "src/a.mjs", additions: 260, deletions: 0 }]
  });
  assert.equal(tooManyLines.allowed, false);

  const tooManyFiles = validateDiffBudget({
    files: [1, 2, 3, 4, 5, 6].map((n) => ({ path: `src/f${n}.mjs`, additions: 2, deletions: 0 }))
  });
  assert.equal(tooManyFiles.allowed, false);

  const blocked = validateDiffBudget({
    files: [{ path: ".env", additions: 1, deletions: 0 }]
  });
  assert.equal(blocked.allowed, false);
});

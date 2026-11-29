# File size gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native execution chosen by the human partner). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make a modular file-size check that fails `npm run check` on any new or grown file over 400 lines while tracking today's debt in one editable baseline.

**Architecture:** `SYSTEM/file-size/` owns the whole responsibility: config, walk/measure, baseline comparison, report, CLI. `SYSTEM/checks.js` calls the CLI via the existing `runReport()` so a nonzero exit becomes a failed check. Baseline records current paths with line counts; violations are files absent from the baseline or grown past its count.

**Tech Stack:** Node.js CommonJS, `node:test`, no new dependencies.

**Spec:** `DOCS/decisions/142-размер-файлов-стал-обязательной-проверкой.md`

## Global Constraints

- Threshold exactly 400 lines, counted as `text.split('\n').length` (same as the old `checkSize`).
- All text files of any extension; binaries are skipped by a NUL byte; skip dirs exactly as in `SYSTEM/checks.js`, plus `package-lock.json`.
- `--root <dir>` must keep working (branch gate runs checks against another working copy).
- No new npm dependencies. `npm run check` must stay single-command.
- Do not touch the 38 uncommitted files from other sessions; commit only files of this task.

## Review Focus

- A file over 400 that is new relative to the baseline must fail; test in `check.test.js` with a temp root.
- A known debt that grew past its recorded count must fail; test in `check.test.js`.
- A file exactly at 400 must not be reported; test in `measure.test.js`.
- Skipped directories and non-code extensions must not be measured; test in `measure.test.js`.
- A debt that shrank below 400 must be reported as resolved, not as a failure; test in `check.test.js`.
- `npm run check` must fail when the CLI exits nonzero; verified by running the real command at the end.

---

### Task 1: measure with one config

**Files:** Create `SYSTEM/file-size/config.js`, `SYSTEM/file-size/measure.js`, `SYSTEM/file-size/measure.test.js`; modify `package.json`

**Interfaces:**
- Produces: `CONFIG` with `MAX_LINES`, `EXTENSIONS`, `SKIP`; `measure(root, config = CONFIG)` → array of `{ file, lines }`, paths relative to root with `/`, sorted by lines descending.

- [ ] Step 1: write failing tests in `measure.test.js` using a temp tree: a 401-line `.js` found, a 400-line `.js` not found, a 500-line `.js` inside a skipped dir not found, a 500-line `.md` not found, multiple hits sorted descending.
- [ ] Step 2: run `node --test SYSTEM/file-size/measure.test.js`, confirm failures are "module not found".
- [ ] Step 3: implement `config.js` and `measure.js` minimally.
- [ ] Step 4: run the test file, confirm PASS; add it to the `test` script in `package.json`.
- [ ] Step 5: no commit yet — the project commits one finished result once, after all tasks and the final `npm run check`.

### Task 2: compare against debt baseline and report

**Files:** Create `SYSTEM/file-size/compare.js`, `SYSTEM/file-size/report.js`, `SYSTEM/file-size/compare.test.js`; modify `package.json`

**Interfaces:**
- Consumes: `measure()` shape `{ file, lines }`.
- Produces: `compare(measured, baseline)` → `{ violations: [{ file, lines, reason }], resolved: [file] }` where `reason` is `'new'` or `'grown'`; `format({ violations, measured, resolved, maxLines })` → string.

- [ ] Step 1: write failing tests: new file is a violation with reason `new`; growth above the recorded count is `grown`; unchanged debt is not a violation; debt missing from measured is in `resolved`.
- [ ] Step 2: run the test file, confirm failures.
- [ ] Step 3: implement `compare.js` and `report.js` minimally.
- [ ] Step 4: run the test file, confirm PASS; add to `package.json` test script.

### Task 3: CLI, baseline, and wiring into npm run check

**Files:** Create `SYSTEM/file-size/check.js`, `SYSTEM/file-size/baseline.json`, `SYSTEM/file-size/check.test.js`; modify `SYSTEM/checks.js`, `package.json`, `DOCS/agents/проверка.md`, `CHECKPOINT.md`, `VERSION.md`

**Interfaces:**
- Consumes: `measure`, `compare`, `format`.
- Produces: `check(root, baseline)` → result object; CLI accepts `--root <dir>` and `--baseline <file>`, exit code 1 when `violations.length > 0`.

- [ ] Step 1: write failing tests spawning the CLI against temp roots: clean case exits 0, new oversized file exits 1 and names it, grown debt exits 1.
- [ ] Step 2: run the test file, confirm failures.
- [ ] Step 3: implement `check.js` and write `baseline.json` from the 7 current code files.
- [ ] Step 4: run the test file, confirm PASS; add to `package.json` test script.
- [ ] Step 5: replace inline `checkSize()` in `SYSTEM/checks.js` with `runReport()` of the new CLI; import the shared `SKIP` from `config.js` for the other walks.
- [ ] Step 6: update `DOCS/agents/проверка.md` and `CHECKPOINT.md` so they say the size check now fails the command.
- [ ] Step 7: run `npm test` and `npm run check` (once, after all edits); both must pass on the current tree.
- [ ] Step 8: append `v0.0.218 - ...` to `VERSION.md`; stage only this task's files by name; commit; push.

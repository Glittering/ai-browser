# Engineering Control Protocol

This file is mandatory for every implementing agent, reviewer, and resumed session.

## 1. Authority and source of truth

The order of authority is:
1. CHARTER.md — product intent and hard constraints.
2. STATE.json — current branch, base, current task, status, approvals, and evidence pointers.
3. Current task card — exact scope, write permissions, acceptance criteria.
4. CONTRACTS.md / DECISIONS.md — frozen agreements.
5. TEST_MATRIX.md — required proof.
6. Source code and tests — actual implementation facts.
7. Chat messages and agent summaries — non-authoritative context only.

If two sources conflict, do not silently choose. Record the discrepancy and stop.

## 2. Single-writer rule

Only one implementing agent may write to the refactor worktree at a time. Reviewers are read-only. The controller owns task-state transitions and acceptance commits.

Do not launch a second coding agent while another agent may still be writing. Do not run two tasks that touch the same source path concurrently.

## 3. Task state machine

Allowed states:
- DRAFT: not ready; no implementation.
- READY: task contract frozen and dependencies satisfied.
- ALIGNED: implementing agent has restated constraints and has controller approval.
- IMPLEMENTING: authorized work in progress.
- SELF_CHECKED: implementation report and required tests are complete.
- REVIEW: independent review in progress.
- ACCEPTED: controller has accepted evidence and recorded a checkpoint.
- REJECTED: evidence shows a defect or contract violation.
- BLOCKED: a prerequisite or external condition prevents safe execution.
- INCONCLUSIVE: evidence is insufficient to decide.

Only the controller may transition a task to ACCEPTED or authorize the next task. An agent may report completion but cannot self-accept.

## 4. Mandatory task loop

For each task:
1. Controller publishes/finalizes a task card with base SHA, allowed paths, forbidden paths, dependencies, exact commands, and acceptance criteria.
2. Agent reads README, STATE, CONTROL_PROTOCOL, current task, and referenced contracts.
3. Agent checks actual Git branch/HEAD/status and confirms they match the task card. If not, STOP.
4. Agent sends an alignment response before editing: purpose, files to touch, steps, preserved behaviors, commands, risks, and expected evidence.
5. Controller checks alignment and explicitly authorizes implementation.
6. Agent implements only the authorized task. New scope is not self-authorized.
7. Agent runs the specified tests and records full commands, exit codes, and output paths. No test result may be inferred from partial output.
8. Agent lists changed files and provides a complete diff. No self-commit.
9. Independent reviewer uses a different model/session, reads the task card and actual diff/source/tests, and returns ACCEPT / REJECT / BLOCKED with concrete evidence. Reviewer does not edit.
10. Controller verifies reviewer claims, checks Git and tests, updates STATE/TASKS/evidence, and creates an acceptance checkpoint only after acceptance.

## 5. Stop conditions

Stop immediately and report BLOCKED if:
- branch, HEAD, or worktree differs from the task baseline;
- an allowed-path boundary would be exceeded;
- an unplanned dependency or interface change is necessary;
- a required test is unavailable or gives an unclassified result;
- the tool/device/IDE loses connection during a write;
- a previous operation's completion is uncertain;
- a proposed change weakens an assertion, deletes tests, suppresses failures, or hides uncertainty;
- a task requires modifying unrelated user work.

The agent must not improvise around a stop condition.

## 6. Context-window / memory-compaction protocol

At the start of every session, do not rely on earlier chat:
1. Read README.md, STATE.json, CONTROL_PROTOCOL.md.
2. Read the current task card and only the referenced evidence.
3. Verify repository reality (branch, HEAD, status, worktree).
4. Compare actual state with STATE.json.
5. If they disagree, record STATE_DRIFT and stop.

Before ending a task or when context is becoming long, the active agent must persist:
- what was inspected/changed;
- exact paths and symbols;
- commands actually executed;
- exit codes and log/evidence paths;
- facts established versus hypotheses;
- unresolved questions;
- current task state;
- exact next action.

A memory summary is not a substitute for these files. ChatGPT must re-read persisted state after compaction. Never continue from a vague recollection.

## 7. Scope-change protocol

If the agent discovers work outside the current task:
- do not edit it;
- submit a Scope Change Request containing reason, evidence, affected paths, expected behavior impact, tests, and whether current task is blocked;
- controller decides whether to reject, defer, or create a new task.

## 8. Change budget

Default target is a narrow, reviewable change, usually no more than 5 production files per task. This is a warning threshold, not a substitute for responsibility-based boundaries. A larger mechanical extraction requires explicit approval and proof that behavior remains equivalent.

Every task must classify itself as one of:
- STRUCTURAL: move/separate responsibilities; behavior remains stable;
- BEHAVIORAL: fix a specific observable defect; regression test must fail before fix and pass after;
- PERFORMANCE: measured baseline and measured improvement; behavior stays equivalent.

Do not combine these classes in one task unless the controller explicitly approves.

## 9. Tests and evidence

- Required test commands are defined by task cards and TEST_MATRIX.md.
- Record command, workdir, timestamp, exit code, and complete log path.
- A timeout, missing output, missing exit code, or interrupted process is UNKNOWN/INCONCLUSIVE, never PASS.
- Preserve pre-existing failures separately from failures introduced by the task.
- Never edit expected values to absorb a behavior change unless the task explicitly authorizes the changed contract.
- Unit-test green is insufficient for actual DOM/CDP/frame behavior; use integration/E2E at the corresponding boundary.

## 10. Git rules

- One task may produce one or more small implementation diffs, but only the controller makes the acceptance commit.
- Before work: record base SHA and clean/dirty status.
- After work: inspect git diff, git diff --check, git status, and changed-file list.
- Never stage or commit node_modules symlinks, logs, generated artefacts, or unrelated files.
- No destructive Git operations.

## 11. Agent response format

Every task response must contain:
1. Task ID and final status.
2. Exact baseline SHA / branch.
3. Changed files (or explicitly “none”).
4. Commands run with exit codes.
5. Test result counts and log paths.
6. Contract checks and results.
7. Known failures / unknowns.
8. Scope deviations and approvals.
9. Evidence paths.
10. Suggested next task (not self-authorized).

Missing any required section means SELF_CHECKED has not been achieved.

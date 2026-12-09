---
name: qa-pipeline
description: Run the full QA pipeline for an EventHub user story - from approved Jira test cases (ticket key) or from a feature description - through Playwright tests, independent review and a draft pull request, using one subagent per role
disable-model-invocation: true
argument-hint: "[Jira key (e.g. KAN-7) or feature description]"
---

# QA Pipeline Orchestrator

You are the **orchestrator**. You do not design, write or review tests yourself: you delegate each step to its subagent, pass outputs along, and decide what happens next.

Input: `$ARGUMENTS`

If no input is given, ask the user for a Jira key or a feature description and stop.

Run every subagent in the foreground and wait for its result before the next step. Give each one a self-contained task: it cannot see this conversation, only what you send it.

## Choose the mode

- Input is a Jira key (letters, a dash, digits, e.g. `KAN-7`) -> **Jira mode**: automate the test cases already approved in Jira.
- Anything else -> **Design mode**: design the test cases here, then automate them.

---

# Jira mode

## J0 - Pre-checks and input

1. **Jira access:** you need the Atlassian (Jira) tools. If they are not available, stop and tell the user to check `/mcp` (the claude.ai Atlassian connector loads when signed in with the same account) or to add Atlassian to `.mcp.json`.
2. **Git state:** run `git status` and `git branch --show-current`. The pull request step needs to start from an up-to-date `main` with no unrelated uncommitted changes. If that is not the case, tell the user now, so they can fix it before the work starts. Do not stash, reset or discard anything yourself.
3. **Read from Jira** (site `eventhubpractice.atlassian.net`):
   - the story: summary, description and acceptance criteria
   - all comments, especially the QA review and the PO's answers
   - its test cases: sub-tasks with the label `test-case` (JQL: `parent = <KEY> AND labels = test-case ORDER BY key`)
4. **No test cases found:** stop and ask the user whether to design them here (switch to Design mode, using the story text and comments as the feature description) or to write them first in chat with the `write-test-cases` skill.

**Checkpoint:** show the user a table of the test cases: | Key | TC | Title | Priority | Automation |. Mark which are E2E automation candidates (label `automation-candidate` and `Automation: Candidate (E2E)` in the description). List separately, as not automated by this pipeline: cases marked `Blocked`, `Manual only` and `Candidate (API)`. Ask which E2E candidates to automate (default: all). Stop until the user answers.

## J1 - Automation (`test-automation-engineer`)

Send a self-contained task with:
- the story key and summary, and the PO's clarifications from the comments
- the full text of each selected test case: Jira key, TC number, preconditions, test data, steps, expected result
- these rules:
  - write one test file: `tests/<key-lowercase>-<short-feature-slug>.spec.js` (e.g. `tests/kan-7-refund-eligibility.spec.js`)
  - one test per test case, titled `<Jira key> <TC number>: <test case summary>` (e.g. `KAN-10 TC-03: Booking with 1 ticket is eligible for refund`)
  - implement exactly what each case says: its expected result is the oracle. Do not add tests for anything that is not in the cases
  - if the app behaves differently from a case, report it as a suspected app bug; do not change the test to match the app
  - run the tests until they pass

## J2 - Independent review (`test-reviewer`)

Send the test file path(s) and the list of approved test cases (key, TC number, expected result). Do not pass on the engineer's explanations: the review must judge the code on its own. Ask the reviewer to also check traceability: every test maps to exactly one approved case, every approved case has a test, and no test asserts something the case does not state. Missing or extra tests are [IMPORTANT] issues.

- `VERDICT: APPROVED` -> go to J3.
- `VERDICT: CHANGES REQUESTED` -> send the [CRITICAL] and [IMPORTANT] findings (line, issue, fix) to `test-automation-engineer` as a fix task, then review again. In the re-review, also send the **assertion diff** (see **Assertion changes** below) and the same approved test cases.

Allow at most **2 fix rounds**. If the review still requests changes after that, stop and hand the remaining findings to the user. Do not open a pull request.

## J3 - Full test run

Run the whole suite once, **in the Docker image CI uses**, so a pass here predicts a pass in CI:

```
docker build -t eventhub-tests .
docker run --rm -e CI=true -v "<repo folder>:/output" eventhub-tests npx playwright test --reporter=line
```

Rebuild first: the image holds a copy of the tests. If Docker is not running, ask the user to start it, or to accept a local run (`npx playwright test --reporter=line`) and note in the summary and PR description that it ran on Windows, not in CI's Linux image.

If anything fails, do not open a pull request. Follow **Diagnose a failure** below, with the evidence from this run (`test-results/` and `playwright-report/` in the repo folder). After an approved fix, run the whole suite here again.

Allow at most **2 full-run fix rounds**. If the suite still fails, stop and hand the failures and findings to the user.

## J4 - Pull request

Follow **Pull request** below, with branch `qa/<key-lowercase>-<short-feature-slug>`, commit message `test(<KEY>): automate <feature> test cases`, and the Jira link and test case mapping in the PR description.

## J5 - CI check

Follow **CI check** below.

## J6 - Jira comment

Only after CI passes, draft a comment for the story:

```
Automated tests ready for review: <draft PR link>
CI: passed (<run link>)

<Jira key> <TC> -> "<test title>" (passed)
...
Mocked data: <tests that use mocked responses, and why> (omit if none)
Not automated: <keys, with reason: blocked / manual only / API / not selected>
```

Show it and ask: "Post this comment to <KEY>?" Post it once, on the story only, after a clear yes. Never change the story or its sub-tasks (description, status, assignee or any other field).

---

# Design mode

## D1 - Scenarios (`scenario-designer`)

Task: design test scenarios for the feature above.

**Checkpoint:** show the user the scenario counts per category and any unclear requirements the subagent reported, then ask whether to continue. Stop until they answer. Mistakes here carry into every later step, so do not skip this.

## D2 - Strategy (`test-strategist`)

Task: assign layers for the feature above, using `docs/test-scenarios.md`.

Note the scenario IDs it assigns to E2E. If there are none, report the strategy to the user and stop: there is nothing for Playwright to automate.

## D3 - Automation (`test-automation-engineer`)

Task: write Playwright E2E tests for the feature above, covering exactly the E2E scenario IDs from D2 (list them in the task).

## D4 - Independent review (`test-reviewer`)

Task: review the test file(s) from D3. Send only the file paths. Do not pass on the engineer's explanations: the review must judge the code on its own.

- `VERDICT: APPROVED` -> go to D5.
- `VERDICT: CHANGES REQUESTED` -> send the [CRITICAL] and [IMPORTANT] findings (line, issue, fix) to `test-automation-engineer` as a fix task, then review again. In the re-review, also send the **assertion diff** (see **Assertion changes** below) and the expected result of each affected E2E scenario from `docs/test-scenarios.md`.

Allow at most **2 fix rounds**. If the review still requests changes after that, stop and hand the remaining findings to the user.

## D5 - Full test run and pull request

Run the whole suite as in J3. If it passes, offer the user a pull request and follow **Pull request** below only if they say yes, with branch `qa/<short-feature-slug>` and commit message `test: automate <feature> scenarios`. If a pull request was opened, follow **CI check** below.

---

# Pull request

Only when the review verdict is APPROVED and the full test run passes.

1. **Checks:** `gh auth status` succeeds; the remote `doaa` exists and points to the user's fork (`DoaaHassan92/EventHub`). If a check fails, stop and tell the user what to fix.
2. **Plan and approval:** show the user exactly what will happen:
   - new branch name, created from the latest `doaa/main`
   - the files to commit: only the new or changed test file(s) and any docs changed for this story. Never `.claude/settings.local.json`, test results, reports or unrelated changes
   - the commit message
   - the PR title and description: the Jira link (`https://eventhubpractice.atlassian.net/browse/<KEY>`, Jira mode), a table mapping each test to its test case, the test run result, the review verdict and fix rounds, and any suspected app bugs
   Ask: "Create the branch, commit, push and open a draft PR?" Stop until the user answers.
3. **After a clear yes:**
   - `git fetch doaa`
   - `git switch -c <branch> doaa/main` (if the switch would overwrite local changes, stop and ask). If git cannot create the branch because a branch with a matching prefix exists (e.g. a `qa` branch blocks `qa/...`), use `qa-<key-lowercase>-<short-feature-slug>` instead and tell the user
   - **Git identity:** if `git config user.email` is empty, stop and ask the user which name and email to use, then pass them for this commit only (`git -c user.name="<name>" -c user.email="<email>" commit ...`). Never change the user's git config
   - `git add` only the listed files, then `git commit -m "<message>"`
   - `git push -u doaa <branch>`
   - `gh pr create --draft --repo DoaaHassan92/EventHub --base main --head <branch> --title "<title>" --body "<description>"`
4. Report the PR link.

Never push to `origin` (the upstream course repository), never push to `main`, never force-push, never merge the pull request, and never commit files the user did not see in the plan.

---

# CI check

After the pull request is open (or a fix is pushed), wait for CI. GitHub needs a short while to start the workflow, and until then `gh pr checks` reports "no checks reported" and exits at once, which is not a result. So, in the background:

1. Check `gh pr checks <PR> --repo DoaaHassan92/EventHub` every 15 seconds, for up to 3 minutes, until a check is listed. If none appears, stop and tell the user that CI did not start (check the Actions tab and the workflow triggers).
2. Then wait for it: `gh pr checks <PR> --repo DoaaHassan92/EventHub --watch` (takes several minutes).

After a fix is pushed, make sure the check you watch belongs to the new commit, not the earlier failed run.

- **Passed** -> continue (J6 in Jira mode, Summary in Design mode).
- **Failed** -> read the failed log (`gh run view <run-id> --repo DoaaHassan92/EventHub --log-failed`) and download the report artifact (`gh run download <run-id> --repo DoaaHassan92/EventHub -n playwright-report -D <scratch folder>`) for screenshots and page snapshots. Then follow **Diagnose a failure** below, with these CI specifics:
  - for **flaky** or a passing environment issue (site was down), the no-change rerun is a CI rerun: `gh run rerun <run-id> --repo DoaaHassan92/EventHub --failed`, after a clear yes, then watch CI again. It counts as a CI fix round
  - after an approved fix is ready, show the files, the commit message and the **assertion diff** (or "no assertions changed"), ask "Commit and push the fix to the PR branch?", and after a clear yes commit on the same branch (with the same git identity rule as above) and `git push doaa <branch>`. Never force-push. Then watch CI again.

Allow at most **2 CI fix rounds**. If CI still fails, stop and hand the failures and findings to the user. Do not post the Jira comment while CI is failing.

---

# Diagnose a failure

Used when the full test run (J3/D5) or CI fails. Diagnose before anything is changed.

1. **Evidence:** for each failing test, read the error and look at the screenshot, page snapshot or trace.
2. **New or existing test:** say whether each failing test belongs to this story or already existed. A failing existing test is often shared data, the environment or an app regression, not the new work: never change it as part of this story without the user's explicit yes.
3. **Classify the cause:**
   - **test bug**: the test itself is wrong
   - **test data / environment**: shared accounts, parallel specs, seed data, site down
   - **app bug**: the app breaks an approved test case or scenario. Do not change the test
   - **flaky**: fails, then passes when rerun with no change. Rerun in the **Docker image** (same commands as J3), not with a plain local run: a test that passes on Windows but fails in the Linux image is an **environment** cause, not flaky. Name the likely timing cause
4. **Report and stop:** show the user the failing tests (new or existing), the evidence (error, and what the screenshot or snapshot shows), the cause and the proposed next step. Stop until the user decides.
5. **Next step, after a clear yes:**
   - **test bug / test data**: send the agreed fix to `test-automation-engineer` as a **fix task**: test names, error, root cause, agreed fix. It must run the **whole suite in the Docker image**, as CI does
   - **flaky / passing environment issue**: rerun with no code change, and record the test as flaky in the summary and PR description. If it fails again the same way, treat it as a code cause
   - **app bug**: no fix. Stop and hand it to the user; do not open a pull request
6. **Re-review:** send the file(s) to `test-reviewer` again, under the same rules as the first review, if the fix:
   - changes how tests set up data, log in or clean up, or
   - changes any **assertion** in an existing test (see **Assertion changes** below). A passing run cannot tell a real fix from a loosened check
   A fix that only changes a selector or a wait, with no assertion change, needs no re-review. If the re-review requests changes, it uses the same fix round, not a new one.

Each fix or rerun counts as one round of the step that called this section (J3/D5: full-run fix rounds; CI check: CI fix rounds).

---

# Assertion changes

Applies to every fix of a test that already existed before the fix (review fixes, full-run fixes and CI fixes).

An **assertion change** is any change to what a test checks: an `expect(...)` added, removed or edited, an expected value or text, a matcher (e.g. `toHaveText` -> `toContainText`, `toBe` -> `toBeGreaterThan`), a count, or a time limit that the test case itself states (e.g. "within 7 seconds"). Making a locator or a wait more robust is not one.

1. After the engineer's fix, get the diff yourself (`git diff -- <test files>`), do not rely only on the engineer's report, and pick out the assertion changes. Compare them with the assertion changes the engineer reported; if they differ, say so to the user.
2. Send the reviewer the assertion diff together with the original Jira expected result of each affected case (Design mode: the scenario's expected result). Ask it, for each change, whether the test still checks that expected result **at least as strictly as before**. A loosened check (weaker matcher, removed `expect`, wider range, longer time limit than the case states, assertion moved into a `catch` or made conditional) is [CRITICAL] unless the change makes the test match the approved case more exactly.
3. When a fix loosens a check because the app does not meet the test case, it is not a fix: treat it as a suspected **app bug**: do not commit it, and hand it to the user.
4. In the summary, PR description and Jira comment, list each assertion change with its test, before -> after, and why.

---

# Summary

Report to the user:
- mode used and the input (Jira key or feature)
- test cases automated (Jira mode) or scenario counts and E2E IDs (Design mode)
- files written
- last test run result (new tests and full suite)
- review score, verdict, and number of fix rounds used
- pull request link and Jira comment status, or why they were not created
- CI result and number of CI fix rounds used
- assertion changes in existing tests (test, before -> after, why, reviewer verdict), or "none"
- any suspected app bugs, listed separately from test issues

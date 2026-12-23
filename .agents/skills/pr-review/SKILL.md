---
name: pr-review
description: >-
  Performs a structured, thorough Pull Request code review using GitHub CLI
  (gh) or local git diffs, checking correctness, security/privacy, and
  repository constraints (AGENT.md). Use when the user asks to review a PR,
  audit a pull request, or review branch changes before merging.
---

# Pull Request Review

Follow this procedure to review a Pull Request or local branch diff systematically and produce actionable feedback.

## Steps

### 1. Gather PR Metadata and Diff (No Local Branch Required)
Determine the target from the user's request (PR number/URL, branch name, or current branch). **Do not require the PR branch to be checked out locally and do not switch the user's current branch.**
1. **If a PR number or URL is given and `gh` is available** (works even when locally on `main` or when the PR branch does not exist locally):
   - Fetch metadata and description: `gh pr view <pr> --json number,title,body,author,baseRefName,headRefName,headRefOid,files,commits`
   - Fetch the diff directly from GitHub: `gh pr diff <pr>`
   - Inspect existing comments and CI check status:
     - `gh pr view <pr> --comments`
     - `gh pr checks <pr>`
2. **Fallback when `gh` is unavailable or unauthenticated**:
   - **If reviewing a numbered PR / URL**: fetch PR metadata and diff directly from the GitHub REST API (deriving `{owner}/{repo}` from `git remote get-url origin`):
     - Metadata: `https://api.github.com/repos/{owner}/{repo}/pulls/<pr>`
     - Diff: same endpoint with header `Accept: application/vnd.github.v3.diff` (or `/pulls/<pr>/files`)
     - Full file context at head SHA: `https://api.github.com/repos/{owner}/{repo}/contents/<path>?ref=<head_sha>`
   - **If reviewing local branch changes** (or when API access is unavailable): use local git against the base branch (default `main`):
     - `git log <base>..HEAD --oneline`
     - `git diff --stat <base>...HEAD`
     - `git diff <base>...HEAD`

### 2. Read Surrounding Context
Do not review diff hunks in isolation when behavior depends on surrounding code:
- **If the PR branch is checked out locally**: read the full changed files directly from the workspace.
- **If reviewing a remote PR not checked out locally**: fetch full file contents at the PR's `headRefOid` via `gh api repos/{owner}/{repo}/contents/<path>?ref=<headRefOid>` (or the GitHub REST API fallback above, decoding base64) when needed, without modifying the local working tree.
- Check `AGENT.md` for project-specific architecture and guardrails.
- If reviewing an open PR, check whether `.github/pull_request_template.md` sections (summary, test proofs, change type) are adequately filled.

### 3. Audit Across Review Dimensions
Evaluate the changes against these criteria:
1. **Correctness & Edge Cases**: Logic errors, unhandled rejections, race conditions, missing null/undefined checks, lifecycle cleanup (listeners, timers, tabs/frames).
2. **Security & Privacy**:
   - XSS / unsafe HTML injection (`innerHTML` with untrusted strings).
   - Overly broad permissions in `manifest.json`.
   - Incognito / Private Window leakage (no URL/history persistence to disk or cross-window leaks).
   - DRM guardrails preserved (never attempt to bypass or show broken download UI for DRM-encrypted streams).
3. **Architecture & Repo Constraints**:
   - Manifest V3 compatibility (service worker lifecycle, no persistent background assumptions).
   - Closed Shadow DOM isolation for injected UI.
   - Vanilla TypeScript / zero unnecessary framework bloat.
4. **Maintainability & Hygiene**: Dead code, debug logs, temporary/untracked test artifacts, weak types (`any`), or unintended formatting churn.

### 4. Verify Build, Types, Lint, and Tests
Inspect `package.json` scripts (`typecheck`, `build`, `lint`, `test`):
- **When the PR branch is checked out locally**:
  - Run every script that exists among `npm run typecheck`, `npm run build`, `npm run lint`, and `npm test`.
  - Report any failures as **Blocker** findings.
- **When reviewing a remote PR while on another branch (e.g., `main`)**:
  - Do **not** run local `npm` scripts against the wrong branch.
  - Instead, report remote CI check results from `gh pr checks <pr>` (if configured).
- **If `lint` or `test` scripts do not exist in `package.json`**:
  - Do **not** fail or block the review for missing tooling.
  - Add a clear **TODO** note in the review summary (e.g., `TODO: Add lint / test scripts in a future development cycle`) so it is tracked for next development.

### 5. Present Structured Review Report
Format the review clearly in chat:

- **Verdict**: `APPROVE`, `REQUEST CHANGES`, or `COMMENT`
- **Summary**: 2–3 sentences describing what the PR changes and overall risk level.
- **Findings** (grouped by severity; omit empty groups):
  - **Blocker (Must Fix)**: Bugs, security/privacy issues, broken builds/tests/lint, or violated core constraints.
  - **Suggestion (Should Fix)**: Edge cases, performance, or maintainability improvements.
  - **Nit (Optional)**: Minor style, naming, or clarity polish.
- For each finding, include:
  - Exact file path and line number(s).
  - Concise explanation of *why* it matters.
  - Concrete suggested fix or code snippet.
- **Verification & TODOs**:
  - Report results of checks run (local scripts or `gh pr checks`), template completeness, and any **TODO** notes for missing project checks (`lint`, `test`).

### 6. Optional: Post Review to GitHub
Only post to GitHub if the user explicitly asks to submit the review:
- Confirm the final verdict (`--approve`, `--request-changes`, or `--comment`) and body with the user first.
- Submit via `gh pr review <pr> --<verdict> --body-file <file>`.
- If `gh` is unavailable, provide the formatted review markdown for manual pasting.

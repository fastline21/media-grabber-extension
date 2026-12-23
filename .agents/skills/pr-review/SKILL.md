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

### 1. Gather PR Metadata and Diff
Determine the target from the user's request (PR number/URL, branch name, or current branch):
1. **If a PR number or URL is given and `gh` is available**:
   - Fetch metadata and description: `gh pr view <pr> --json number,title,body,author,baseRefName,headRefName,files,commits`
   - Fetch the diff: `gh pr diff <pr>`
   - Optionally inspect existing comments: `gh pr view <pr> --comments`
2. **Fallback (no `gh`, unauthenticated, or reviewing local branch changes)**:
   - Use local git against the base branch (default `main`):
     - `git log <base>..HEAD --oneline`
     - `git diff --stat <base>...HEAD`
     - `git diff <base>...HEAD`

### 2. Read Surrounding Context
Do not review diff hunks in isolation when behavior depends on surrounding code:
- Read full changed files when control flow, types, or state management are affected.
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

### 4. Verify Build & Types (When Checked Out Locally)
If the PR branch is checked out locally, run:
- `npm run typecheck`
- `npm run build`

Note any failures as blockers in the review.

### 5. Present Structured Review Report
Format the review clearly in chat:

- **Verdict**: `APPROVE`, `REQUEST CHANGES`, or `COMMENT`
- **Summary**: 2–3 sentences describing what the PR changes and overall risk level.
- **Findings** (grouped by severity; omit empty groups):
  - **Blocker (Must Fix)**: Bugs, security/privacy issues, broken builds, or violated core constraints.
  - **Suggestion (Should Fix)**: Edge cases, performance, or maintainability improvements.
  - **Nit (Optional)**: Minor style, naming, or clarity polish.
- For each finding, include:
  - Exact file path and line number(s).
  - Concise explanation of *why* it matters.
  - Concrete suggested fix or code snippet.
- **Template / Verification Notes**: Mention missing test proofs or unchecked verification steps if applicable.

### 6. Optional: Post Review to GitHub
Only post to GitHub if the user explicitly asks to submit the review:
- Confirm the final verdict (`--approve`, `--request-changes`, or `--comment`) and body with the user first.
- Submit via `gh pr review <pr> --<verdict> --body-file <file>`.
- If `gh` is unavailable, provide the formatted review markdown for manual pasting.

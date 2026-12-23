---
name: create-pr
description: >-
  Guides creating a GitHub Pull Request for the current branch using this
  repository's PR template (.github/pull_request_template.md) and GitHub CLI (gh), with
  fallback to local git and markdown output. Use when the user asks to create,
  open, draft, or prepare a PR / pull request.
---

# Create Pull Request

Follow this procedure to prepare, validate, and open a Pull Request cleanly.

## Steps

### 1. Inspect Git State
Run git checks to understand what will be included in the PR:
- Check current branch and working tree: `git status -sb`
- Identify the base branch (usually `main` or `master`, or the branch the user specified).
- Inspect commits and diff against the base branch:
  - `git log <base>..HEAD --oneline`
  - `git diff --stat <base>...HEAD`
- Guardrails:
  - If currently on `main` or `master`, stop and ask the user whether to create a feature branch first.
  - If there are uncommitted changes, ask whether to commit them or leave them out of the PR.
  - If there are zero commits ahead of `<base>`, inform the user and stop.

### 2. Pre-Flight Verification
When source or config files changed, inspect `package.json` and run every script that exists among:
- `npm run typecheck`
- `npm run build`
- `npm run lint`
- `npm test`

If any fail, report the errors clearly and fix or confirm with the user before proceeding.

### 3. Draft Title and Body Using the Repo Template
1. Read `.github/pull_request_template.md` and preserve its exact section structure:
   - `## TICKETS`
   - `## CHANGE SUMMARY`
   - `## MANIFEST | PERMISSIONS`
   - `## TEST PROOFS`
   - `## CHANGE TYPE`
2. Write a concise, imperative PR title summarizing the change.
3. Fill every section accurately from the actual diff and commit history:
   - **TICKETS**: Include ticket links provided by the user, or `_N/A_` / `_TBD_` if none were given.
   - **CHANGE SUMMARY**: Concise bullet points explaining *what* changed and *why* (not a file-by-file dump).
   - **MANIFEST | PERMISSIONS**: List `manifest.json` or permission changes, or `_None_`.
   - **TEST PROOFS**: Summarize verification run (`typecheck`, `build`, manual test notes) and flag any screenshots/recordings the user still needs to attach.
   - **CHANGE TYPE**: Check the applicable box(es) (`- [x]`).
4. Present the drafted title, base/head branches, and body to the user for quick confirmation before submitting (unless the user explicitly asked to submit immediately without review).

### 4. Push and Open the PR (with Fallback)
1. Check if `gh` is available and authenticated:
   - `gh auth status`
2. **If `gh` is available and authenticated**:
   - Ensure the branch is pushed to origin (`git push -u origin HEAD`) if not already pushed.
   - Create the PR using `gh pr create` (use `--draft` if requested), passing the title, base branch, and body via a temporary file or stdin so markdown formatting is preserved.
   - Verify success by returning the created PR URL and number.
3. **Fallback (if `gh` is missing, unauthenticated, or fails)**:
   - Do not fail silently. Output:
     - The suggested PR title and base -> head branch.
     - The full, ready-to-paste markdown PR body in a fenced block.
     - The GitHub compare URL derived from `git remote get-url origin` (if available) so the user can open it in one click.

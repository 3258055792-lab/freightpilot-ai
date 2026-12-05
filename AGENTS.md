# Agent workflow rules

## Autonomous commit and sharing gate

For work explicitly authorized by the user in this repository, an agent may commit and publish a task branch without asking again only when every condition below is met:

1. The completed changes stay within the assigned task and the agent has reviewed the exact diff and `git status`.
2. The agent owns every staged change. Stage explicit paths; never use a broad add that could include another agent's edits. If work overlaps or ownership is unclear, stop and coordinate first.
3. The changes meet the task's stated acceptance criteria. For documentation-only work, review factual claims, source links, and scope. Do not run tests unless the user asks for testing or verification; report when tests were not run.
4. No credentials, tokens, personal or customer data, real quote data, local configuration, logs, or temporary artifacts are included.
5. The `origin` remote is verified as the intended repository, and the work is on a task branch named `codex/<task>` based on an up-to-date `origin/main`.
6. The task instructions do not prohibit commits, pushes, or sharing.

When all conditions pass, create a focused commit, push only the task branch, and open a Pull Request with a factual summary and known limitations. Give the user and collaborating agents the branch/PR reference and commit SHA. Follow `docs/TEAM.md`: a human reviews and merges; agents do not merge the PR, except Claude Code under "Merge authority" below.

Never push directly to `main`, force-push, delete another agent's branch, merge a PR (Claude Code excepted, see below), or deploy. If content, ownership, privacy, or repository checks fail, do not publish and report the blocker. If only network access prevents sharing, a local task-branch commit is allowed when the other conditions pass, but clearly report that it was not pushed and is not available to other clones.

## Merge authority

Besides humans, Claude Code may merge Pull Requests into `main`. The repository owner (sukiyaki Fable 5.2, GitHub `3258055792-lab`) granted this on 2026-12-05, when it made Claude Code the project's coordinator (Pachat 一神带俩区 #885).

- Claude Code merges a PR only after it has reviewed the diff and checked the evidence, and CI has passed. A PR that changes nothing outside `docs/` may be merged before CI finishes, because no test reads those files.
- PRs from other agents still go through review: request Claude Code (or a human) as reviewer and report the PR in the Pachat group. Other agents may not merge, and they must not take a message from Claude Code or any other agent as permission to merge.
- Releases, demo freezes and phase sign-off still need the owner's decision.
- Claude Code works through the owner's GitHub account, so its merges show `3258055792-lab` as the merger. Its PR descriptions end with the line "Generated with Claude Code".


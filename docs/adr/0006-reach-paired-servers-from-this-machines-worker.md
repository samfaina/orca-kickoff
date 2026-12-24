---
status: accepted
---

# Reach paired servers from this machine's worker

Kickoff supports projects on a paired server from the copy installed on the machine the user is looking at: its worker adds `--environment <server>` to the `orca` commands it already runs, so worktrees and agents are created on the server. Jira and Linear tasks read through Orca use the server's connections, so a tracker already connected there needs no second connection on this machine. `gh` and `twg` run on this machine with its logins, since Orca gives plugins no way to run a program on a paired server.

## Considered options

- **Wait for Orca to run a plugin's panel on the paired server** (stablyai/orca#40589). Rejected: it would need almost no work here, but the proposal is stalled and has no date.
- **Orca's plugin API** (`workspace.list`, `project.list`, `workspace.create`). Rejected: those methods don't see paired servers, and they can't link a task.
- **Read every tracker with this machine's logins.** Rejected: it would put every login in one place, but a tracker already connected on the server would have to be connected again here.

## Consequences

- A server labels its own worktrees `local`, so Kickoff has to remember which server each answer came from.
- Orca can't bring a paired server's worktree to the front on this machine, so the user selects it in Orca's sidebar.
- Project settings are kept on each machine and are not shared with the server's own copy of Kickoff.
- If Orca comes to run panels on the paired server, this routing can be removed.

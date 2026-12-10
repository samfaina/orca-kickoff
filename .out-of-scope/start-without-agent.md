# Start without an agent

Kickoff does not create worktrees without an agent. Every Start and every Run
here launches an agent: Orca's default agent or a named one. The agent choice
has no "No agent", in Project settings or on a task's card.

## Why this is out of scope

"No agent" made Start create a worktree linked to the task, with no agent and no
prompt. Orca already creates a worktree linked to a task by itself, and it does
this better, so Kickoff added nothing there.

The option also left cards in odd states:

- A started task had a worktree but no agent.
- A Start still needed a template and a valid prompt, even though it never sent
  the prompt. So it could fail on a template that was gone, or on a prompt over
  the limit.
- A card had no Run here while its agent was "No agent".

A project that kept "No agent" from an older Kickoff now uses Orca default. If
Orca has no default agent, Start and Run here fail and ask the user to choose an
agent on the task's card or in Project settings.

## Prior requests

- #188: "Drop No agent: every Start and Run here launches an agent"

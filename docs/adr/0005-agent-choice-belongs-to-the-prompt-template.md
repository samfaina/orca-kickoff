---
status: accepted
---

# The agent choice belongs to the prompt template

Each prompt template has its own agent choice: the agent, its model and its effort. Project settings no longer have one. Each template stands for a kind of work, and each kind needs a different agent. Opening a pull request with a skill needs a fast, cheap model. Triaging or building a complex feature needs a strong one. A project, on the other hand, runs every kind of work. A template that names no agent launches Orca's default agent with the model and effort Orca is set up with, so Orca's own settings are the fallback for everything else. A task's card can still choose another agent, model and effort for its next Start or Run here. Choosing another template on the card goes back to that template's agent choice.

## Considered options

- **Keep the agent choice per project.** Rejected. One agent per project makes the user change it on every card whose template needs another one.
- **An optional agent choice in the template, with the project's as the fallback.** Rejected. It leaves two settings that say the same thing at two levels, and Orca's default already covers a template that names none.

## Consequences

- Settings stored before this change have a project agent choice. Kickoff copies it into each of the project's own templates that has none, unless it is Orca default, and then drops it. Global templates get nothing, because projects may have chosen different agents.
- A global template has one agent choice for every project. When its agent or model isn't available where a task launches, the Start or Run here fails with a message, as it does for an unavailable agent (ADR-0004). It never falls back silently.
- The Prompt templates view edits a template's agent choice beside its text, and saves both with its Save.

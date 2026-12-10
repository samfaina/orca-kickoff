# Orca's Fast mode

Kickoff does not turn on Orca's Fast mode for a Start or a Run here. A prompt
template's agent choice names an agent, a model and an effort, and nothing else.

## Why this is out of scope

Orca's **Fast** toggle has no CLI flag. `orca worktree create` and `orca agent
launch` take `--model` and `--effort`, but no flag turns on the fast mode, and
`orca agent models` only says which models support it (`fastModeSupport`,
`supportsFastMode`). See **`orca agent models`** in `docs/reference.md`.

Kickoff launches every agent through the CLI, so it has no way to pass the
choice.

This can change if Orca adds a flag for it to `worktree create` and `agent
launch`. The choice would then belong to the template's agent choice, next to
the effort, and be offered only for a model that supports it.

## Prior requests

- #197: "Spec: agent, model and effort chosen per prompt template" (Out of Scope)
- #200: "Model and effort in a prompt template's agent choice and its launches"

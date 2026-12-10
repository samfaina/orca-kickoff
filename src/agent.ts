// The agents Orca can start where a task launches (`orca agent installed`, ADR-0004) and the models
// of an agent there (`orca agent models`): the commands' arguments and the parsing of their answers.
// Pure: the worker runs the commands, and `src/agent-choice.ts` resolves a launch against them.
import { CliError, unreadableOutput } from './cli'
import { isRecord } from './json'
import { orcaResult } from './orca'
import type { AgentsResult, ModelsResult } from './protocol'

/** `orca agent installed`: the agents Orca can start in the project host setup of the worktree
 *  `worktreeId`, the same for each worktree of that setup. Always an `id:` selector: `active` resolves from the caller's own folder, not from the worktree
 *  focused in Orca (docs/reference.md). */
export function agentInstalledArgs(worktreeId: string): string[] {
  return ['agent', 'installed', '--worktree', `id:${worktreeId}`, '--json']
}

/** The available agents from `orca agent installed --json`, or the failure an error answer or
 *  output of another shape gives. An agent without an id is dropped; one without a name is named
 *  by its id. */
export function parseAvailableAgents(stdout: string): AgentsResult {
  try {
    const result = orcaResult(stdout)
    if (!isRecord(result) || !Array.isArray(result.agents)) throw unreadableOutput('orca')
    return {
      kind: 'ready',
      agents: result.agents.flatMap((agent) => {
        if (!isRecord(agent) || typeof agent.id !== 'string' || agent.id === '') return []
        const name = typeof agent.name === 'string' && agent.name !== '' ? agent.name : agent.id
        return [{ id: agent.id, name, default: agent.default === true }]
      })
    }
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
  }
}

/** `orca agent models`: the models of the agent `agent` in the project host setup of the worktree
 *  `worktreeId`. Always an `id:` selector, as for `orca agent installed`. */
export function agentModelsArgs(agent: string, worktreeId: string): string[] {
  return ['agent', 'models', '--agent', agent, '--worktree', `id:${worktreeId}`, '--json']
}

/** The models from `orca agent models --json`, in Orca's order, or what an error answer or output
 *  of another shape gives (`modelsFailure`). A model without an id is dropped, and one without a
 *  label is named by its id. Its efforts are Orca's, except OpenCode's literal `default`, which is
 *  what no effort does already; a model whose efforts Orca doesn't know (`effortsKnown: false`) has
 *  none. */
export function parseAgentModels(stdout: string): ModelsResult {
  try {
    const result = orcaResult(stdout)
    if (!isRecord(result) || !Array.isArray(result.models)) throw unreadableOutput('orca')
    return {
      kind: 'ready',
      models: result.models.flatMap((model) => {
        if (!isRecord(model) || !nonEmpty(model.id)) return []
        const label = nonEmpty(model.label) ? model.label : model.id
        const listed = model.effortsKnown !== false && Array.isArray(model.efforts) ? model.efforts : []
        const efforts = listed.flatMap((effort) => {
          if (!isRecord(effort) || !nonEmpty(effort.value) || effort.value === 'default') return []
          return [{ value: effort.value, label: nonEmpty(effort.label) ? effort.label : effort.value }]
        })
        return [{ id: model.id, label, efforts }]
      })
    }
  } catch (error) {
    return error instanceof CliError ? modelsFailure(error.code, error.message) : { kind: 'error', message: String(error) }
  }
}

/** What a failed `orca agent models` means, from Orca's `error.code` (null without one) and the
 *  message Kickoff shows for it: `none` when the agent takes no model at launch
 *  (`capability_unsupported`) or Orca has no such command (1.4.287 and older, which answer
 *  `invalid_argument` with "Unknown command: agent models", docs/reference.md), else an error
 *  with that message. */
export function modelsFailure(code: string | null, message: string): ModelsResult {
  if (code === 'capability_unsupported') return { kind: 'none' }
  if (code === 'invalid_argument' && message.includes('Unknown command: agent models')) return { kind: 'none' }
  return { kind: 'error', message }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

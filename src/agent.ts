// The agent a Start or a Run here launches: the one chosen on the task's card, else the prompt
// template's agent choice (ADR-0005), checked against the agents Orca can start, which `orca agent
// installed` lists (ADR-0004). Pure: the worker runs the command.
import { unreadableOutput } from './cli'
import { isRecord } from './json'
import { orcaResult } from './orca'
import { ORCA_DEFAULT, orcaDefaultAgent, type AgentChoice, type AgentsResult } from './protocol'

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

/** The agent to launch, or why there is none to launch. */
export type AgentResolution = { ok: true; agent: string } | { ok: false; message: string }

/** The agent chosen for a task, on its card or in its prompt template, as an agent id, given the
 *  available agents or why they couldn't be read: always an agent, or a failure that says to choose
 *  one. Only the choice's agent counts here. "Orca default", also when there is no choice, is the
 *  agent marked default, and fails when none is or the list can't be read: Kickoff doesn't guess
 *  Orca's fallback. A named agent the list doesn't have fails before Orca is asked; with no list it
 *  goes to Orca as it is, which refuses an unknown id itself. The messages name both places an
 *  agent is chosen, except when the list can't be read or is empty: the card then offers no agent
 *  `Select`, and an empty list fails whatever the choice, saying Orca can start no agent where the
 *  task launches. */
export function resolveAgent(choice: AgentChoice | undefined, available: AgentsResult): AgentResolution {
  if (available.kind === 'ready' && available.agents.length === 0) {
    return { ok: false, message: "Orca can't start any agent where this task launches: install one there, or turn one on in Orca's Settings → Agents." }
  }
  const agent = choice?.agent ?? ORCA_DEFAULT
  if (agent === ORCA_DEFAULT) {
    if (available.kind === 'error') {
      return { ok: false, message: `Couldn't read Orca's default agent: choose an agent in the prompt template. ${available.message}` }
    }
    const orcaDefault = orcaDefaultAgent(available.agents)
    return orcaDefault ? { ok: true, agent: orcaDefault.id } : { ok: false, message: "Orca has no default agent: choose one on the task's card or in the prompt template." }
  }
  if (available.kind === 'ready' && !available.agents.some((listed) => listed.id === agent)) {
    return { ok: false, message: `${agent} isn't available in Orca: choose another agent on the task's card or in the prompt template.` }
  }
  return { ok: true, agent }
}

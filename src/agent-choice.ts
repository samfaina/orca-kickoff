// What a Start or a Run here launches: the agent choice made on the task's card, else the prompt
// template's (ADR-0005), resolved against the agents Orca can start where the task launches (`orca
// agent installed`, ADR-0004) and the models of the chosen agent there (`orca agent models`), and
// the flags it gives Orca. Pure, and free of Node imports: the worker resolves each launch with it,
// and the panel shows what a choice resolves to.
import { ORCA_DEFAULT, orcaDefaultAgent, type AgentChoice, type AgentsResult, type ModelsResult } from './protocol'

/** What a launch passes Orca: always an agent; a model only when one is named, and an effort only
 *  with a model. */
export type AgentLaunchFlags = { agent: string; model?: string; effort?: string }

/** The agent, model and effort to launch, or why there is none to launch. */
export type AgentResolution = ({ ok: true } & AgentLaunchFlags) | { ok: false; message: string }

/** Why a Start of OpenCode can't take a model: Orca refuses it on `worktree create`, though `agent
 *  launch` in an existing worktree takes it (docs/reference.md, issue #198). */
export const OPENCODE_START_MODEL =
  "OpenCode can't take a model when Orca creates the worktree: choose Default, or start the task and then Run here."

/** The agent whose models resolving `choice` needs, or null when it names no model: only a named
 *  agent's model is read, and "Default" needs nothing. */
export function agentWithModel(choice: AgentChoice | undefined): string | null {
  return choice && choice.agent !== ORCA_DEFAULT && choice.model !== undefined && choice.model !== '' ? choice.agent : null
}

/** The agent choice made for a task, on its card or in its prompt template, resolved for a launch,
 *  given the available agents and the models of the choice's agent where it launches, or why they
 *  couldn't be read. `models` is read only for a choice that names a model (`agentWithModel`), and
 *  `start` says the launch creates the worktree.
 *
 *  - The agent: "Orca default", also when there is no choice, is the agent marked default, and
 *    fails when none is or the list can't be read: Kickoff doesn't guess Orca's fallback. A named
 *    agent the list doesn't have fails before Orca is asked; with no list it goes to Orca as it
 *    is, which refuses an unknown id itself. An empty list fails whatever the choice, saying Orca
 *    can start no agent where the task launches.
 *  - The model and the effort, only with a named agent and a named model: a model the agent's
 *    models don't list fails, and so does an effort the model doesn't list, so a stored value never
 *    changes silently. With models that can't be read, or none from an Orca too old to list them,
 *    both go to Orca as they are. A Start of OpenCode with a model fails, as Orca would.
 *
 *  The messages name both places a choice is made, except when the agents can't be read or are
 *  empty. */
export function resolveAgent(
  choice: AgentChoice | undefined,
  available: AgentsResult,
  { models, start = false }: { models?: ModelsResult; start?: boolean } = {}
): AgentResolution {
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
  const model = agentWithModel(choice) !== null ? choice?.model : undefined
  if (model === undefined) return { ok: true, agent }
  if (start && agent === 'opencode') return { ok: false, message: OPENCODE_START_MODEL }
  const effort = choice?.effort !== undefined && choice.effort !== '' ? choice.effort : undefined
  if (models?.kind === 'ready') {
    const listed = models.models.find((candidate) => candidate.id === model)
    if (!listed) return { ok: false, message: `${model} isn't available for ${agent}: choose another model on the task's card or in the prompt template.` }
    if (effort !== undefined && !listed.efforts.some((candidate) => candidate.value === effort)) {
      return { ok: false, message: `${effort} isn't available for ${model}: choose another effort on the task's card or in the prompt template.` }
    }
  }
  return effort !== undefined ? { ok: true, agent, model, effort } : { ok: true, agent, model }
}

/** The flags a launch gives Orca for its agent: `--agent`, then `--model` and `--effort` only when
 *  given, and never `--effort` without `--model`, which Orca refuses. */
export function agentFlags({ agent, model, effort }: AgentLaunchFlags): string[] {
  if (model === undefined) return ['--agent', agent]
  return effort === undefined ? ['--agent', agent, '--model', model] : ['--agent', agent, '--model', model, '--effort', effort]
}

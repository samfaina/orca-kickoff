// Run here: where a launch goes, its checks, and the command, from Orca's answers. Pure; the
// worker reads Orca, the agents of the destination's project host setup and the chosen agent's
// models there, and runs the launch.
import type { AgentResolution } from './agent-choice'
import { agentLaunchArgs, findTaskWorktrees, findWorktree, type OrcaWorktree, type OrcaWorktreeStatus } from './orca'
import type { ProjectRef, PromptTemplate, Task, TrackerKeys } from './protocol'
import { buildPrompt, TEMPLATE_GONE } from './template'

export type RunHereWhere = {
  projectId: string
  task: Task
  /** The task worktree the task's card showed, null when it showed the task as not started. */
  taskWorktreeId: string | null
  projects: ProjectRef[]
  worktrees: OrcaWorktree[]
  statuses: OrcaWorktreeStatus[]
  /** The id of the worktree selected in Orca, null when none is on the machine of the launch. */
  selectedId: string | null
  /** Whether something is selected in Orca that the machine of the launch doesn't list as selected,
   *  such as a worktree on another machine; `selectedId` is then null. */
  selectedElsewhere: boolean
}

/** The worktree a Run here launches in, of `project`, and its current branch, '' when it has none. */
export type RunHereDestination = { project: ProjectRef; worktreeId: string; branch: string }

/** The worktree a Run here of `task` launches in, the one its card showed as its destination, or
 *  why there is none. A started task runs in its task worktree, whichever worktree is selected; a
 *  card that showed one refuses when Orca no longer links it to the task. A task that has not been
 *  started runs in the worktree selected in Orca, which must be one of `projectId` on the machine
 *  of the launch; a card that showed none refuses when the task has been started since. It never
 *  falls back from one destination to the other. */
export function runHereDestination({ projectId, task, taskWorktreeId, projects, worktrees, statuses, selectedId, selectedElsewhere }: RunHereWhere): { ok: true; destination: RunHereDestination } | { ok: false; message: string } {
  const project = projects.find((candidate) => candidate.id === projectId)
  if (!project) return { ok: false, message: `Orca has no project "${projectId}".` }
  const branchOf = (worktreeId: string) => statuses.find((row) => row.worktreeId === worktreeId)?.branch ?? ''
  const started = findTaskWorktrees(task.tracker, projectId, worktrees, statuses)[task.key]
  if (taskWorktreeId !== null) {
    if (started?.worktreeId === taskWorktreeId) return { ok: true, destination: { project, worktreeId: taskWorktreeId, branch: branchOf(taskWorktreeId) } }
    const shownName = findWorktree(worktrees, taskWorktreeId)?.name ?? ''
    const message = shownName !== '' ? `${shownName} is no longer ${task.key}'s task worktree.` : `${task.key}'s task worktree is gone.`
    return { ok: false, message: `${message} Reload the tasks.` }
  }
  if (selectedElsewhere) {
    return { ok: false, message: `The worktree selected in Orca isn't one of ${project.name} on the machine this list is from. Select a worktree of ${project.name} there to run ${task.key} here.` }
  }
  if (selectedId === null) return { ok: false, message: `No worktree is selected in Orca. Select a worktree of ${project.name} to run ${task.key} here.` }
  const worktree = findWorktree(worktrees, selectedId)
  if (worktree?.projectId !== projectId) {
    return { ok: false, message: `The worktree selected in Orca isn't one of ${project.name}. Select a worktree of ${project.name} to run ${task.key} here.` }
  }
  if (started) return { ok: false, message: `${task.key} already has a task worktree, ${started.name}. Reload the tasks.` }
  return { ok: true, destination: { project, worktreeId: worktree.id, branch: branchOf(worktree.id) } }
}

export type RunHere = {
  destination: RunHereDestination
  task: Task
  /** What the agent choice made for the task resolves to in the destination's project host setup:
   *  its agent, model and effort. */
  agent: AgentResolution
  /** The template chosen for the task, undefined when the project no longer lists it. */
  template: PromptTemplate | undefined
  /** The project's Jira project key and Linear team key, which the prompt can name. */
  keys: TrackerKeys
}

/** The `orca agent launch` of a Run here of `task` in `destination`, or why there is none: the
 *  template is gone, which says first, since the agent may be the template's, the agent doesn't
 *  resolve, or the prompt is over the limit. `{{branch}}` is the destination's current branch, only
 *  as text. The launch passes no `--focus` (issue #210): on this machine the worker shows the new
 *  agent after it. */
export function runHereLaunch({ destination, task, agent, template, keys }: RunHere): { ok: true; args: string[] } | { ok: false; message: string } {
  if (!template) return { ok: false, message: TEMPLATE_GONE }
  if (!agent.ok) return agent
  const prompt = buildPrompt(template.text, task, destination.project, destination.branch, keys)
  if (!prompt.ok) return prompt
  const { worktreeId } = destination
  return { ok: true, args: agentLaunchArgs({ worktreeId, agent: agent.agent, model: agent.model, effort: agent.effort, prompt: prompt.prompt }) }
}

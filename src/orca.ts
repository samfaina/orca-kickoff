// Reading the Orca CLI's answers: projects, worktrees and which worktree is active. Pure functions
// over the `--json` stdout; the worker runs the commands.
import { agentFlags, type AgentLaunchFlags } from './agent-choice'
import { CliError, cleanMessage, jsonErrorCode, jsonErrorMessage, unreadableOutput } from './cli'
import { isRecord, nonEmpty, parseJson } from './json'
import { githubIssueNumber, taskKeyFromWorktreeName } from './naming'
import type { PairedServer, ProjectRef, ServerOutage, Task, TaskWorktree, TrackerId } from './protocol'

export const PROJECT_LIST_ARGS = ['project', 'list', '--json']
export const WORKTREE_LIST_ARGS = ['worktree', 'list', '--json']
export const WORKTREE_PS_ARGS = ['worktree', 'ps', '--json']
/** Reads the servers saved on this machine, without contacting them. */
export const ENVIRONMENT_LIST_ARGS = ['environment', 'list', '--json']

/** `worktree create` can take long: Orca creates the worktree, runs setup and starts the agent.
 *  It often takes 30 s and can take over a minute. No request waits for it, so this is not
 *  bound by `plugin.request`'s limit. */
export const WORKTREE_CREATE_TIMEOUT_MS = 10 * 60_000

/** One row of `orca worktree list`, with the fields Kickoff reads. */
export type OrcaWorktree = {
  id: string
  projectId: string
  name: string
  isArchived: boolean
  /** The project's main checkout (`isMainWorktree`): one per project host setup. */
  isMain: boolean
  /** The project host setup the worktree is in (`projectHostSetupId`), null on a row without one. */
  setupId: string | null
  /** GitHub issue numbers linked through `linkedIssue` or `linkedItems`. */
  githubIssues: number[]
  /** Jira keys linked through `linkedItems`, upper-cased. */
  jiraKeys: string[]
  /** Linear identifiers linked through `linkedItems` with `provider: 'linear'`, upper-cased. */
  linearKeys: string[]
}

/** One row of `orca worktree ps`. `branch` is the worktree's current branch without `refs/heads/`,
 *  '' when it has none. */
export type OrcaWorktreeStatus = { worktreeId: string; isActive: boolean; branch: string; agent: string | null }

/** The paired servers from `orca environment list --json`. One without an id is dropped. */
export function parsePairedServers(stdout: string): PairedServer[] {
  return listOf(orcaResult(stdout), 'environments').flatMap((server) => {
    if (!isRecord(server) || !nonEmpty(server.id)) return []
    return [{ id: server.id, name: nonEmpty(server.name) ? server.name : server.id }]
  })
}

/** Orca's codes for a paired server it can't talk to, whatever it was asked. The second covers an
 *  Orca too old on either side: only its message tells which. */
const SERVER_UNAVAILABLE = 'remote_runtime_unavailable'
const INCOMPATIBLE = 'incompatible_runtime'

/** Whether `error`, from an `orca` command about a paired server, says that the server gave no
 *  answer, whatever the command was: not that what it asked for there failed, such as a tracker. */
export const isServerUnavailable = (error: unknown): error is CliError =>
  error instanceof CliError && (error.code === SERVER_UNAVAILABLE || error.code === INCOMPATIBLE)

/** `error`, from reading the projects or worktrees of the paired server `server`, as its outage. */
export function serverOutage(server: PairedServer, error: CliError): ServerOutage {
  const { code, timedOut, message } = error
  if (code === INCOMPATIBLE) return { server, cause: message.includes('This Orca client is too old') ? 'client-too-old' : 'server-too-old', reason: message }
  return { server, cause: code === SERVER_UNAVAILABLE || timedOut ? 'unreachable' : 'failed', reason: message }
}

/** Projects from `orca project list --json`, on `server`, the paired server that answered, or on
 *  this machine. Projects without an id are dropped. */
export function parseProjects(stdout: string, server: PairedServer | null = null): ProjectRef[] {
  return listOf(orcaResult(stdout), 'projects').flatMap((project) => {
    if (!isRecord(project) || !nonEmpty(project.id)) return []
    const name = nonEmpty(project.displayName) ? project.displayName : project.id
    return [{ id: project.id, name, repo: githubRepo(project.providerIdentity), ...(server ? { server } : {}) }]
  })
}

/** "owner/name", or "host/owner/name" on GitHub Enterprise; null for anything but GitHub. */
function githubRepo(identity: unknown): string | null {
  if (!isRecord(identity) || identity.provider !== 'github') return null
  if (!nonEmpty(identity.owner) || !nonEmpty(identity.repo)) return null
  const path = `${identity.owner}/${identity.repo}`
  return nonEmpty(identity.host) ? `${identity.host}/${path}` : path
}

/** Worktrees from `orca worktree list --json`. */
export function parseWorktrees(stdout: string): OrcaWorktree[] {
  return listOf(orcaResult(stdout), 'worktrees').flatMap((worktree) => {
    if (!isRecord(worktree) || !nonEmpty(worktree.id) || !nonEmpty(worktree.projectId)) return []
    const items = Array.isArray(worktree.linkedItems) ? worktree.linkedItems.filter(isRecord) : []
    const githubIssues = [
      worktree.linkedIssue,
      ...items.filter((item) => item.provider === 'github' && item.type === 'issue').map((item) => item.number)
    ].filter(isIssueNumber)
    return [
      {
        id: worktree.id,
        projectId: worktree.projectId,
        name: nonEmpty(worktree.displayName) ? worktree.displayName : '',
        isArchived: worktree.isArchived === true,
        isMain: worktree.isMainWorktree === true,
        setupId: nonEmpty(worktree.projectHostSetupId) ? worktree.projectHostSetupId : null,
        githubIssues,
        jiraKeys: items.flatMap((item) => (nonEmpty(item.jiraIdentifier) ? [item.jiraIdentifier.toUpperCase()] : [])),
        linearKeys: items.flatMap((item) => {
          if (item.provider !== 'linear') return []
          const identifier = nonEmpty(item.linearIdentifier) ? item.linearIdentifier : item.identifier
          return nonEmpty(identifier) ? [identifier.toUpperCase()] : []
        })
      }
    ]
  })
}

function isIssueNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** Rows of `orca worktree ps --json`. */
export function parseWorktreePs(stdout: string): OrcaWorktreeStatus[] {
  return listOf(orcaResult(stdout), 'worktrees').flatMap((row) => {
    if (!isRecord(row) || !nonEmpty(row.worktreeId)) return []
    const branch = nonEmpty(row.branch) ? row.branch.replace(/^refs\/heads\//, '') : ''
    return [{ worktreeId: row.worktreeId, isActive: row.isActive === true, branch, agent: runningAgent(row.agents) }]
  })
}

/** The main agent's type, else the first agent's; null when none runs. */
function runningAgent(agents: unknown): string | null {
  const list = Array.isArray(agents) ? agents.filter((agent) => isRecord(agent) && nonEmpty(agent.agentType)) : []
  const main = list.find((agent) => agent.mainAgent === true) ?? list[0]
  return main ? (main.agentType as string) : null
}

/** The id of the active worktree, the `worktree ps` row with `isActive: true`, or null when no
 *  worktree is active. Only this machine's rows say what is selected here: a paired server's active
 *  row is the selection of the server's own window. */
export function findActiveWorktreeId(statuses: OrcaWorktreeStatus[]): string | null {
  return statuses.find((row) => row.isActive)?.worktreeId ?? null
}

/** The worktree with the id `id`, such as the selected one's, or undefined when none has it. */
export function findWorktree(worktrees: OrcaWorktree[], id: string | null): OrcaWorktree | undefined {
  return worktrees.find((worktree) => worktree.id === id)
}

/** The project of the selected worktree, `selectedId`, or null when none is selected or Orca doesn't
 *  list it. */
export function findActiveProject(projects: ProjectRef[], worktrees: OrcaWorktree[], selectedId: string | null): ProjectRef | null {
  const selected = findWorktree(worktrees, selectedId)
  return projects.find((project) => project.id === selected?.projectId) ?? null
}

/** Task keys mapped to the project's task worktrees: its non-archived worktrees linked to a task
 *  through Orca (ADR-0002), or, as a fallback, named after one. A linked worktree wins over one
 *  that only has the name. Each carries the agent running in it and its project host setup. */
export function findTaskWorktrees(
  tracker: TrackerId,
  projectId: string,
  worktrees: OrcaWorktree[],
  statuses: OrcaWorktreeStatus[]
): Record<string, TaskWorktree> {
  const own = worktrees.filter((worktree) => worktree.projectId === projectId && !worktree.isArchived)
  const found: Record<string, TaskWorktree> = {}
  const add = (key: string, worktree: OrcaWorktree) => {
    if (found[key]) return
    const agent = statuses.find((row) => row.worktreeId === worktree.id)?.agent ?? null
    found[key] = { worktreeId: worktree.id, name: worktree.name, agent, setup: setupOf(worktree) }
  }
  const linkedKeys: Record<TrackerId, (worktree: OrcaWorktree) => string[]> = {
    github: (worktree) => worktree.githubIssues.map((n) => `#${n}`),
    jira: (worktree) => worktree.jiraKeys,
    linear: (worktree) => worktree.linearKeys
  }
  for (const worktree of own) {
    for (const key of linkedKeys[tracker](worktree)) add(key, worktree)
  }
  for (const worktree of own) {
    const key = taskKeyFromWorktreeName(worktree.name, tracker)
    if (key) add(key, worktree)
  }
  return found
}

/** The key that tells the project host setups of worktrees apart, for their available agents: the
 *  setup's id, or, on a row without one, a key of the worktree's own, so it shares no setup's list. */
export function setupOf(worktree: Pick<OrcaWorktree, 'id' | 'setupId'>): string {
  return worktree.setupId ?? `worktree:${worktree.id}`
}

/** Where a Start creates a task worktree of `project`, and the worktree its setup's agents are read
 *  on: the project host setup of the worktree selected in Orca, `selectedId`, when that is one of
 *  `project`'s, else the project's only setup, the one of its main worktrees. Without one, why it
 *  creates nothing: the person may have selected another project's worktree, or one on another
 *  machine, since the list loaded. */
export function startSetup(
  project: ProjectRef,
  taskKey: string,
  worktrees: OrcaWorktree[],
  selectedId: string | null
): { ok: true; worktreeId: string; setupId: string | null } | { ok: false; message: string } {
  const selected = findWorktree(worktrees, selectedId)
  if (selected?.projectId === project.id) return { ok: true, worktreeId: selected.id, setupId: selected.setupId }
  const mains = worktrees.filter((worktree) => worktree.projectId === project.id && worktree.isMain)
  if (mains.length === 0) return { ok: false, message: `Orca lists no main worktree of ${project.name}.` }
  if (new Set(mains.map(setupOf)).size > 1) {
    return {
      ok: false,
      message: `The worktree selected in Orca isn't one of ${project.name}, which is set up in more than one place. Select a worktree of ${project.name} to start ${taskKey} in its place.`
    }
  }
  return { ok: true, worktreeId: mains[0].id, setupId: mains[0].setupId }
}

/** A Start's `worktree create`: every Start launches an agent, with its model and effort when
 *  given, and the prompt. */
export type WorktreeCreate = AgentLaunchFlags & {
  projectId: string
  /** The project host setup to create the worktree in, which Orca then takes in place of the
   *  project; null: Orca picks one of the project's setups itself. */
  setupId: string | null
  name: string
  /** The git branch, which Orca uses verbatim; null: Orca names it from `name`. */
  branch: string | null
  task: Pick<Task, 'tracker' | 'key' | 'url'>
  prompt: string
}

/** `orca worktree create` for a task, in the project host setup `setupId` when it has one, else in
 *  the project, linked with `--issue <n>` on GitHub or `--reference <url>`
 *  on Jira and Linear (the full URL, so Orca needs no Jira connection to resolve it, and a bare
 *  Linear identifier would read as a Jira key), with `--branch` when the
 *  branch template of the branch settings the project uses gives one, and always the agent, with
 *  its model and effort when given (`agentFlags`), and its prompt. */
export function worktreeCreateArgs({ projectId, setupId, name, branch, task, agent, model, effort, prompt }: WorktreeCreate): string[] {
  // With --project-host-setup, Orca ignores --project (docs/reference.md), so only one is passed.
  const where = setupId !== null ? ['--project-host-setup', setupId] : ['--project', projectId]
  const args = ['worktree', 'create', ...where, '--name', name]
  if (branch !== null) args.push('--branch', branch)
  args.push('--no-parent', '--json')
  if (task.tracker === 'github') args.push('--issue', githubIssueNumber(task.key))
  else args.push('--reference', task.url)
  args.push(...agentFlags({ agent, model, effort }), '--prompt', prompt)
  return args
}

export type AgentLaunch = AgentLaunchFlags & { worktreeId: string; prompt: string }

/** `orca agent launch` of a new agent in an existing worktree, by its `worktree list` id, with its
 *  model and effort when given (`agentFlags`), and the prompt. Orca answers at once: it doesn't
 *  wait for the agent. Without `--focus`: with it, Orca refuses an OpenCode launch with
 *  `agent_launch_pane_already_live`, though it opens the tab, without the prompt (issue #210). So
 *  the caller shows the new tab itself, with `terminalSwitchArgs` and `launchedTerminal`, except on
 *  a paired server, where that would move the server's own window. */
export function agentLaunchArgs({ worktreeId, agent, model, effort, prompt }: AgentLaunch): string[] {
  return ['agent', 'launch', ...agentFlags({ agent, model, effort }), '--worktree', `id:${worktreeId}`, '--prompt', prompt, '--json']
}

/** The handle of the terminal an `orca agent launch` answer says it started, null when it names
 *  none, as a launch on the chat surface. An error answer or unreadable output throws. */
export function launchedTerminal(stdout: string): string | null {
  const result = orcaResult(stdout)
  const outcome = isRecord(result) ? result.outcome : undefined
  if (!isRecord(outcome) || outcome.kind !== 'terminal') return null
  return nonEmpty(outcome.handle) ? outcome.handle : null
}

/** `orca terminal switch`, which shows a terminal's tab, selecting its worktree. */
export function terminalSwitchArgs(handle: string): string[] {
  return ['terminal', 'switch', '--terminal', handle, '--json']
}

export function worktreeActivateArgs(worktreeId: string): string[] {
  return ['worktree', 'activate', '--worktree', `id:${worktreeId}`, '--json']
}

/** Throws when an Orca answer is an error or can't be read. */
export function checkOrcaAnswer(stdout: string): void {
  orcaResult(stdout)
}

/** `result` of an `{ ok: true, result }` answer. An error answer or unreadable output throws. */
export function orcaResult(stdout: string): unknown {
  const error = jsonErrorMessage(stdout)
  if (error) throw new CliError(cleanMessage(`orca failed: ${error}`), false, jsonErrorCode(stdout))
  const parsed = parseJson(stdout)
  if (isRecord(parsed) && parsed.ok === true && 'result' in parsed) return parsed.result
  throw unreadableOutput('orca')
}

function listOf(result: unknown, key: string): unknown[] {
  const list = isRecord(result) ? result[key] : undefined
  return Array.isArray(list) ? list : []
}

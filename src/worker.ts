// Kickoff's worker. Orca transpiles this file when it loads. It only runs commands and wires the
// pure parts together; every expected failure is answered as data, so the panel never depends on
// a thrown message.
import { readFile } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { aboutKickoff, manifestUrl, type About } from './about'
import { agentInstalledArgs, agentModelsArgs, modelsFailure, parseAgentModels, parseAvailableAgents } from './agent'
import { agentWithModel, resolveAgent } from './agent-choice'
import { projectBranchSettings } from './branch-settings'
import { CliError, cleanMessage, runOnMachine, systemRunCli, type RunCli } from './cli'
import { startBranch, worktreeName } from './naming'
import {
  checkOrcaAnswer,
  ENVIRONMENT_LIST_ARGS,
  findActiveProject,
  findActiveWorktreeId,
  findTaskWorktrees,
  findWorktree,
  isServerUnavailable,
  launchedTerminal,
  parsePairedServers,
  parseProjects,
  parseWorktreePs,
  parseWorktrees,
  PROJECT_LIST_ARGS,
  serverOutage,
  setupOf,
  startSetup,
  terminalSwitchArgs,
  worktreeActivateArgs,
  worktreeCreateArgs,
  WORKTREE_CREATE_TIMEOUT_MS,
  WORKTREE_LIST_ARGS,
  WORKTREE_PS_ARGS,
  type OrcaWorktree,
  type OrcaWorktreeStatus
} from './orca'
import {
  filterAsRun,
  globalFilters,
  globalSettings,
  globalTemplates,
  listedFilter,
  machineKey,
  onMachine,
  projectProvider,
  projectSettings,
  queryCount,
  readSettings,
  SETTINGS_KEY,
  taskOnMachine,
  trackerOf,
  type ActionResult,
  type ActiveProjectResult,
  type AgentChoice,
  type AgentsResult,
  type JiraSitesResult,
  type LaunchRequest,
  type RunHereRequest,
  type LinearChoicesResult,
  type ModelsResult,
  type Outage,
  type PairedServer,
  type SetupAgentsResult,
  type ProjectOnMachine,
  type ProjectRef,
  type ProjectSettings,
  type ServerOutage,
  type Settings,
  type StartEnded,
  type StartResult,
  type Task,
  type TaskList,
  type WorktreesResult
} from './protocol'
import { taskLister } from './providers'
import { runHereDestination, runHereLaunch } from './run-here'
import { JIRA_CONNECTION_ARGS, parseJiraSites } from './providers/jira-orca'
import {
  LINEAR_PROJECT_LIST_TIMEOUT_MS,
  linearProjectListArgs,
  linearTeamArgs,
  linearTeamListArgs,
  parseLinearProjects,
  parseLinearTeamNames,
  parseLinearTeams,
  parseLinearWorkspaces
} from './providers/linear-orca'
import { FilterError } from './providers/queries'
import type { PageRequest } from './providers/types'
import { buildPrompt, findTemplate, TEMPLATE_GONE } from './template'

/** After a timed-out `worktree create`, Orca may still finish it; a Start of the same task waits
 *  this long, so it doesn't make a second worktree. */
const TIMEOUT_GUARD_MS = 5 * 60_000

/** Orca's `error.code` for a `worktree create` with an agent whose outcome it doesn't know, such as
 *  one whose connection to a paired server was lost: the worktree and its agent may exist. */
const UNKNOWN_OUTCOME = 'agent_session_operation_unknown'

/** How often a wait for the paired servers looks whether another worktree has been selected: one that
 *  is off takes 12 s to say so (`docs/reference.md`). */
const SELECTION_CHECK_MS = 1_000

/** What `runOn` takes for this machine: no paired server. */
const THIS_MACHINE = null

/** Why the agents of the selected worktree's setup can't be read when no worktree is selected. */
const NO_ACTIVE_WORKTREE = "No worktree is selected in Orca, so Kickoff can't read the agents Orca can start there."

/** Why the agents can't be read when the selection moved to another machine since they were asked for. */
const SELECTED_ELSEWHERE = "The worktree selected in Orca is on another machine now, so Kickoff can't read the agents Orca can start there."

/** Why an agent's models can't be read in a project host setup Orca lists no worktree of. */
const NO_SETUP_WORKTREE = "Orca lists no worktree of this project's setup, so Kickoff can't read the agent's models there."

export type WorkerDependencies = {
  run: RunCli
  now: () => number
  /** Resolves after `ms`. */
  pause: (ms: number) => Promise<void>
  /** The file URL of this file, where Orca loaded it from: inside the installed content folder,
   *  or the folder of a development plugin. */
  workerUrl: string
  readFile: (url: URL) => Promise<string>
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWith(orca, {
    run: systemRunCli(),
    now: Date.now,
    pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    workerUrl: import.meta.url,
    readFile: (url) => readFile(url, 'utf8')
  })
}

/** The worktree selected in Orca, by its id, null when none is, with the machine it is on, the paired
 *  server `server` or this machine when it is null, that machine's worktrees and `run` bound to it. */
type Selection =
  | { server: null; run: RunCli; selectedId: string | null; worktrees: OrcaWorktree[]; statuses: OrcaWorktreeStatus[] }
  | ServerSelection

/** `worktree ps` of a paired server doesn't say what is selected here, so it isn't read to find it. */
type ServerSelection = { server: PairedServer; run: RunCli; selectedId: string; worktrees: OrcaWorktree[] }

/** A machine's projects and worktrees, and `run` bound to it. */
type MachineState = { run: RunCli; projects: ProjectRef[]; worktrees: OrcaWorktree[]; statuses: OrcaWorktreeStatus[] }

type OrcaState = MachineState & { server: PairedServer | null; selectedId: string | null }

/** Why the selected worktree, `worktreeId`, or its project couldn't be read: the paired servers it
 *  can be on that gave no answer, one or more. */
class OutageError extends CliError {
  readonly outages: ServerOutage[]
  readonly worktreeId: string

  constructor(outages: ServerOutage[], worktreeId: string, code: string | null = null) {
    super(outages[0].reason, false, code)
    this.outages = outages
    this.worktreeId = worktreeId
  }
}

/** `activate` with its dependencies passed in, so tests can answer for the CLIs. */
export function activateWith(orca: OrcaWorkerApi, { run: runCli, now, pause, workerUrl, readFile }: WorkerDependencies): void {
  /** The project of the last successful lookup and `run` bound to its machine, used when this
   *  machine's Orca can't answer. */
  let lastActive: { project: ProjectRef; run: RunCli } | null = null
  /** Starts running their quick checks, by `taskOnMachine`, so a second Start joins the first. */
  const checking = new Map<string, Promise<StartResult>>()
  /** Starts whose `worktree create` runs, by `taskOnMachine`. */
  const creating = new Map<string, ProjectOnMachine & { taskKey: string }>()
  /** When the last Start of a task timed out, or lost its paired server, by `taskOnMachine`. */
  const timedOutAt = new Map<string, number>()
  /** Run heres still running, by `taskOnMachine`, so a second one joins the first. */
  const runningHere = new Map<string, Promise<ActionResult>>()

  /** The runner bound to the machine `server`. Every command goes through one, or through the `run`
   *  of a Selection or a MachineState: nothing else uses `runCli`. */
  const runOn = (server: string | null): RunCli => runOnMachine(runCli, server)

  /** The paired server each focused worktree was found on, by the worktree's id. */
  const foundOn = new Map<string, PairedServer>()

  /** The worktrees and projects each paired server last listed, by its id: they say which project
   *  the selected worktree is of while its server doesn't answer. */
  const lastListed = new Map<string, { worktrees: OrcaWorktree[]; projects: ProjectRef[] }>()

  /** Finds the worktree selected in Orca, on this machine or else on a paired server. This is the
   *  only place that does: whatever needs the selected worktree takes `selectedId` from here, or,
   *  for a launch, whose machine is known, from `readForLaunch`. When another worktree is selected
   *  while the servers are asked, it starts again, so one that is off holds up no other project. */
  async function readSelection(): Promise<Selection> {
    const run = runOn(THIS_MACHINE)
    const [worktrees, ps] = await Promise.all([run('orca', WORKTREE_LIST_ARGS), run('orca', WORKTREE_PS_ARGS)])
    const statuses = parseWorktreePs(ps)
    const selectedId = findActiveWorktreeId(statuses)
    const focused = selectedId === null ? await focusedWorkspaceId() : null
    if (focused !== null) {
      const search = findOnServers(focused)
      if (await isDeselectedBefore(search, focused)) return readSelection()
      const onServer = await search
      if (onServer) return onServer
    }
    return { server: null, run, selectedId, worktrees: parseWorktrees(worktrees), statuses }
  }

  /** Whether another workspace than `id` is focused in Orca's window before `search` ends. A failure
   *  of `search` only ends the wait here: a caller that drops `search` leaves none unhandled. No
   *  focused workspace says nothing, since Orca may just not have answered. */
  async function isDeselectedBefore(search: Promise<unknown>, id: string): Promise<boolean> {
    const ended = search.then(
      () => true,
      () => true
    )
    while (!(await Promise.race([ended, pause(SELECTION_CHECK_MS)]))) {
      const focused = await focusedWorkspaceId()
      if (focused !== null && focused !== id) return true
    }
    return false
  }

  /** The paired server that has the workspace `id`, the one focused in Orca's window, with that
   *  worktree, or null when none has it, as when no server is paired. A server's own active
   *  worktree says nothing here. The server an id was found on is asked alone from then on. When no
   *  server has it but some couldn't be asked, their outages are thrown. */
  async function findOnServers(id: string): Promise<ServerSelection | null> {
    const known = foundOn.get(id)
    if (known) {
      try {
        const selection = await findOn(known, id)
        if (selection) return selection
      } catch (error) {
        // `invalid_argument`: Orca is no longer paired with it, or was paired again under another id.
        if (!(error instanceof CliError && error.code === 'invalid_argument')) throw error
      }
      foundOn.delete(id)
    }
    const asked = (await pairedServers()).map((server) => findOn(server, id))
    try {
      // The first that has it, so a server that is off holds nothing up.
      const found = await Promise.any(asked.map(async (answer) => (await answer) ?? Promise.reject(new Error('not there'))))
      foundOn.set(id, found.server)
      return found
    } catch {
      const outages = (await Promise.allSettled(asked)).flatMap((answer) => {
        if (answer.status === 'fulfilled') return []
        if (answer.reason instanceof OutageError) return answer.reason.outages
        throw answer.reason
      })
      if (outages.length > 0) throw new OutageError(outages, id)
      return null
    }
  }

  /** The id of the workspace focused in Orca's window, whichever machine it is on, or null when none
   *  is or Orca can't say. */
  async function focusedWorkspaceId(): Promise<string | null> {
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    return context?.workspaceId || null
  }

  /** The worktree `id` on the paired server `server`, or null when that server doesn't list it. */
  async function findOn(server: PairedServer, id: string): Promise<ServerSelection | null> {
    const run = runOn(server.id)
    const worktrees = await answerOf(server, id, run('orca', WORKTREE_LIST_ARGS).then(parseWorktrees))
    lastListed.set(server.id, { worktrees, projects: lastListed.get(server.id)?.projects ?? [] })
    return findWorktree(worktrees, id) ? { server, run, selectedId: id, worktrees } : null
  }

  /** The projects and worktrees of the machine the selected worktree is on. This machine is always
   *  asked for its projects, at once, which keeps a project here as fast as it can be; the answer,
   *  a failure too, counts only when the selection is here. A server is read with the name Orca
   *  gives it now, since the one remembered may be older. */
  async function readOrca(): Promise<OrcaState> {
    const localProjects = runOn(THIS_MACHINE)('orca', PROJECT_LIST_ARGS)
    // Awaited below only when the selection is here: its failure is never left unhandled.
    localProjects.catch(() => {})
    const selection = await readSelection()
    if (selection.server === null) return { ...selection, projects: parseProjects(await localProjects) }
    const { server: found, run } = selection
    const read = Promise.all([run('orca', PROJECT_LIST_ARGS), run('orca', WORKTREE_PS_ARGS), pairedServers()]).then(([projects, ps, servers]) => {
      const server = servers.find(({ id }) => id === found.id) ?? found
      return { server, projects: parseProjects(projects, server), statuses: parseWorktreePs(ps) }
    })
    const state = { ...selection, ...(await answerOf(found, selection.selectedId, read)) }
    lastListed.set(found.id, state)
    return state
  }

  /** The servers this machine is paired with. An Orca that can't list them, such as one without the
   *  command, counts as having none. */
  function pairedServers(): Promise<PairedServer[]> {
    return runOn(THIS_MACHINE)('orca', ENVIRONMENT_LIST_ARGS)
      .then(parsePairedServers)
      .catch(() => [])
  }

  /** `answer`, read from the paired server `server` for the selected worktree, `worktreeId`, with
   *  any failure as an `OutageError`. */
  async function answerOf<T>(server: PairedServer, worktreeId: string, answer: Promise<T>): Promise<T> {
    try {
      return await answer
    } catch (error) {
      const failure = error instanceof CliError ? error : new CliError(messageOf(error))
      throw new OutageError([serverOutage(server, failure)], worktreeId, failure.code)
    }
  }

  /** What the panel gets for `error`: the outage of the server that last listed the selected
   *  worktree, with its project, or else every server's, with none. */
  function outageAnswer({ outages, worktreeId }: OutageError): Outage {
    for (const outage of outages) {
      const listed = lastListed.get(outage.server.id)
      const worktree = findWorktree(listed?.worktrees ?? [], worktreeId)
      const project = listed?.projects.find(({ id }) => id === worktree?.projectId)
      // The project has the server's name as of the last load, which `foundOn` may not.
      if (project) return { kind: 'outage', project, outages: [{ ...outage, server: project.server ?? outage.server }], worktreeId }
    }
    return { kind: 'outage', project: null, outages, worktreeId }
  }

  /** The projects and worktrees of the machine `server`, whatever is selected in Orca. The projects
   *  don't name the server: the caller knows which machine it asked. */
  async function readMachine(server: string | null): Promise<MachineState> {
    const run = runOn(server)
    const [projects, worktrees, ps] = await Promise.all([run('orca', PROJECT_LIST_ARGS), run('orca', WORKTREE_LIST_ARGS), run('orca', WORKTREE_PS_ARGS)])
    return { run, projects: parseProjects(projects), worktrees: parseWorktrees(worktrees), statuses: parseWorktreePs(ps) }
  }

  /** What a launch on the machine `server` reads, whatever is selected in Orca: its projects and
   *  worktrees, and the selected worktree. `selectedId` is null while that one isn't on that machine,
   *  and `selectedElsewhere` then tells it from none selected. No other paired server is asked, so
   *  one that is off holds no launch up. */
  async function readForLaunch(server: string | null): Promise<MachineState & { selectedId: string | null; selectedElsewhere: boolean }> {
    if (server === null) {
      const state = await readMachine(THIS_MACHINE)
      const selectedId = findActiveWorktreeId(state.statuses)
      return { ...state, selectedId, selectedElsewhere: selectedId === null && (await focusedWorkspaceId()) !== null }
    }
    // As `readSelection` finds it: the server's own active worktree says nothing here, and the
    // focused workspace counts only while no worktree of this machine is active.
    const [state, here, focused] = await Promise.all([readMachine(server), runOn(THIS_MACHINE)('orca', WORKTREE_PS_ARGS), focusedWorkspaceId()])
    const isHere = findActiveWorktreeId(parseWorktreePs(here)) !== null
    const selectedId = isHere ? null : (findWorktree(state.worktrees, focused)?.id ?? null)
    return { ...state, selectedId, selectedElsewhere: selectedId === null && (isHere || focused !== null) }
  }

  /** The agents Orca can start in the project host setup of the worktree `worktreeId`, read each
   *  time they are asked for: turning an agent off in Orca shows at once. A failure is data. */
  async function readAgents(run: RunCli, worktreeId: string): Promise<AgentsResult> {
    try {
      return parseAvailableAgents(await run('orca', agentInstalledArgs(worktreeId)))
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** The agents of each project host setup the active project's cards launch in: the selected
   *  worktree's, for the Prompt templates view's Agent and the cards of tasks not started, and those of the
   *  project's task worktrees, for their cards. Each setup is read once, on the first of its
   *  worktrees. The panel asks for the agents of the machine its list is on, `server`, and gets none
   *  when the selection is on another by now. A failure is data, the whole answer's or one setup's. */
  async function loadAgents(server: string | undefined): Promise<SetupAgentsResult> {
    try {
      const { run, server: selectedOn, selectedId, projects, worktrees, statuses } = await readOrca()
      const selected = findWorktree(worktrees, selectedId)
      if (!selected) return { kind: 'error', message: NO_ACTIVE_WORKTREE }
      if (selectedOn?.id !== server) return { kind: 'error', message: SELECTED_ELSEWHERE }
      const project = projects.find((candidate) => candidate.id === selected.projectId)
      // Settings that can't be read leave out the task worktrees: their cards then offer no agent.
      const settings = project ? await readProjectSettings(project.id).catch(() => null) : null
      const providerId = project && settings ? projectProvider(settings, project) : null
      const taskWorktrees = project && providerId ? Object.values(findTaskWorktrees(trackerOf(providerId), project.id, worktrees, statuses)) : []
      const readOn = new Map<string, string>()
      for (const { setup, worktreeId } of [{ setup: setupOf(selected), worktreeId: selected.id }, ...taskWorktrees]) {
        if (!readOn.has(setup)) readOn.set(setup, worktreeId)
      }
      const setups = await Promise.all([...readOn].map(async ([setup, worktreeId]) => [setup, await readAgents(run, worktreeId)] as const))
      return { kind: 'ready', selected: setupOf(selected), setups: Object.fromEntries(setups) }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** The models of the agent `agent` in the project host setup of the worktree `worktreeId`, read
   *  each time they are asked for. A failure is data. */
  async function readModels(run: RunCli, agent: string, worktreeId: string): Promise<ModelsResult> {
    try {
      return parseAgentModels(await run('orca', agentModelsArgs(agent, worktreeId)))
    } catch (error) {
      return modelsFailure(error instanceof CliError ? error.code : null, messageOf(error))
    }
  }

  /** What resolving the agent choice `chosen` for a launch in the worktree `worktreeId` needs, read
   *  together: the agents Orca can start in its setup, and the models of the chosen agent there,
   *  only when the choice names a model. */
  async function readLaunchChoices(
    run: RunCli,
    chosen: AgentChoice | undefined,
    worktreeId: string
  ): Promise<{ agents: AgentsResult; models?: ModelsResult }> {
    const agent = agentWithModel(chosen)
    const [agents, models] = await Promise.all([readAgents(run, worktreeId), agent !== null ? readModels(run, agent, worktreeId) : undefined])
    return models ? { agents, models } : { agents }
  }

  /** The models of the agent `agent` in the project host setup `setup` of the machine `server`, read
   *  on the first worktree Orca lists in it, as `agents.load` reads each setup once. A failure is
   *  data. */
  async function loadModels(agent: string, setup: string, server: string | null): Promise<ModelsResult> {
    const run = runOn(server)
    try {
      const worktree = parseWorktrees(await run('orca', WORKTREE_LIST_ARGS)).find((candidate) => setupOf(candidate) === setup)
      if (!worktree) return { kind: 'error', message: NO_SETUP_WORKTREE }
      return await readModels(run, agent, worktree.id)
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  async function readStoredSettings(): Promise<Settings> {
    return readSettings(await orca.storage.get(SETTINGS_KEY))
  }

  async function readProjectSettings(projectId: string): Promise<ProjectSettings> {
    return projectSettings(await readStoredSettings(), projectId)
  }

  /** The active project, `run` bound to its machine and Orca's state, or the last known project with
   *  a warning (and no state) when this machine's Orca can't answer. An `OutageError` is thrown: it
   *  says the selection is on a server, and the last known project may not be that one. */
  async function activeProject(): Promise<{ project: ProjectRef | null; run: RunCli; state: OrcaState | null; warning: string | null; orcaError: string | null }> {
    try {
      const state = await readOrca()
      const project = findActiveProject(state.projects, state.worktrees, state.selectedId)
      if (project) lastActive = { project, run: state.run }
      return { project, run: state.run, state, warning: null, orcaError: null }
    } catch (error) {
      if (!lastActive || error instanceof OutageError) throw error
      const message = messageOf(error)
      return { ...lastActive, state: null, warning: `Using the last known project (${lastActive.project.name}). ${message}`, orcaError: message }
    }
  }

  /** A page of the tasks of the filter `filterId` names, on the project's tracker, among its own
   *  and the global ones of that tracker: of its whole list, or of a tracker search with `query`.
   *  Its queries run as `filterAsRun` gives them, with the project's Jira project key and Linear
   *  team key. A failure its queries cause names it. A paired server that gives no answer is an
   *  outage, also when it is lost only as its tracker is asked. */
  async function loadTasks({ filterId, ...request }: { filterId?: string } & Omit<PageRequest, 'filter'>): Promise<TaskList> {
    let project: ProjectRef | null = null
    const lost: ServerOutage[] = []
    let selectedId = ''
    try {
      const active = await activeProject()
      project = active.project
      if (!project) return { kind: 'no-project' }
      const stored = await readStoredSettings()
      const settings = projectSettings(stored, project.id)
      const providerId = projectProvider(settings, project)
      if (!providerId) return { kind: 'needs-config', project }
      const tracker = trackerOf(providerId)
      const global = globalFilters(stored, tracker)
      const filter = listedFilter(settings, tracker, global, filterId)
      const asRun = filterAsRun(filter, tracker, settings)
      if (!asRun.ok) return { kind: 'error', project, message: asRun.message, needsTrackerKey: true }
      const { server } = project
      selectedId = active.state?.selectedId ?? ''
      // Noted here because a provider can reword the failure of a query, which drops its code.
      const run: RunCli = (tool, args, options) =>
        active.run(tool, args, options).catch((error: unknown) => {
          if (server && tool === 'orca' && isServerUnavailable(error)) lost.push(serverOutage(server, error))
          throw error
        })
      const page = await taskLister(providerId)(run, project, settings, { ...request, filter: asRun.filter })
      const { state } = active
      return {
        kind: 'ready',
        project,
        provider: providerId,
        ...page,
        filterId: filter.id,
        queryCount: queryCount(settings, providerId, global, filter.id),
        worktrees: state ? findTaskWorktrees(tracker, project.id, state.worktrees, state.statuses) : null,
        worktreesError: state ? null : active.orcaError,
        starting: startsUnderWay(onMachine(project)),
        warning: active.warning
      }
    } catch (error) {
      if (error instanceof OutageError) return outageAnswer(error)
      if (lost.length > 0) return { kind: 'outage', project, outages: [lost[0]], worktreeId: selectedId }
      if (error instanceof FilterError) return { kind: 'error', project, message: error.message, filterId: error.filterId }
      return { kind: 'error', project, message: messageOf(error) }
    }
  }

  async function loadWorktrees({ projectId, server }: ProjectOnMachine): Promise<WorktreesResult> {
    try {
      const state = await readMachine(server ?? THIS_MACHINE)
      const project = state.projects.find((candidate) => candidate.id === projectId)
      if (!project) return { kind: 'error', message: `Orca has no project "${projectId}".` }
      const providerId = projectProvider(await readProjectSettings(projectId), project)
      if (!providerId) return { kind: 'error', message: `${project.name} has no tracker.` }
      return { kind: 'ready', worktrees: findTaskWorktrees(trackerOf(providerId), projectId, state.worktrees, state.statuses) }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** Keys of the project's tasks whose `worktree create` runs. A restarted worker knows none. */
  function startsUnderWay(project: ProjectOnMachine): string[] {
    return [...creating.values()].filter((start) => machineKey(start) === machineKey(project)).map((start) => start.taskKey)
  }

  /** Runs the quick checks and answers with their failure, or starts the create and answers that
   *  it is under way without waiting for it. Both run on the machine the launch names. */
  function startTask(launch: LaunchRequest): Promise<StartResult> {
    const id = taskOnMachine(launch, launch.task.key)
    if (creating.has(id)) return Promise.resolve({ ok: true, underWay: true })
    const running = checking.get(id)
    if (running) return running
    const checked = checkAndCreate(id, launch).finally(() => checking.delete(id))
    checking.set(id, checked)
    return checked
  }

  async function checkAndCreate(id: string, { projectId, server, task, templateId, agent: choice }: LaunchRequest): Promise<StartResult> {
    try {
      const { run, selectedId, projects, worktrees } = await readForLaunch(server ?? THIS_MACHINE)
      const project = projects.find((candidate) => candidate.id === projectId)
      if (!project) return { ok: false, message: `Orca has no project "${projectId}".` }
      // Already started, maybe by a Start that timed out but that Orca finished.
      if (findTaskWorktrees(task.tracker, projectId, worktrees, [])[task.key]) {
        timedOutAt.delete(id)
        return { ok: true, underWay: false }
      }
      const timedOut = timedOutAt.get(id)
      if (timedOut !== undefined && now() - timedOut < TIMEOUT_GUARD_MS) {
        return {
          ok: false,
          message: `The last Start of ${task.key} timed out less than five minutes ago, and Orca may still be creating its worktree. Wait a few minutes and reload the tasks before starting it again.`
        }
      }
      const stored = await readStoredSettings()
      const settings = projectSettings(stored, projectId)
      // The worktree is created in the selected worktree's setup, or in the project's only one when
      // the selected worktree is another project's or on another machine, so that setup's agents are the ones to check,
      // as the task's card offered them.
      const where = startSetup(project, task.key, worktrees, selectedId)
      if (!where.ok) return where
      // Never another template: the person chose this one for this task, own or global.
      const template = findTemplate(settings, globalTemplates(stored), templateId)
      if (!template) return { ok: false, message: TEMPLATE_GONE }
      // The agent choice made on the task's card, else the template's.
      const chosen = choice ?? template.agent
      const { agents, models } = await readLaunchChoices(run, chosen, where.worktreeId)
      const agent = resolveAgent(chosen, agents, { models, start: true })
      if (!agent.ok) return agent
      // The project's own branch settings, or the global ones, as stored, name both.
      const branchSettings = projectBranchSettings(settings, globalSettings(stored).branch)
      const name = worktreeName(task, branchSettings)
      // A taken branch is Orca's: it retries it as <branch>-2, -3 and so on.
      const { branch, problem } = startBranch(branchSettings, task)
      if (problem !== null) return { ok: false, message: problem }
      // {{branch}} is the branch as filled in, without a -2 Orca may add: the prompt comes first.
      const prompt = buildPrompt(template.text, task, project, branch ?? name, settings)
      if (!prompt.ok) return prompt
      const args = worktreeCreateArgs({
        projectId,
        setupId: where.setupId,
        name,
        branch,
        task,
        agent: agent.agent,
        model: agent.model,
        effort: agent.effort,
        prompt: prompt.prompt
      })
      const start = { projectId, ...(server !== undefined ? { server } : {}), taskKey: task.key }
      creating.set(id, start)
      void createAndPostEnd(run, id, args, start)
      return { ok: true, underWay: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  /** Waits for the create, drops the Start from those under way, and posts how it ended. A post
   *  that throws is logged, and the panel learns the end from `starts.load`. It rejects only if the
   *  log throws too: then the channel to Orca is gone, and the worker exits with it. */
  async function createAndPostEnd(run: RunCli, id: string, args: string[], start: Omit<StartEnded, 'ok' | 'message'>): Promise<void> {
    const result = await createWorktree(run, id, start, args)
    creating.delete(id)
    try {
      orca.panels.post('start.ended', { ...start, ...result })
    } catch (error) {
      orca.log(`Couldn't post the end of the Start of ${start.taskKey}: ${messageOf(error)}`)
    }
  }

  /** Runs `worktree create` and says how it ended. A timeout sets the five-minute guard, and so does
   *  an unknown outcome on a paired server, whose connection can be lost while it creates. On this
   *  machine Orca gives that code to plain failures too, which can be tried again at once. */
  async function createWorktree(run: RunCli, id: string, { taskKey, server }: ProjectOnMachine & { taskKey: string }, args: string[]): Promise<ActionResult> {
    try {
      checkOrcaAnswer(await run('orca', args, { timeoutMs: WORKTREE_CREATE_TIMEOUT_MS }))
      timedOutAt.delete(id)
      return { ok: true }
    } catch (error) {
      if (server !== undefined && error instanceof CliError && error.code === UNKNOWN_OUTCOME) {
        timedOutAt.set(id, now())
        return { ok: false, message: `${error.message} Wait a few minutes and reload the tasks before starting ${taskKey} again.` }
      }
      if (!(error instanceof CliError && error.timedOut)) return { ok: false, message: messageOf(error) }
      timedOutAt.set(id, now())
      return {
        ok: false,
        message: `Orca didn't finish creating the worktree for ${taskKey} in time, and may still be creating it. Wait a few minutes and reload the tasks.`
      }
    }
  }

  /** Runs a Run here of the task, or joins the one of the same task on the same machine still
   *  running, so two presses launch one agent. */
  function runHere(launch: RunHereRequest): Promise<ActionResult> {
    const id = taskOnMachine(launch, launch.task.key)
    const running = runningHere.get(id)
    if (running) return running
    const ran = checkAndLaunch(id, launch).finally(() => runningHere.delete(id))
    runningHere.set(id, ran)
    return ran
  }

  /** Reads Orca, on the machine the launch names, and the settings, then launches the agent in the
   *  worktree the task's card showed as its destination once `runHereDestination` and
   *  `runHereLaunch` find nothing in the way. On this machine it then shows the agent
   *  (`showLaunched`); on a paired server it shows nothing, since those commands move the server's
   *  own window and not this one. Orca answers the launch in under a second, so this waits for it. */
  async function checkAndLaunch(id: string, { projectId, server, task, templateId, agent: choice, taskWorktreeId }: RunHereRequest): Promise<ActionResult> {
    try {
      // The task is about to have a task worktree. The other way round needs no check: a Run here
      // creates nothing a Start would collide with.
      if (creating.has(id) || checking.has(id)) return { ok: false, message: `${task.key} is being started. Wait for its worktree.` }
      const [state, stored] = await Promise.all([readForLaunch(server ?? THIS_MACHINE), readStoredSettings()])
      const { run } = state
      const where = runHereDestination({ projectId, task, taskWorktreeId, ...state })
      if (!where.ok) return where
      const settings = projectSettings(stored, projectId)
      const template = findTemplate(settings, globalTemplates(stored), templateId)
      // The agent choice made on the task's card, else the template's.
      const chosen = choice ?? template?.agent
      // The launch runs in the destination, so its setup's agents and models are the ones to check,
      // as the task's card offered them.
      const { agents, models } = await readLaunchChoices(run, chosen, where.destination.worktreeId)
      const launch = runHereLaunch({
        destination: where.destination,
        task,
        agent: resolveAgent(chosen, agents, { models }),
        template,
        keys: settings
      })
      if (!launch.ok) return launch
      const terminal = launchedTerminal(await run('orca', launch.args))
      if (server === undefined) await showLaunched(run, task.key, terminal, where.destination.worktreeId)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  /** Shows the agent a Run here launched on this machine: its terminal's tab, or its worktree when
   *  the launch named no terminal. The launch passes no `--focus` (issue #210). The agent runs by
   *  now, so a failure is logged, not answered: an error on the card would invite a second press and
   *  a second agent. */
  async function showLaunched(run: RunCli, taskKey: string, terminal: string | null, worktreeId: string): Promise<void> {
    try {
      checkOrcaAnswer(await run('orca', terminal !== null ? terminalSwitchArgs(terminal) : worktreeActivateArgs(worktreeId)))
    } catch (error) {
      orca.log(`Run here launched the agent of ${taskKey}, but Orca couldn't show it: ${messageOf(error)}`)
    }
  }

  /** The selected worktree's project id, project host setup and paired server, for the panel to poll:
   *  only the two Orca queries that tell them here, and one more on a paired server, since the panel
   *  asks every few seconds. */
  async function activeProjectId(): Promise<ActiveProjectResult> {
    try {
      const { selectedId, worktrees, server } = await readSelection()
      const selected = findWorktree(worktrees, selectedId)
      return { projectId: selected?.projectId ?? null, setup: selected ? setupOf(selected) : null, ...(server && selectedId ? { server: server.id, worktreeId: selectedId } : {}) }
    } catch (error) {
      if (error instanceof OutageError) return outageAnswer(error)
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** The sites of the Jira connection of the machine `server`. */
  async function jiraSites(server: string | null): Promise<JiraSitesResult> {
    try {
      return { kind: 'ready', sites: parseJiraSites(await runOn(server)('orca', JIRA_CONNECTION_ARGS)) }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** The Linear query form's choices for the workspace `workspaceId`, from the Linear connection of
   *  the machine `server`: its teams, with its Linear projects and every workspace connected when
   *  `team` is blank, else with the states and labels of the team `team`, all read at once. A failure
   *  of any is data, except the workspaces': Project settings then offer none, and the form keeps its
   *  teams and projects. Nothing here is logged: the answers carry the Linear organisations' names. */
  async function linearChoices(server: string | null, workspaceId: string, team = ''): Promise<LinearChoicesResult> {
    const run = runOn(server)
    try {
      const teams = run('orca', linearTeamListArgs(workspaceId)).then(parseLinearTeams)
      if (team.trim() === '') {
        const workspaces = run('orca', linearTeamListArgs('all'))
          .then(parseLinearWorkspaces)
          .catch(() => null)
        const projects = run('orca', linearProjectListArgs(workspaceId), { timeoutMs: LINEAR_PROJECT_LIST_TIMEOUT_MS }).then(parseLinearProjects)
        const [teamsListed, workspacesListed, projectsListed] = await Promise.all([teams, workspaces, projects])
        return {
          kind: 'ready',
          teams: teamsListed,
          projects: projectsListed.projects,
          ...(projectsListed.truncated ? { projectsTruncated: true as const } : {}),
          ...(workspacesListed !== null ? { workspaces: workspacesListed } : {})
        }
      }
      const teamNames = (list: 'states' | 'labels') => run('orca', linearTeamArgs(list, workspaceId, team)).then((stdout) => parseLinearTeamNames(stdout, list))
      const [listed, states, labels] = await Promise.all([teams, teamNames('states'), teamNames('labels')])
      return { kind: 'ready', teams: listed, states, labels }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  async function openWorktree(worktreeId: string): Promise<ActionResult> {
    try {
      checkOrcaAnswer(await runOn(THIS_MACHINE)('orca', worktreeActivateArgs(worktreeId)))
      return { ok: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  /** Kickoff's version from the manifest next to the worker's `src/` folder, or null, logging why,
   *  when it can't be read or has none. It logs where the worker runs too, for whoever checks
   *  which Kickoff Orca loaded. */
  async function loadAbout(): Promise<About | null> {
    orca.log(`about.load: the worker runs from ${workerUrl}`)
    let manifest: URL | null = null
    try {
      manifest = manifestUrl(workerUrl)
      // readFile refuses a URL that isn't a file URL, so a null here is the manifest's.
      const about = aboutKickoff(workerUrl, await readFile(manifest))
      if (about === null) orca.log(`Couldn't read Kickoff's version from ${manifest.href}: it isn't JSON with a version.`)
      return about
    } catch (error) {
      orca.log(`Couldn't read Kickoff's version from ${manifest?.href ?? workerUrl}: ${messageOf(error)}`)
      return null
    }
  }

  orca.panels.handle('tasks.load', ({ filterId, cursor, query }) => loadTasks({ filterId, cursor, query }))
  orca.panels.handle('worktrees.load', (project) => loadWorktrees(project))
  orca.panels.handle('project.active', () => activeProjectId())
  orca.panels.handle('jira.sites', ({ server }) => jiraSites(server ?? THIS_MACHINE))
  orca.panels.handle('linear.choices', ({ workspaceId, team, server }) => linearChoices(server ?? THIS_MACHINE, workspaceId, team))
  orca.panels.handle('agents.load', ({ server }) => loadAgents(server))
  orca.panels.handle('models.load', ({ agent, setup, server }) => loadModels(agent, setup, server ?? THIS_MACHINE))
  orca.panels.handle('task.start', startTask)
  orca.panels.handle('task.runHere', runHere)
  orca.panels.handle('starts.load', (project) => ({ starting: startsUnderWay(project) }))
  orca.panels.handle('worktree.open', ({ worktreeId }) => openWorktree(worktreeId))
  orca.panels.handle('about.load', () => loadAbout())
}

/** A CliError's message is ready to show; anything else is cleaned first. */
function messageOf(error: unknown): string {
  if (error instanceof CliError) return error.message
  return cleanMessage(error instanceof Error ? error.message : String(error))
}

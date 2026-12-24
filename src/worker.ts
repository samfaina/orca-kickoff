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
  findActiveProject,
  findActiveWorktreeId,
  findTaskWorktrees,
  launchedTerminal,
  parseProjects,
  parseWorktreePs,
  parseWorktrees,
  PROJECT_LIST_ARGS,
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
  projectProvider,
  projectSettings,
  queryCount,
  readSettings,
  SETTINGS_KEY,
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
  type SetupAgentsResult,
  type ProjectRef,
  type ProjectSettings,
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

/** The machine every project is on until Kickoff finds the ones on paired servers (#226): no server. */
const THIS_MACHINE = null

/** Why the agents of the selected worktree's setup can't be read when no worktree is selected. */
const NO_ACTIVE_WORKTREE = "No worktree is selected in Orca, so Kickoff can't read the agents Orca can start there."

/** Why an agent's models can't be read in a project host setup Orca lists no worktree of. */
const NO_SETUP_WORKTREE = "Orca lists no worktree of this project's setup, so Kickoff can't read the agent's models there."

export type WorkerDependencies = {
  run: RunCli
  now: () => number
  /** The file URL of this file, where Orca loaded it from: inside the installed content folder,
   *  or the folder of a development plugin. */
  workerUrl: string
  readFile: (url: URL) => Promise<string>
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWith(orca, { run: systemRunCli(), now: Date.now, workerUrl: import.meta.url, readFile: (url) => readFile(url, 'utf8') })
}

/** The worktree selected in Orca, by its id, null when none is, with the worktrees of the machine it
 *  is on and `run` bound to that machine. */
type Selection = { run: RunCli; selectedId: string | null; worktrees: OrcaWorktree[]; statuses: OrcaWorktreeStatus[] }

type OrcaState = Selection & { projects: ProjectRef[] }

/** `activate` with its dependencies passed in, so tests can answer for the CLIs. */
export function activateWith(orca: OrcaWorkerApi, { run: runCli, now, workerUrl, readFile }: WorkerDependencies): void {
  /** The project of the last successful lookup and `run` bound to its machine, used when Orca can't
   *  answer. */
  let lastActive: { project: ProjectRef; run: RunCli } | null = null
  /** Starts running their quick checks, by project and task, so a second Start joins the first. */
  const checking = new Map<string, Promise<StartResult>>()
  /** Starts whose `worktree create` runs, by project and task. */
  const creating = new Map<string, { projectId: string; taskKey: string }>()
  /** When the last Start of a task timed out, by project and task. */
  const timedOutAt = new Map<string, number>()
  /** Run heres still running, by project and task, so a second one joins the first. */
  const runningHere = new Map<string, Promise<ActionResult>>()

  /** Runs the tools for a project on the machine `server`. Every command goes through it, or
   *  through the `run` of a Selection: nothing else calls `runCli`. */
  const runOn = (server: string | null): RunCli => runOnMachine(runCli, server)

  /** Finds the worktree selected in Orca. This is the only place that does: whatever needs the
   *  selected worktree takes `selectedId` from here. */
  async function readSelection(): Promise<Selection> {
    const run = runOn(THIS_MACHINE)
    const [worktrees, ps] = await Promise.all([run('orca', WORKTREE_LIST_ARGS), run('orca', WORKTREE_PS_ARGS)])
    const statuses = parseWorktreePs(ps)
    return { run, selectedId: findActiveWorktreeId(statuses), worktrees: parseWorktrees(worktrees), statuses }
  }

  async function readOrca(): Promise<OrcaState> {
    const [projects, selection] = await Promise.all([runOn(THIS_MACHINE)('orca', PROJECT_LIST_ARGS), readSelection()])
    return { projects: parseProjects(projects), ...selection }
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
   *  worktrees. A failure is data, the whole answer's or one setup's. */
  async function loadAgents(): Promise<SetupAgentsResult> {
    try {
      const { run, selectedId, projects, worktrees, statuses } = await readOrca()
      const selected = worktrees.find((worktree) => worktree.id === selectedId)
      if (!selected) return { kind: 'error', message: NO_ACTIVE_WORKTREE }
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

  /** The models of the agent `agent` in the project host setup `setup`, read on the first worktree
   *  Orca lists in it, as `agents.load` reads each setup once. A failure is data. */
  async function loadModels(agent: string, setup: string): Promise<ModelsResult> {
    const run = runOn(THIS_MACHINE)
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
   *  a warning (and no state) when Orca can't answer. */
  async function activeProject(): Promise<{ project: ProjectRef | null; run: RunCli; state: OrcaState | null; warning: string | null; orcaError: string | null }> {
    try {
      const state = await readOrca()
      const project = findActiveProject(state.projects, state.worktrees, state.selectedId)
      if (project) lastActive = { project, run: state.run }
      return { project, run: state.run, state, warning: null, orcaError: null }
    } catch (error) {
      if (!lastActive) throw error
      const message = messageOf(error)
      return { ...lastActive, state: null, warning: `Using the last known project (${lastActive.project.name}). ${message}`, orcaError: message }
    }
  }

  /** A page of the tasks of the filter `filterId` names, on the project's tracker, among its own
   *  and the global ones of that tracker: of its whole list, or of a tracker search with `query`.
   *  Its queries run as `filterAsRun` gives them, with the project's Jira project key and Linear
   *  team key. A failure its queries cause names it. */
  async function loadTasks({ filterId, ...request }: { filterId?: string } & Omit<PageRequest, 'filter'>): Promise<TaskList> {
    let project: ProjectRef | null = null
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
      const page = await taskLister(providerId)(active.run, project, settings, { ...request, filter: asRun.filter })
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
        starting: startsUnderWay(project.id),
        warning: active.warning
      }
    } catch (error) {
      if (error instanceof FilterError) return { kind: 'error', project, message: error.message, filterId: error.filterId }
      return { kind: 'error', project, message: messageOf(error) }
    }
  }

  async function loadWorktrees(projectId: string): Promise<WorktreesResult> {
    try {
      const state = await readOrca()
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
  function startsUnderWay(projectId: string): string[] {
    return [...creating.values()].filter((start) => start.projectId === projectId).map((start) => start.taskKey)
  }

  /** Runs the quick checks and answers with their failure, or starts the create and answers that
   *  it is under way without waiting for it. */
  function startTask(launch: LaunchRequest): Promise<StartResult> {
    const id = `${launch.projectId}\n${launch.task.key}`
    if (creating.has(id)) return Promise.resolve({ ok: true, underWay: true })
    const running = checking.get(id)
    if (running) return running
    const checked = checkAndCreate(id, launch).finally(() => checking.delete(id))
    checking.set(id, checked)
    return checked
  }

  async function checkAndCreate(id: string, { projectId, task, templateId, agent: choice }: LaunchRequest): Promise<StartResult> {
    try {
      const { run, selectedId, projects, worktrees } = await readOrca()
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
      // the selected worktree is another project's, so that setup's agents are the ones to check,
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
      creating.set(id, { projectId, taskKey: task.key })
      void createAndPostEnd(run, id, args, { projectId, taskKey: task.key })
      return { ok: true, underWay: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  /** Waits for the create, drops the Start from those under way, and posts how it ended. A post
   *  that throws is logged, and the panel learns the end from `starts.load`. It rejects only if the
   *  log throws too: then the channel to Orca is gone, and the worker exits with it. */
  async function createAndPostEnd(run: RunCli, id: string, args: string[], start: Omit<StartEnded, 'ok' | 'message'>): Promise<void> {
    const result = await createWorktree(run, id, start.taskKey, args)
    creating.delete(id)
    try {
      orca.panels.post('start.ended', { ...start, ...result })
    } catch (error) {
      orca.log(`Couldn't post the end of the Start of ${start.taskKey}: ${messageOf(error)}`)
    }
  }

  /** Runs `worktree create` and says how it ended. A timeout sets the five-minute guard. */
  async function createWorktree(run: RunCli, id: string, taskKey: string, args: string[]): Promise<ActionResult> {
    try {
      checkOrcaAnswer(await run('orca', args, { timeoutMs: WORKTREE_CREATE_TIMEOUT_MS }))
      timedOutAt.delete(id)
      return { ok: true }
    } catch (error) {
      if (!(error instanceof CliError && error.timedOut)) return { ok: false, message: messageOf(error) }
      timedOutAt.set(id, now())
      return {
        ok: false,
        message: `Orca didn't finish creating the worktree for ${taskKey} in time, and may still be creating it. Wait a few minutes and reload the tasks.`
      }
    }
  }

  /** Runs a Run here of the task, or joins the one of the same task still running, so two presses
   *  launch one agent. */
  function runHere(launch: RunHereRequest): Promise<ActionResult> {
    const id = `${launch.projectId}\n${launch.task.key}`
    const running = runningHere.get(id)
    if (running) return running
    const ran = checkAndLaunch(id, launch).finally(() => runningHere.delete(id))
    runningHere.set(id, ran)
    return ran
  }

  /** Reads Orca and the settings, then launches the agent in the worktree the task's card showed as
   *  its destination once `runHereDestination` and `runHereLaunch` find nothing in the way, and
   *  shows it (`showLaunched`). Orca answers the launch in under a second, so this waits for it. */
  async function checkAndLaunch(id: string, { projectId, task, templateId, agent: choice, taskWorktreeId }: RunHereRequest): Promise<ActionResult> {
    try {
      // The task is about to have a task worktree. The other way round needs no check: a Run here
      // creates nothing a Start would collide with.
      if (creating.has(id) || checking.has(id)) return { ok: false, message: `${task.key} is being started. Wait for its worktree.` }
      const [state, stored] = await Promise.all([readOrca(), readStoredSettings()])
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
      await showLaunched(run, task.key, terminal, where.destination.worktreeId)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  /** Shows the agent a Run here launched: its terminal's tab, or its worktree when the launch named
   *  no terminal. The launch passes no `--focus` (issue #210). The agent runs by now, so a failure
   *  is logged, not answered: an error on the card would invite a second press and a second agent. */
  async function showLaunched(run: RunCli, taskKey: string, terminal: string | null, worktreeId: string): Promise<void> {
    try {
      checkOrcaAnswer(await run('orca', terminal !== null ? terminalSwitchArgs(terminal) : worktreeActivateArgs(worktreeId)))
    } catch (error) {
      orca.log(`Run here launched the agent of ${taskKey}, but Orca couldn't show it: ${messageOf(error)}`)
    }
  }

  /** The selected worktree's project id and project host setup, for the panel to poll: only the two
   *  Orca queries that tell them, since the panel asks every few seconds. */
  async function activeProjectId(): Promise<ActiveProjectResult> {
    try {
      const { selectedId, worktrees } = await readSelection()
      const selected = worktrees.find((worktree) => worktree.id === selectedId)
      return { projectId: selected?.projectId ?? null, setup: selected ? setupOf(selected) : null }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  async function jiraSites(): Promise<JiraSitesResult> {
    try {
      return { kind: 'ready', sites: parseJiraSites(await runOn(THIS_MACHINE)('orca', JIRA_CONNECTION_ARGS)) }
    } catch (error) {
      return { kind: 'error', message: messageOf(error) }
    }
  }

  /** The Linear query form's choices for the workspace `workspaceId`: its teams, with its Linear
   *  projects and every workspace connected when `team` is blank, else with the states and labels
   *  of the team `team`, all read at once. A failure of any is data, except the workspaces': Project
   *  settings then offer none, and the form keeps its teams and projects. Nothing here is logged:
   *  the answers carry the Linear organisations' names. */
  async function linearChoices(workspaceId: string, team = ''): Promise<LinearChoicesResult> {
    const run = runOn(THIS_MACHINE)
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
  orca.panels.handle('worktrees.load', ({ projectId }) => loadWorktrees(projectId))
  orca.panels.handle('project.active', () => activeProjectId())
  orca.panels.handle('jira.sites', () => jiraSites())
  orca.panels.handle('linear.choices', ({ workspaceId, team }) => linearChoices(workspaceId, team))
  orca.panels.handle('agents.load', () => loadAgents())
  orca.panels.handle('models.load', ({ agent, setup }) => loadModels(agent, setup))
  orca.panels.handle('task.start', startTask)
  orca.panels.handle('task.runHere', runHere)
  orca.panels.handle('starts.load', ({ projectId }) => ({ starting: startsUnderWay(projectId) }))
  orca.panels.handle('worktree.open', ({ worktreeId }) => openWorktree(worktreeId))
  orca.panels.handle('about.load', () => loadAbout())
}

/** A CliError's message is ready to show; anything else is cleaned first. */
function messageOf(error: unknown): string {
  if (error instanceof CliError) return error.message
  return cleanMessage(error instanceof Error ? error.message : String(error))
}

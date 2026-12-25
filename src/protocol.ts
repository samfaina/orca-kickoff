// The panel <-> worker contract, the data model from the spec and the settings reader.
// src/panel.tsx and src/worker.ts both read it, so it imports nothing from Node. Expected failures
// are data (`kind: 'error'`, `ok: false`, or null where a request says so): no request throws for
// them.
import type { About } from './about'
import { isRecord } from './json'
import { INITIAL_LINEAR_QUERY, PROJECT_TEAM, readLinearQuery, withLinearQueryChanges } from './linear-query'
import { fillTemplate, INITIAL_TEMPLATE_ID, INITIAL_TEMPLATE_NAME, JIRA_PROJECT_VARIABLE, LINEAR_TEAM_VARIABLE, ownTemplates, sameTemplateName, usesVariable } from './template'

export type TrackerId = 'github' | 'jira' | 'linear'
export type ProviderId = 'github' | 'jira-orca' | 'jira-twg' | 'linear-orca'
/** The providers that read Jira, and share its JQL. */
export type JiraProviderId = 'jira-orca' | 'jira-twg'

export type Task = {
  tracker: TrackerId
  /** "#42" on GitHub, "WEB-12" on Jira, the identifier "ENG-12" on Linear. */
  key: string
  title: string
  /** Browser URL. */
  url: string
  /** Plain text on GitHub and Jira, Linear Markdown on Linear; '' when none. Cut to
   *  MAX_DESCRIPTION characters, as `withCutDescription` (src/template.ts) says. */
  description: string
  /** As the tracker shows it. */
  status: string | null
  statusCategory: 'todo' | 'in_progress' | 'done' | null
  /** Display names (GitHub: login). */
  assignees: string[]
  labels: string[]
  /** The Jira issue type's name as the tracker shows it, such as "Bug". GitHub and Linear tasks
   *  have none. */
  issueType?: string
}

/** A paired server: the id `--environment` takes, and the name Orca gives it, which can be its
 *  address, so it is shown in the panel and never logged. */
export type PairedServer = { id: string; name: string }

/** How a message names the Orca a project is on: "Orca" on this machine, or the paired server's by
 *  its name. */
export const orcaOf = (server: PairedServer | undefined): string => (server ? `${server.name}'s Orca` : 'Orca')

/** How a message names the settings of the Orca a project is on, where Jira and Linear connect. */
export const orcaSettingsOf = (server: PairedServer | undefined): string => (server ? `the settings of ${orcaOf(server)}` : "Orca's settings")

/** Why a paired server couldn't say its projects and worktrees: `unreachable`, it is off, its Orca is
 *  closed or the network doesn't get there; its Orca, or this machine's, is too old for the other; or
 *  `failed`, any other failure. `reason` is Orca's message, which can hold the server's
 *  address: shown, never logged. */
export type ServerOutage = { server: PairedServer; cause: 'unreachable' | 'server-too-old' | 'client-too-old' | 'failed'; reason: string }

/** What the worker answers when the selected worktree is on a paired server that gave no answer,
 *  and never for an error of the tracker. `project` is that worktree's when its server listed it
 *  before, and `outages` then has that server alone; else null, and `outages` has every server that
 *  didn't answer, since the worktree can be on any of them. `worktreeId` is the selected worktree's,
 *  for the panel to know it when a restarted worker doesn't; it holds a path, so it is never logged. */
export type Outage = { kind: 'outage'; project: ProjectRef | null; outages: ServerOutage[]; worktreeId: string }

/** What the panel says of each cause, and what to do about it; without `advice`, Orca's reason. */
const OUTAGE_TEXT: Record<ServerOutage['cause'], { headline: (name: string) => string; advice?: string }> = {
  unreachable: { headline: (name) => `Can't reach ${name}` },
  'server-too-old': { headline: (name) => `The Orca on ${name} is too old for this machine's Kickoff`, advice: 'Update Orca on that server.' },
  'client-too-old': { headline: (name) => `This machine's Orca is too old for the one on ${name}`, advice: 'Update Orca on this machine.' },
  failed: { headline: (name) => `Couldn't read the projects of ${name}` }
}

/** What the panel says of an outage: which server, `consequence` after it when there is one, and
 *  why, or which Orca to update. */
export function outageMessage({ server, cause, reason }: ServerOutage, consequence = ''): string {
  const { headline, advice = reason } = OUTAGE_TEXT[cause]
  return `${headline(server.name)}${consequence}. ${advice}`
}

export type ProjectRef = {
  /** Orca project id. Two copies of one repository, on two machines, can share it. */
  id: string
  name: string
  /** "owner/name", or "host/owner/name" on GitHub Enterprise; null without providerIdentity. */
  repo: string | null
  /** The paired server the project is on; absent on this machine. */
  server?: PairedServer
}

/** What tells a project apart from its copy on another machine: its id and the id of the paired
 *  server it is on, absent on this machine. A request about the project listed carries it, so an
 *  answer or a launch never goes to another machine when the selection changes meanwhile. `tasks.load`
 *  asks for the project selected now, so its answer names it instead. */
export type ProjectOnMachine = { projectId: string; server?: string }

export function onMachine({ id, server }: ProjectRef): ProjectOnMachine {
  return server ? { projectId: id, server: server.id } : { projectId: id }
}

/** The key of a project on its machine: two projects share it only when they are the same one on
 *  the same machine. */
export function machineKey({ projectId, server }: ProjectOnMachine): string {
  return `${projectId}\n${server ?? ''}`
}

/** The key of a task of a project on its machine. */
export function taskOnMachine(project: ProjectOnMachine, taskKey: string): string {
  return `${machineKey(project)}\n${taskKey}`
}

/** Each provider's configuration, kept separately so switching provider and back loses nothing:
 *  how it reads the tracker. What it lists is a filter, which belongs to the tracker. */
export type ProviderConfigs = {
  github?: {}
  /** siteId '' = Orca's default site. */
  'jira-orca'?: { siteId: string }
  /** '' = twg's default. */
  'jira-twg'?: { site: string; profile: string }
  /** workspaceId '' = no `--workspace`, so Orca reads the workspace it picks (docs/reference.md,
   *  Orca's Linear support). */
  'linear-orca'?: { workspaceId: string }
}

/** A named way to ask the tracker for a project's tasks. */
export type Filter = {
  /** Stable, made by the panel; never shown. */
  id: string
  /** Trimmed, not empty, unique in the project ignoring case. */
  name: string
  /** Its tracker queries, in order, as the filter editor shows them (JQL on Jira): blank ones are
   *  kept, so the person can type into a new one, and never run. */
  queries: string[]
}

/** A value per tracker: each tracker has filters of its own. */
export type ByTracker<T> = { [K in TrackerId]?: T }

/** What a Start or a Run here launches (ADR-0005): `agent` is 'orca-default' or an Orca agent id,
 *  since every Start and Run here launches an agent. A model is named only with a named agent, and
 *  an effort only with a named model; absent, each is Orca's default. */
export type AgentChoice = {
  agent: string
  model?: string
  effort?: string
}

/** The agent choice that stands for Orca's default agent. */
export const ORCA_DEFAULT = 'orca-default'

/** A named text with task variables that becomes the prompt of a Start or a Run here. */
export type PromptTemplate = {
  /** Stable, made by the panel; never shown. A move between a project and the global templates
   *  keeps it, except the initial template's `default`, which takes a new one when made global. */
  id: string
  /** Trimmed, not empty, and unique ignoring case among the project's own templates, or among the
   *  global ones: an own template and a global one may share a name. */
  name: string
  /** '': the prompt is the task URL. */
  text: string
  /** What a Start or a Run here with this template launches, unless the task's card chooses
   *  otherwise. Undefined: Orca's default agent, model and effort. A move between a project and
   *  the global templates keeps it. */
  agent?: AgentChoice
}

export type ProjectSettings = {
  /** undefined: GitHub when the project has a repo, else none. */
  provider?: ProviderId
  providers: ProviderConfigs
  /** The key of the project's Jira project, such as WEB: trimmed and upper-cased (see
   *  `jiraProjectKey`). A JQL query names it as `{{jira_project}}`. Undefined or '': none. */
  jiraProjectKey?: string
  /** The key of the project's Linear team, such as ENG: trimmed and upper-cased (see
   *  `linearTeamKey`). A Linear query's team names it as `{{linear_team}}`. Undefined or '': none. */
  linearTeamKey?: string
  /** The filters of each tracker, in order; both Jira providers list the same ones. Undefined or
   *  empty: one filter, "Tasks" with DEFAULT_JQL on Jira, "Open" with DEFAULT_GITHUB_QUERY on
   *  GitHub, "Assigned to me" with INITIAL_LINEAR_QUERY on Linear. */
  filters?: ByTracker<Filter[]>
  /** The filter each tracker showed last; undefined or unknown: the first. */
  shownFilterId?: ByTracker<string>
  /** The project's own templates. Undefined or empty, and no global ones: one template "Default"
   *  with INITIAL_TEMPLATE_TEXT. */
  templates?: PromptTemplate[]
  /** One of the project's own templates or a global one; undefined or unknown: the first template
   *  the project lists. */
  defaultTemplateId?: string
  /** The branch template, with `{{task_key}}`, `{{task_slug}}` and `{{branch_type}}`: the git
   *  branch a Start passes as `--branch` (`filledBranch` in src/naming.ts). Undefined or blank:
   *  none, and Orca names the branch. */
  branchTemplate?: string
  /** Jira issue type names, as the tracker shows them, and the branch type each gives. In order;
   *  undefined: none. */
  branchTypes?: BranchTypeRow[]
  /** The branch type of a task whose issue type isn't in `branchTypes`, and of every GitHub task.
   *  Undefined: ''. */
  branchTypeFallback?: string
  /** A regular expression whose matches are removed from the title before `{{task_slug}}` and the
   *  worktree name are made. Undefined: INITIAL_TITLE_EXCLUSION (src/naming.ts); '': none. */
  titleExclusion?: string
  /** Whether the project uses its own branch settings, the four fields above, or the global ones.
   *  Undefined: its own when it stores any of them, else the global ones when there are any
   *  (`usesGlobalBranchSettings` in src/branch-settings.ts). */
  branchSettingsUsed?: 'own' | 'global'
}

/** The branch settings: the branch template, the branch types with their fallback and the title
 *  exclusion pattern, which a project uses together, its own or the global ones. */
export type BranchSettings = Pick<ProjectSettings, 'branchTemplate' | 'branchTypes' | 'branchTypeFallback' | 'titleExclusion'>

/** One row of the branch type table: an issue type name, matched ignoring case, and its branch
 *  type. Kept as typed. */
export type BranchTypeRow = { issueType: string; branchType: string }

/** What belongs to no project: the global prompt templates, offered in every project beside its
 *  own, the global filters of each tracker, offered in every project on that tracker, and the
 *  global branch settings, used by every project that has none of its own. */
export type GlobalSettings = {
  /** In order; undefined or empty: none. */
  templates?: PromptTemplate[]
  /** The global filters of each tracker, in order; both Jira providers offer the same ones.
   *  Undefined or empty: none. */
  filters?: ByTracker<Filter[]>
  /** Undefined: none stored. Once stored they are only edited, never deleted. */
  branch?: BranchSettings
}

/** `global` is undefined while nothing global is stored. */
export type Settings = { version: 1; projects: Record<string, ProjectSettings>; global?: GlobalSettings }

/** Where the settings live in the plugin's storage. */
export const SETTINGS_KEY = 'settings'

export const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'

/** The id and name of the filter a Jira project has before it stores any (src/filter.ts). Settings
 *  stored before filters, with JQL queries on a Jira provider, read as this filter with those
 *  queries. */
export const INITIAL_FILTER_ID = 'tasks'
export const INITIAL_FILTER_NAME = 'Tasks'

/** The GitHub search of the filter a GitHub project has before it stores any: its open issues. */
export const DEFAULT_GITHUB_QUERY = 'is:open'

/** The filter each tracker has before a project stores any. On Linear, the open issues assigned to
 *  the user. */
const INITIAL_FILTERS: Record<TrackerId, Filter> = {
  jira: { id: INITIAL_FILTER_ID, name: INITIAL_FILTER_NAME, queries: [DEFAULT_JQL] },
  github: { id: 'open', name: 'Open', queries: [DEFAULT_GITHUB_QUERY] },
  linear: { id: 'assigned', name: 'Assigned to me', queries: [INITIAL_LINEAR_QUERY] }
}

/** Every tracker, from the map above, so a new one can't be left out of reading settings. */
const TRACKER_IDS = Object.keys(INITIAL_FILTERS) as TrackerId[]

/** The tracker each provider reads, so a new provider can't be left out of reading settings. */
const PROVIDER_TRACKERS: Record<ProviderId, TrackerId> = { github: 'github', 'jira-orca': 'jira', 'jira-twg': 'jira', 'linear-orca': 'linear' }

const PROVIDER_IDS = Object.keys(PROVIDER_TRACKERS) as ProviderId[]

/** Settings as read from storage. Anything of an unexpected shape (empty, an old version,
 *  corrupt data) falls back to the defaults instead of failing. */
export function readSettings(raw: unknown): Settings {
  const settings: Settings = { version: 1, projects: {} }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.projects)) return settings
  // Settings stored before global templates, filters and branch settings have no `global`, and
  // read with none.
  const global: GlobalSettings = {}
  const templates = readTemplates(isRecord(raw.global) ? raw.global.templates : undefined)
  if (templates.length > 0) global.templates = templates
  for (const [id, project] of Object.entries(raw.projects)) {
    if (isRecord(project)) settings.projects[id] = readProjectSettings(project, templates)
  }
  const filters: ByTracker<Filter[]> = {}
  for (const tracker of TRACKER_IDS) {
    const stored = readFilters(isRecord(raw.global) && isRecord(raw.global.filters) ? raw.global.filters[tracker] : undefined)
    if (stored.length > 0) filters[tracker] = stored
  }
  if (Object.keys(filters).length > 0) global.filters = filters
  if (isRecord(raw.global) && isRecord(raw.global.branch)) global.branch = readBranchSettings(raw.global.branch)
  if (Object.keys(global).length > 0) settings.global = global
  return settings
}

/** A project's settings as stored; `globalTemplates`, as read, decide whether the project lists the
 *  initial template while it stores none of its own. */
function readProjectSettings(raw: Record<string, unknown>, globalTemplates: readonly PromptTemplate[]): ProjectSettings {
  const project: ProjectSettings = { providers: readProviderConfigs(raw.providers) }
  if (PROVIDER_IDS.includes(raw.provider as ProviderId)) project.provider = raw.provider as ProviderId
  const key = typeof raw.jiraProjectKey === 'string' ? jiraProjectKey(raw.jiraProjectKey) : ''
  if (key !== '') project.jiraProjectKey = key
  const team = typeof raw.linearTeamKey === 'string' ? linearTeamKey(raw.linearTeamKey) : ''
  if (team !== '') project.linearTeamKey = team
  const filters: ByTracker<Filter[]> = {}
  const shownFilterId: ByTracker<string> = {}
  for (const tracker of TRACKER_IDS) {
    const stored = readFilters(isRecord(raw.filters) ? raw.filters[tracker] : undefined)
    // A project stored before filters kept its JQL queries on each Jira provider.
    const jql = tracker === 'jira' && stored.length === 0 ? jqlStoredBeforeFilters(raw.providers, project.provider) : null
    if (jql !== null) stored.push({ id: INITIAL_FILTER_ID, name: INITIAL_FILTER_NAME, queries: jql })
    if (stored.length > 0) filters[tracker] = stored
    const shown = isRecord(raw.shownFilterId) ? raw.shownFilterId[tracker] : undefined
    if (typeof shown === 'string') shownFilterId[tracker] = shown
  }
  if (Object.keys(filters).length > 0) project.filters = filters
  if (Object.keys(shownFilterId).length > 0) project.shownFilterId = shownFilterId
  const templates = readTemplates(raw.templates)
  // A project stored before it could have several templates kept one text in `template`.
  if (templates.length === 0 && typeof raw.template === 'string') {
    templates.push({ id: INITIAL_TEMPLATE_ID, name: INITIAL_TEMPLATE_NAME, text: raw.template })
  }
  // A project stored before the agent choice belonged to the prompt template (ADR-0005) kept one
  // agent in `agent`. One that names an agent moves into each of the project's own templates
  // without an agent choice, and into the initial template when the project lists it and stores
  // none: never into global templates, which other projects share. 'orca-default' moves nothing,
  // nor does 'none', the "No agent" of older settings: every Start and Run here launches an agent
  // now. Reading drops the field, so the next save writes no project agent.
  if (typeof raw.agent === 'string' && raw.agent !== '' && raw.agent !== 'none' && raw.agent !== ORCA_DEFAULT) {
    if (templates.length === 0) templates.push(...ownTemplates({}, globalTemplates))
    for (const template of templates) template.agent ??= { agent: raw.agent }
  }
  if (templates.length > 0) project.templates = templates
  if (typeof raw.defaultTemplateId === 'string') project.defaultTemplateId = raw.defaultTemplateId
  // Settings stored before branch templates, or before global branch settings, have none of these,
  // and read the same.
  Object.assign(project, readBranchSettings(raw))
  if (raw.branchSettingsUsed === 'own' || raw.branchSettingsUsed === 'global') project.branchSettingsUsed = raw.branchSettingsUsed
  return project
}

/** The branch settings stored in `raw`, a project's or the global ones: each field of the expected
 *  shape, and the branch type rows of the expected shape, in order. */
function readBranchSettings(raw: Record<string, unknown>): BranchSettings {
  const branch: BranchSettings = {}
  if (typeof raw.branchTemplate === 'string') branch.branchTemplate = raw.branchTemplate
  if (Array.isArray(raw.branchTypes)) {
    branch.branchTypes = raw.branchTypes.flatMap((row) =>
      isRecord(row) && strings(row, 'issueType', 'branchType') ? [{ issueType: row.issueType, branchType: row.branchType }] : []
    )
  }
  if (typeof raw.branchTypeFallback === 'string') branch.branchTypeFallback = raw.branchTypeFallback
  if (typeof raw.titleExclusion === 'string') branch.titleExclusion = raw.titleExclusion
  return branch
}

/** The stored templates of the expected shape, in order, with only their id, name, text and agent
 *  choice: any other field, such as the `newWorktree` an earlier version stored, is dropped. A
 *  template whose id or name, ignoring case, an earlier one already has is dropped too. */
function readTemplates(raw: unknown): PromptTemplate[] {
  const templates: PromptTemplate[] = []
  if (!Array.isArray(raw)) return templates
  for (const item of raw) {
    if (!isRecord(item)) continue
    const agent = readAgentChoice(item.agent)
    if (!strings(item, 'id', 'name', 'text')) continue
    const name = item.name.trim()
    if (item.id === '' || name === '') continue
    if (templates.some((template) => template.id === item.id || sameTemplateName(template.name, name))) continue
    templates.push(agent ? { id: item.id, name, text: item.text, agent } : { id: item.id, name, text: item.text })
  }
  return templates
}

/** A template's stored agent choice, or undefined, Orca's default, when it has none or one of
 *  another shape. The chain is cut where it breaks: a model is kept only with a named agent, and
 *  an effort only with a model, '' naming none. */
function readAgentChoice(raw: unknown): AgentChoice | undefined {
  if (!isRecord(raw) || typeof raw.agent !== 'string' || raw.agent === '') return undefined
  const { model, effort } = raw
  if ((model !== undefined && typeof model !== 'string') || (effort !== undefined && typeof effort !== 'string')) return undefined
  const choice: AgentChoice = { agent: raw.agent }
  if (raw.agent === ORCA_DEFAULT || model === undefined || model === '') return choice
  choice.model = model
  if (effort !== undefined && effort !== '') choice.effort = effort
  return choice
}

/** The stored filters of the expected shape, in order, names trimmed. A filter whose id or name,
 *  ignoring case, an earlier one already has is dropped too. */
function readFilters(raw: unknown): Filter[] {
  const filters: Filter[] = []
  if (!Array.isArray(raw)) return filters
  for (const item of raw) {
    if (!isRecord(item)) continue
    const { queries } = item
    if (!strings(item, 'id', 'name') || !isStringList(queries)) continue
    const name = item.name.trim()
    if (item.id === '' || name === '') continue
    if (filters.some((filter) => filter.id === item.id || filter.name.toLowerCase() === name.toLowerCase())) continue
    filters.push({ id: item.id, name, queries: [...queries] })
  }
  return filters
}

/** The JQL queries a project stored before filters, or null when it stored none: those of the
 *  Jira provider chosen, else of Jira (Orca connection), else of Jira (twg). Before a project could
 *  have several queries, a provider stored one string, which is read as a list of one. */
function jqlStoredBeforeFilters(raw: unknown, provider: ProviderId | undefined): string[] | null {
  if (!isRecord(raw)) return null
  const order: JiraProviderId[] = provider === 'jira-twg' ? ['jira-twg', 'jira-orca'] : ['jira-orca', 'jira-twg']
  for (const id of order) {
    const config = raw[id]
    if (!isRecord(config)) continue
    if (typeof config.jql === 'string') return [config.jql]
    if (isStringList(config.jql)) return [...config.jql]
  }
  return null
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function readProviderConfigs(raw: unknown): ProviderConfigs {
  const configs: ProviderConfigs = {}
  if (!isRecord(raw)) return configs
  if (isRecord(raw.github)) configs.github = {}
  const orca = raw['jira-orca']
  if (isRecord(orca) && strings(orca, 'siteId')) configs['jira-orca'] = { siteId: orca.siteId }
  const twg = raw['jira-twg']
  if (isRecord(twg) && strings(twg, 'site', 'profile')) configs['jira-twg'] = { site: twg.site, profile: twg.profile }
  const linear = raw['linear-orca']
  if (isRecord(linear) && strings(linear, 'workspaceId')) configs['linear-orca'] = { workspaceId: linear.workspaceId }
  return configs
}

function strings<K extends string>(record: Record<string, unknown>, ...keys: K[]): record is Record<K, string> {
  return keys.every((key) => typeof record[key] === 'string')
}

/** A Jira project key as it is stored, from what the person typed: trimmed and upper-cased. */
export function jiraProjectKey(typed: string): string {
  return typed.trim().toUpperCase()
}

/** A Linear team key as it is stored, from the team chosen: trimmed and upper-cased, as the Jira
 *  project key is. */
export const linearTeamKey = jiraProjectKey

/** A project's settings, or empty ones when it has none. */
export function projectSettings(settings: Settings, projectId: string): ProjectSettings {
  return settings.projects[projectId] ?? { providers: {} }
}

/** What belongs to no project, or nothing when none is stored. */
export function globalSettings(settings: Settings): GlobalSettings {
  return settings.global ?? {}
}

/** The global prompt templates, in order. */
export function globalTemplates(settings: Settings): PromptTemplate[] {
  return globalSettings(settings).templates ?? []
}

/** The global filters of `tracker`, in order. */
export function globalFilters(settings: Settings, tracker: TrackerId): Filter[] {
  return globalSettings(settings).filters?.[tracker] ?? []
}

/** What the panel changes in what belongs to no project. */
export type GlobalChanges = Partial<GlobalSettings>

/** `settings` with global changes applied, and every project kept. */
export function withGlobalChanges(settings: Settings, changes: GlobalChanges): Settings {
  return { ...settings, global: { ...settings.global, ...changes } }
}

/** The part of a project's settings that holds its filters. */
export type FilterSettings = Pick<ProjectSettings, 'filters' | 'shownFilterId'>

/** A filter as a project lists it: one of its own, or a global one (`global`). */
export type ListedFilter = Filter & { global: boolean }

/** The initial filter of `tracker`: what a project lists there while it has no filter of its own on
 *  it and there is no global one. */
function initialFilter(tracker: TrackerId): Filter {
  return { ...INITIAL_FILTERS[tracker], queries: [...INITIAL_FILTERS[tracker].queries] }
}

/** Whether `id` is the id of `tracker`'s initial filter, which many projects store as their own. */
export function isInitialFilterId(tracker: TrackerId, id: string): boolean {
  return INITIAL_FILTERS[tracker].id === id
}

/** A project's own filters on `tracker`, in their order: the stored ones; with none stored, the
 *  initial one while `global`, the global filters of `tracker`, is empty, else none. */
export function ownFilters(settings: FilterSettings, tracker: TrackerId, global: readonly Filter[]): Filter[] {
  const filters = settings.filters?.[tracker]
  if (filters && filters.length > 0) return filters
  return global.length === 0 ? [initialFilter(tracker)] : []
}

/** The filters a project lists on `tracker`, in order: its own, then `global`, the global filters
 *  of `tracker`, each group in its order. A global filter whose id one of the project's own has is
 *  left out, so an id names one filter. */
export function projectFilters(settings: FilterSettings, tracker: TrackerId, global: readonly Filter[]): ListedFilter[] {
  const own = ownFilters(settings, tracker, global)
  const ids = new Set(own.map((filter) => filter.id))
  return [
    ...own.map((filter) => ({ ...filter, global: false })),
    ...global.filter((filter) => !ids.has(filter.id)).map((filter) => ({ ...filter, global: true }))
  ]
}

/** The filter to list on `tracker`, own or among `global`, the global filters of `tracker`: the
 *  one `id` names, else the one shown last, else the first. */
export function listedFilter(settings: FilterSettings, tracker: TrackerId, global: readonly Filter[], id?: string): ListedFilter {
  const filters = projectFilters(settings, tracker, global)
  const shown = settings.shownFilterId?.[tracker]
  return filters.find((filter) => filter.id === id) ?? filters.find((filter) => filter.id === shown) ?? filters[0]
}

/** The provider a project reads tasks with: the chosen one, else GitHub when it has a repo. */
export function projectProvider(settings: ProjectSettings, project: ProjectRef): ProviderId | null {
  return settings.provider ?? (project.repo !== null ? 'github' : null)
}

/** The tracker a provider reads. */
export function trackerOf(provider: ProviderId): TrackerId {
  return PROVIDER_TRACKERS[provider]
}

/** A provider's stored configuration, or its defaults when none is stored: the tool's own default
 *  site, profile or workspace. The filters don't depend on it: both Jira providers list the same
 *  ones. */
export function providerConfig<K extends ProviderId>(settings: Pick<ProjectSettings, 'providers'>, id: K): Required<ProviderConfigs>[K] {
  const defaults: Required<ProviderConfigs> = { github: {}, 'jira-orca': { siteId: '' }, 'jira-twg': { site: '', profile: '' }, 'linear-orca': { workspaceId: '' } }
  const configs: Required<ProviderConfigs> = { ...defaults, ...settings.providers }
  return configs[id]
}

/** One query of a filter to run (JQL on Jira, a GitHub search on GitHub, a Linear query's JSON on
 *  Linear): trimmed, each line break
 *  a space, and its position from 1 among the filter's queries as the filter editor shows them,
 *  blank ones included. */
export type FilterQuery = { text: string; position: number }

/** The queries of a filter that run, in order: the non-blank ones. What is stored doesn't change. */
export function filterQueries(queries: readonly string[]): FilterQuery[] {
  return queries.flatMap((query, index) => {
    const normalized = query.replace(/\r\n|\r|\n/g, ' ').trim()
    return normalized === '' ? [] : [{ text: normalized, position: index + 1 }]
  })
}

/** What a list answers when the filter's JQL queries name the Jira project key and the project
 *  has none. */
export const NO_JIRA_PROJECT_KEY = `This filter uses {{${JIRA_PROJECT_VARIABLE}}}. Set the Jira project key in Project settings.`

/** What a list answers when a Linear query's team is the Linear team key and the project has none. */
export const NO_LINEAR_TEAM_KEY = `This filter uses {{${LINEAR_TEAM_VARIABLE}}}. Set the Linear team key in Project settings.`

/** The keys of a project that its filters and prompt templates name as variables: its Jira project
 *  key and its Linear team key. Undefined or '': none. */
export type TrackerKeys = Pick<ProjectSettings, 'jiraProjectKey' | 'linearTeamKey'>

/** `filter` with its queries as they run on `tracker`, in a project with the keys `keys`: on Jira
 *  each `{{ jira_project }}` becomes the Jira project key; on Linear a Linear query whose team is
 *  `{{ linear_team }}` takes the Linear team key as its team; on GitHub, where neither has a
 *  meaning, they run as written. Every run of the queries goes through it: the list, its next pages
 *  and a tracker search. A project without the key its filter names fails, and none of the
 *  filter's queries runs. What is stored doesn't change. */
export function filterAsRun(filter: Filter, tracker: TrackerId, keys: TrackerKeys): { ok: true; filter: Filter } | { ok: false; message: string } {
  if (tracker === 'jira') {
    const key = keys.jiraProjectKey ?? ''
    if (key === '' && filter.queries.some((query) => usesVariable(query, JIRA_PROJECT_VARIABLE))) return { ok: false, message: NO_JIRA_PROJECT_KEY }
    const variables = { [JIRA_PROJECT_VARIABLE]: key }
    return { ok: true, filter: { ...filter, queries: filter.queries.map((query) => fillTemplate(query, variables)) } }
  }
  if (tracker === 'linear') {
    const key = keys.linearTeamKey ?? ''
    const namesTeamKey = (query: string) => readLinearQuery(query).team === PROJECT_TEAM
    if (key === '' && filter.queries.some(namesTeamKey)) return { ok: false, message: NO_LINEAR_TEAM_KEY }
    return { ok: true, filter: { ...filter, queries: filter.queries.map((query) => (namesTeamKey(query) ? withLinearQueryChanges(query, { team: key }) : query)) } }
  }
  return { ok: true, filter }
}

/** How many queries a provider runs to list the project's tasks: the non-blank queries of the
 *  filter `filterId` names, own or among `global`, the global filters of the provider's tracker, or
 *  of the one `listedFilter` lists without it. */
export function queryCount(settings: ProjectSettings, id: ProviderId, global: readonly Filter[], filterId?: string): number {
  return filterQueries(listedFilter(settings, trackerOf(id), global, filterId).queries).length
}

/** Chooses a provider, keeping every provider's configuration and the filters, and filling in the
 *  chosen one's defaults the first time. */
export function chooseProvider(settings: ProjectSettings, provider: ProviderId): ProjectSettings {
  return { ...settings, provider, providers: { ...settings.providers, [provider]: providerConfig(settings, provider) } }
}

/** What the panel changes in a project's settings. `providers` holds only the providers whose
 *  configuration changed. A field changed to undefined is removed. */
export type ProjectChanges = Partial<ProjectSettings>

/** `settings` with a project's changes applied, and everything else kept, including the
 *  configuration of every provider that didn't change. A field a change sets to undefined is
 *  removed, as it would be once stored. */
export function withProjectChanges(settings: Settings, projectId: string, changes: ProjectChanges): Settings {
  const current = projectSettings(settings, projectId)
  const project: ProjectSettings = { ...current, ...changes, providers: { ...current.providers, ...changes.providers } }
  for (const key of Object.keys(project) as (keyof ProjectSettings)[]) if (project[key] === undefined) delete project[key]
  return { ...settings, projects: { ...settings.projects, [projectId]: project } }
}

/** `tasks` followed by the tasks of a next page, skipping keys already listed. */
export function appendTasks(tasks: Task[], next: Task[]): Task[] {
  const keys = new Set(tasks.map((task) => task.key))
  return [
    ...tasks,
    ...next.filter((task) => {
      if (keys.has(task.key)) return false
      keys.add(task.key)
      return true
    })
  ]
}

/** A task worktree: its id, its name, the agent running in it, and `setup`, the key of its project
 *  host setup (`setupOf` in `src/orca.ts`), whose available agents its card offers. */
export type TaskWorktree = { worktreeId: string; name: string; agent: string | null; setup: string }

export type TaskList =
  /** No worktree selected in Orca. */
  | { kind: 'no-project' }
  | Outage
  /** No provider for this project. */
  | { kind: 'needs-config'; project: ProjectRef }
  /** `filterId`: the filter one of whose queries failed, or that has none to run; the panel opens
   *  the filter editor on it. `needsTrackerKey`: the filter names one of the project's
   *  `TrackerKeys`, the Jira project key or the Linear team key, and the project has none; the list
   *  shows the message, and Project settings, where the key is set, doesn't open by itself. */
  | { kind: 'error'; project: ProjectRef | null; message: string; filterId?: string; needsTrackerKey?: true }
  | {
      kind: 'ready'
      project: ProjectRef
      provider: ProviderId
      tasks: Task[]
      nextCursor: string | null
      truncated: boolean
      /** The filter listed. */
      filterId: string
      /** How many queries listed the tasks: the filter's non-blank ones. A truncated list's
       *  notice says whether it has the first 100 of each. */
      queryCount: number
      /** null when Orca's worktrees couldn't be read. */
      worktrees: Record<string, TaskWorktree> | null
      worktreesError: string | null
      /** Keys of the tasks whose Start is under way in the worker. */
      starting: string[]
      /** For example "using the last known project". */
      warning: string | null
    }

/** Task keys mapped to their task worktrees. */
export type WorktreesResult =
  | { kind: 'ready'; worktrees: Record<string, TaskWorktree> }
  | { kind: 'error'; message: string }

/** Keys of a project's tasks whose Start is under way in the worker. A restarted worker knows
 *  none, so a panel that asks stops waiting for their end. */
export type StartsResult = { starting: string[] }

/** The selected worktree's project id and project host setup key (`setupOf` in `src/orca.ts`),
 *  both null when no worktree is selected, and, when it is on a paired server, that server's id and
 *  its own; or the outage of the servers it can be on. */
export type ActiveProjectResult = { projectId: string | null; setup: string | null; server?: string; worktreeId?: string } | Outage | { kind: 'error'; message: string }

export type JiraSitesResult =
  | { kind: 'ready'; sites: { id: string; name: string }[] }
  | { kind: 'error'; message: string }

/** A team of a Linear workspace: the key a Linear query names it by, and its name. */
export type LinearTeam = { key: string; name: string }

/** A Linear project of a workspace: the id a Linear query names it by, and its name. */
export type LinearProject = { id: string; name: string }

/** A Linear workspace connected in Orca: the id `--workspace` takes, and the Linear organisation's
 *  name, shown in the panel and never logged. */
export type LinearWorkspace = { id: string; name: string }

/** What the Linear query form and Project settings offer, read from Orca's Linear connection: the
 *  workspace's teams; when no team was asked for, the workspace's Linear projects, with
 *  `projectsTruncated` when Orca stopped reading them before the last one, and every workspace
 *  connected, for Project settings' Workspace; and when a team was, the names of its states and of
 *  its labels, by which a Linear query's `state` and `label` name them. No teams can mean no Linear
 *  connection, since Orca then lists none. */
export type LinearChoicesResult =
  | {
      kind: 'ready'
      teams: LinearTeam[]
      projects?: LinearProject[]
      projectsTruncated?: true
      workspaces?: LinearWorkspace[]
      states?: string[]
      labels?: string[]
    }
  | { kind: 'error'; message: string }

/** An agent Orca can start in a project host setup, as `orca agent installed` lists it: the id `--agent` takes,
 *  Orca's display name, and whether it is Orca's default agent. */
export type AvailableAgent = { id: string; name: string; default: boolean }

/** The agent "Orca default" stands for: the one Orca marks default, if any. */
export function orcaDefaultAgent(agents: readonly AvailableAgent[]): AvailableAgent | undefined {
  return agents.find((agent) => agent.default)
}

/** The available agents, in Orca's order, or why they couldn't be read. */
export type AgentsResult =
  | { kind: 'ready'; agents: AvailableAgent[] }
  | { kind: 'error'; message: string }

/** The available agents of each project host setup the active project's cards launch in, by setup
 *  key (`setupOf` in `src/orca.ts`): the selected worktree's, and those of the project's task
 *  worktrees. `selected` is the selected worktree's, where a task that has not been started launches,
 *  and whose agents the Prompt templates view's Agent offers. An error when none can be read, as with no
 *  worktree selected. */
export type SetupAgentsResult =
  | { kind: 'ready'; selected: string; setups: Record<string, AgentsResult> }
  | { kind: 'error'; message: string }

/** An effort a model can be given with `--effort`, as `orca agent models` lists it: the value and
 *  Orca's label. */
export type ModelEffort = { value: string; label: string }

/** A model an agent can be given with `--model`, as `orca agent models` lists it: the id `--model`
 *  takes, Orca's label (its id when it has none), and its efforts in Orca's order, none when Orca
 *  doesn't know them. */
export type AgentModel = { id: string; label: string; efforts: ModelEffort[] }

/** The models of an agent in a project host setup, in Orca's order; `none` when the agent takes no
 *  model at launch or Orca is too old to list them; or why they couldn't be read. */
export type ModelsResult =
  | { kind: 'ready'; models: AgentModel[] }
  | { kind: 'none' }
  | { kind: 'error'; message: string }

export type ActionResult = { ok: true } | { ok: false; message: string }

/** What a Start or a Run here of a task is asked with: the template chosen for it, and `agent`, the
 *  agent choice made on its card. Without `agent`, the worker launches the template's agent choice,
 *  and without that, Orca's default agent. */
export type LaunchRequest = ProjectOnMachine & { task: Task; templateId: string; agent?: AgentChoice }

/** What a Run here of a task is asked with: a Start's request and `taskWorktreeId`, the id of the
 *  task worktree its card showed, or null when the card showed the task as not started. The card
 *  showed where the agent would run, so the worker launches there or nowhere. */
export type RunHereRequest = LaunchRequest & { taskWorktreeId: string | null }

/** A Start's answer. `underWay`: Orca is creating the worktree and `start.ended` follows;
 *  otherwise the task already has its worktree. */
export type StartResult = { ok: true; underWay: boolean } | { ok: false; message: string }

/** Posted when the `worktree create` of a Start under way ends. A timeout is a failure. The create
 *  always passed an agent, which Orca reports running only a few seconds after it ends. */
export type StartEnded = ProjectOnMachine & { taskKey: string } & ActionResult

declare module 'orca' {
  interface PluginRequests {
    /** `filterId`: the filter of the active project to list; undefined or unknown, the one it
     *  showed last. `query`: a tracker search with the user's words; `cursor`: the next page of the
     *  filter's list, or of the tracker search with the same `query`. */
    'tasks.load': { input: { filterId?: string; cursor?: string; query?: string }; output: TaskList }
    'worktrees.load': { input: ProjectOnMachine; output: WorktreesResult }
    'project.active': { input: {}; output: ActiveProjectResult }
    /** The sites of the Jira connection of the paired server `server`, or of this machine without one. */
    'jira.sites': { input: { server?: string }; output: JiraSitesResult }
    /** What the Linear query form offers, read from the Linear connection of the paired server
     *  `server`, or of this machine without one, for the workspace `workspaceId` ('' for the one
     *  Orca reads without `--workspace`): with `team` blank or missing, its teams and Linear projects,
     *  and the workspaces connected, else its teams and the lists of the team of that key. */
    'linear.choices': { input: { workspaceId: string; team?: string; server?: string }; output: LinearChoicesResult }
    /** The agents Orca can start in each project host setup the active project's cards launch in,
     *  for the cards, and in the selected worktree's, for the Prompt templates view's Agent: read again on each
     *  request, once per setup. An error with no worktree selected, or with one that isn't on the
     *  machine asked for: the paired server `server`, or this machine without one. */
    'agents.load': { input: { server?: string }; output: SetupAgentsResult }
    /** The models of the agent `agent` in the project host setup `setup` (a key of `agents.load`) of
     *  the paired server `server`, or of this machine without one, read on a worktree of that setup
     *  each time they are asked for. */
    'models.load': { input: { agent: string; setup: string; server?: string }; output: ModelsResult }
    'task.start': { input: LaunchRequest; output: StartResult }
    /** A Run here: a new agent in the task's task worktree, or, for a task that has not been
     *  started, in the worktree selected in Orca, on the machine the request names, with the
     *  template's prompt for the task, and no worktree created. It answers once Orca reports the
     *  launch. */
    'task.runHere': { input: RunHereRequest; output: ActionResult }
    'starts.load': { input: ProjectOnMachine; output: StartsResult }
    'worktree.open': { input: { worktreeId: string }; output: ActionResult }
    /** Kickoff's version, for the line under Project settings, and whether it is a development
     *  plugin. null when its manifest can't be read or has no version: the worker logs why. */
    'about.load': { input: {}; output: About | null }
  }
  interface PluginPanelEvents {
    'start.ended': StartEnded
  }
}

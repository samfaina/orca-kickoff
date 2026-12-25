import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { CliError, cliFailureMessage, type RunCli } from './cli'
import type { AgentChoice, LinearChoicesResult, StartEnded, Task, TaskList } from './protocol'
import { MAX_DESCRIPTION } from './template'
import { activateWith } from './worker'

const wrap = (result: unknown) => JSON.stringify({ id: 'req-1', ok: true, result, _meta: { runtimeId: 'rt-1' } })

/** `orca agent installed` listing Claude, Codex and Gemini, with `defaultId` marked default. */
const installedAgents = (defaultId: string | null = 'claude') =>
  wrap({
    agents: [
      { id: 'claude', name: 'Claude', default: defaultId === 'claude' },
      { id: 'codex', name: 'Codex', default: defaultId === 'codex' },
      { id: 'gemini', name: 'Gemini', default: defaultId === 'gemini' }
    ]
  })

const ORCA_OK = {
  'orca project list': wrap({
    projects: [
      { id: 'github:acme/web', displayName: 'web', providerIdentity: { provider: 'github', owner: 'acme', repo: 'web' } },
      { id: 'repo:r2', displayName: 'notes' }
    ]
  }),
  'orca worktree list': wrap({
    worktrees: [
      { id: 'r1::/src/web', projectId: 'github:acme/web', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 'r2::/src/notes', projectId: 'repo:r2', displayName: 'notes', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] }
    ],
    totalCount: 2,
    truncated: false
  }),
  'orca worktree ps': wrap({ worktrees: [{ worktreeId: 'r1::/src/web', isActive: true, agents: [] }] }),
  'orca agent installed': installedAgents()
}

const GH_ISSUES = JSON.stringify([
  { number: 42, title: 'Add dark mode', url: 'https://github.com/acme/web/issues/42', body: '', labels: [], assignees: [] }
])

type Answer = string | Error | ((args: string[]) => string | Promise<string>)

type Call = { tool: string; args: string[]; timeoutMs?: number }

/** The answers of each paired server's Orca, by the server's id. */
type ServerAnswers = Record<string, Record<string, Answer>>

/** The paired server a command goes to, or null for this machine. */
const serverOf = (args: string[]) => (args.includes('--environment') ? args[args.indexOf('--environment') + 1] : null)

/** Answers each `<tool> <subcommand> <subcommand>` with stdout, or rejects with an error, and
 *  records every call. An `orca` command with `--environment <id>` takes its answer from that
 *  paired server's in `servers`, never from `answers`, this machine's. */
function fakeRun(answers: Record<string, Answer>, calls: Call[], servers: ServerAnswers = {}): RunCli {
  return async (tool, args, options) => {
    calls.push({ tool, args, timeoutMs: options?.timeoutMs })
    const server = serverOf(args)
    const answer = (server === null ? answers : (servers[server] ?? {}))[[tool, ...args.slice(0, 2)].join(' ')]
    if (answer === undefined) throw new CliError(`unexpected call: ${tool} ${args.join(' ')}`)
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer(args) : answer
  }
}

type StartOptions = {
  storage?: Record<string, JsonValue>
  /** The answers of the paired servers. */
  servers?: ServerAnswers
  /** The id of the workspace focused in Orca's window, as `workspace.readContext` gives it; null for none. */
  focused?: () => string | null
  now?: () => number
  /** The pause between two looks at whether the selection moved while a paired server doesn't
   *  answer. By default it never ends: only a test about it moves the selection meanwhile. */
  pause?: () => Promise<void>
  /** Makes `orca.panels.post` throw this, as a post Orca refuses would. */
  postThrows?: Error
  /** The file URL of the worker, as `import.meta.url` gives it. */
  workerUrl?: string
  /** The text of each file the worker reads, by file URL, or the error reading it gives. */
  files?: Record<string, string | Error>
}

/** Where a development plugin's worker runs in the tests, and its manifest. */
const DEVELOPMENT_WORKER = 'file:///home/example/code/orca-kickoff/src/worker.ts'
const DEVELOPMENT_MANIFEST = 'file:///home/example/code/orca-kickoff/orca-plugin.json'

/** Reads `files`, by URL, or fails as a missing file does. */
function fakeReadFile(files: Record<string, string | Error>) {
  return async (url: URL) => {
    const file = files[url.href]
    if (file === undefined) throw new Error(`ENOENT: no such file or directory, open '${url.pathname}'`)
    if (file instanceof Error) throw file
    return file
  }
}

/** `orca` with a `panels.post` that throws `error`. */
function withFailingPost(orca: OrcaWorkerApi, error: Error): OrcaWorkerApi {
  const post = () => {
    throw error
  }
  return { ...orca, panels: { ...orca.panels, post } }
}

async function start(answers: Record<string, Answer>, options: StartOptions = {}) {
  const { storage = {}, now = Date.now, pause = () => new Promise<void>(() => {}), postThrows, workerUrl = DEVELOPMENT_WORKER, files = {}, servers = {}, focused = () => null } = options
  const readContext = () => {
    const workspaceId = focused()
    return workspaceId === null ? null : { workspaceId, branch: 'main', displayName: 'main', terminals: [] }
  }
  const host = mockHost({ capabilities: ['storage:own', 'workspace:read'], storage, results: { 'workspace.readContext': readContext } })
  const calls: Call[] = []
  let run = fakeRun(answers, calls, servers)
  const worker = await mountWorker(
    {
      default: (orca) =>
        activateWith(postThrows ? withFailingPost(orca, postThrows) : orca, {
          run: (...args) => run(...args),
          now,
          pause,
          workerUrl,
          readFile: fakeReadFile(files)
        })
    },
    { host }
  )
  return { worker, calls, answer: (next: Record<string, Answer>, nextServers = servers) => (run = fakeRun(next, calls, nextServers)) }
}

const creates = (calls: Call[]) => calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'create')

const issue42: Task = {
  tracker: 'github',
  key: '#42',
  title: 'Add dark mode',
  url: 'https://github.com/acme/web/issues/42',
  description: 'Users want a dark theme.',
  status: 'Open',
  statusCategory: 'todo',
  assignees: [],
  labels: []
}

/** `worktree list` with the web project's main worktree and these others. */
const worktreesWith = (...extra: object[]) =>
  wrap({
    worktrees: [
      { id: 'r1::/src/web', projectId: 'github:acme/web', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      ...extra
    ]
  })

const started42 = { id: 'r1::/src/web-42', projectId: 'github:acme/web', displayName: 'issue-42-add-dark-mode', isArchived: false, linkedIssue: 42 }

const CREATED = wrap({ worktree: { id: 'r1::/src/web-42' } })

const startWeb42 = { projectId: 'github:acme/web', task: issue42, templateId: 'default' }

test('a project with a GitHub repo lists its open issues with no configuration', async () => {
  const { worker } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES })
  const list = await worker.request('tasks.load', {})
  assert.deepEqual(list, {
    kind: 'ready',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    provider: 'github',
    tasks: [
      {
        tracker: 'github',
        key: '#42',
        title: 'Add dark mode',
        url: 'https://github.com/acme/web/issues/42',
        description: '',
        status: 'Open',
        statusCategory: 'todo',
        assignees: [],
        labels: []
      }
    ],
    nextCursor: null,
    truncated: false,
    filterId: 'open',
    queryCount: 1,
    worktrees: {},
    worktreesError: null,
    starting: [],
    warning: null
  })
  assert.deepEqual(worker.refusals, [])
})

/** A description far longer than a prompt can use, as an invented tracker might hold. */
const HUGE_DESCRIPTION = 'Steps to reproduce. '.repeat(5001)

/** The length of each listed task's description. */
const descriptionLengths = (list: TaskList) => (list.kind === 'ready' ? list.tasks.map((task) => task.description.length) : [])

test('a GitHub task listed by tasks.load carries its body cut to MAX_DESCRIPTION characters', async () => {
  const issues = JSON.stringify([{ number: 42, title: 'Add dark mode', url: 'https://github.com/acme/web/issues/42', body: HUGE_DESCRIPTION, labels: [], assignees: [] }])
  const { worker } = await start({ ...ORCA_OK, 'gh issue list': issues })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.equal(list.tasks[0].description, `${HUGE_DESCRIPTION.slice(0, MAX_DESCRIPTION - 1)}…`)
})

test('with gh missing, the list is an error that says how to fix it, and keeps the project', async () => {
  const missing = new CliError(cliFailureMessage('gh', { kind: 'not-found' }))
  const { worker } = await start({ ...ORCA_OK, 'gh issue list': missing })
  const list = await worker.request('tasks.load', {})
  assert.deepEqual(list, {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: missing.message
  })
})

test("with gh logged out, the list is an error with gh's own words on how to log in", async () => {
  const loggedOut = Object.assign(new Error('Command failed'), {
    code: 4,
    stdout: '',
    stderr: 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n'
  })
  const failure = new CliError(cliFailureMessage('gh', { kind: 'failed', exitCode: 4, stdout: loggedOut.stdout, stderr: loggedOut.stderr }))
  const { worker } = await start({ ...ORCA_OK, 'gh issue list': failure })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'error')
  assert.equal(list.message, 'gh failed: To get started with GitHub CLI, please run:  gh auth login')
})

test('with no active worktree there is no project', async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree ps': wrap({ worktrees: [{ worktreeId: 'r1::/src/web', isActive: false, agents: [] }] }) })
  assert.deepEqual(await worker.request('tasks.load', {}), { kind: 'no-project' })
})

test('a project without a repo or a chosen provider needs configuration, not an error', async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree ps': wrap({ worktrees: [{ worktreeId: 'r2::/src/notes', isActive: true, agents: [] }] }) })
  assert.deepEqual(await worker.request('tasks.load', {}), { kind: 'needs-config', project: { id: 'repo:r2', name: 'notes', repo: null } })
})

test('a project with Jira (twg) lists its tasks through twg, one page at a time', async () => {
  const settings = {
    version: 1,
    projects: {
      'github:acme/web': { provider: 'jira-twg', providers: { 'jira-twg': { site: '', profile: 'work' } }, filters: { jira: [{ id: 'tasks', name: 'Tasks', queries: ['project = WEB'] }] } }
    }
  }
  const page = (key: string, nextCursor: string | null) =>
    JSON.stringify({
      data: { issues: [{ key, summary: `Task ${key}`, assignee: null, url: `https://example.atlassian.net/browse/${key}` }] },
      ...(nextCursor ? { pageInfo: { hasNextPage: true, nextCursor } } : {})
    })
  const { worker, calls } = await start(
    { ...ORCA_OK, 'twg jira workitem': (args) => (args.includes('--after') ? page('WEB-2', null) : page('WEB-1', 'cursor-2')) },
    { storage: { settings } }
  )
  const first = await worker.request('tasks.load', {})
  assert.ok(first.kind === 'ready')
  assert.equal(first.provider, 'jira-twg')
  assert.deepEqual(first.tasks.map((task) => task.key), ['WEB-1'])
  assert.equal(first.nextCursor, '0:cursor-2')

  const second = await worker.request('tasks.load', { cursor: '0:cursor-2' })
  assert.ok(second.kind === 'ready')
  assert.deepEqual(second.tasks.map((task) => task.key), ['WEB-2'])
  assert.equal(second.nextCursor, null)
  const twgCalls = calls.filter((call) => call.tool === 'twg')
  assert.equal(twgCalls.length, 2)
  assert.deepEqual(twgCalls[0].args.slice(-2), ['--profile', 'work'])
  assert.deepEqual(twgCalls[1].args.slice(-4), ['--profile', 'work', '--after', 'cursor-2'])
})

test('tasks.load with a query runs a tracker search, and a Jira (twg) next page sends the query again with the cursor', async () => {
  // A JQL stored as one string, as before a project could have several queries or filters.
  const settings = {
    version: 1,
    projects: { 'github:acme/web': { provider: 'jira-twg', providers: { 'jira-twg': { jql: 'project = WEB ORDER BY rank', site: '', profile: '' } } } }
  }
  const page = JSON.stringify({
    data: { issues: [{ key: 'WEB-7', summary: 'Dark mode', assignee: null, url: 'https://example.atlassian.net/browse/WEB-7' }] },
    pageInfo: { hasNextPage: true, nextCursor: 'cursor-2' }
  })
  const { worker, calls } = await start({ ...ORCA_OK, 'twg jira workitem': page }, { storage: { settings } })
  const found = await worker.request('tasks.load', { query: 'dark' })
  assert.ok(found.kind === 'ready')
  assert.deepEqual(found.tasks.map((task) => task.key), ['WEB-7'])
  assert.equal(found.nextCursor, '0:cursor-2')
  await worker.request('tasks.load', { query: 'dark', cursor: '0:cursor-2' })
  const jqls = calls.filter((call) => call.tool === 'twg').map((call) => call.args[call.args.indexOf('--jql') + 1])
  assert.deepEqual(jqls, ['(project = WEB) AND (text ~ "dark*") ORDER BY rank', '(project = WEB) AND (text ~ "dark*") ORDER BY rank'])
  assert.equal(calls.filter((call) => call.tool === 'twg')[1].args.at(-1), 'cursor-2')
})

test('tasks.load with a query searches GitHub with the quoted words', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES })
  const found = await worker.request('tasks.load', { query: 'dark #42' })
  assert.ok(found.kind === 'ready')
  const gh = calls.find((call) => call.tool === 'gh')
  assert.deepEqual(gh?.args.slice(-2), ['--search', '(is:open) is:open "dark" "42"'])
})

test("a GitHub project lists the filter tasks.load names, else GitHub's one shown last, with its count of searches that run", async () => {
  const triage = { id: 'f-triage', name: 'Triage', queries: ['label:needs-triage', '', 'assignee:@me'] }
  const mineOnJira = { id: 'f-mine', name: 'Mine', queries: ['assignee = currentUser()'] }
  const settings = {
    version: 1,
    projects: {
      'github:acme/web': {
        providers: {},
        filters: { github: [{ id: 'open', name: 'Open', queries: ['is:open'] }, triage], jira: [mineOnJira] },
        shownFilterId: { github: 'f-triage', jira: 'f-mine' }
      }
    }
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { storage: { settings } })
  const searches = () => calls.splice(0).filter((call) => call.tool === 'gh').map((call) => call.args.at(-1))
  const shown = await worker.request('tasks.load', {})
  assert.ok(shown.kind === 'ready')
  assert.deepEqual([shown.filterId, shown.queryCount], ['f-triage', 2])
  assert.deepEqual(searches(), ['(label:needs-triage) is:open', '(assignee:@me) is:open'])
  const named = await worker.request('tasks.load', { filterId: 'open', query: 'dark' })
  assert.ok(named.kind === 'ready')
  assert.deepEqual([named.filterId, named.queryCount], ['open', 1])
  assert.deepEqual(searches(), ['(is:open) is:open "dark"'])
})

test('a GitHub filter whose searches are all blank is an error asking for one, naming the filter, without running gh', async () => {
  const settings = { version: 1, projects: { 'github:acme/web': { providers: {}, filters: { github: [{ id: 'f-empty', name: 'Empty', queries: [' '] }] } } } }
  const { worker, calls } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { storage: { settings } })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'error')
  assert.match(list.message, /^Empty: Enter a GitHub search/)
  assert.equal(list.filterId, 'f-empty')
  assert.equal(calls.some((call) => call.tool === 'gh'), false)
})

test("when Orca fails, its real message is shown, or the last known project is used with a warning", async () => {
  const down = new CliError('orca failed: Orca is not running.')
  const { worker, answer } = await start({ ...ORCA_OK, 'orca project list': down })
  assert.deepEqual(await worker.request('tasks.load', {}), { kind: 'error', project: null, message: 'orca failed: Orca is not running.' })

  answer({ ...ORCA_OK, 'gh issue list': GH_ISSUES })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')

  answer({ ...ORCA_OK, 'orca worktree ps': down, 'gh issue list': GH_ISSUES })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.equal(list.project.id, 'github:acme/web')
  assert.equal(list.tasks.length, 1)
  assert.equal(list.warning, 'Using the last known project (web). orca failed: Orca is not running.')
  // Without Orca's answer the worktrees are unknown, so Start stays off.
  assert.equal(list.worktrees, null)
  assert.equal(list.worktreesError, 'orca failed: Orca is not running.')
})

test('the task list carries task worktrees with their running agent', async () => {
  const { worker } = await start({
    ...ORCA_OK,
    'orca worktree list': worktreesWith({ ...started42, projectHostSetupId: 'setup-win' }),
    'orca worktree ps': wrap({
      worktrees: [
        { worktreeId: 'r1::/src/web', isActive: true, agents: [] },
        { worktreeId: 'r1::/src/web-42', isActive: false, agents: [{ agentType: 'claude', state: 'working', mainAgent: true }] }
      ]
    }),
    'gh issue list': GH_ISSUES
  })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.worktrees, { '#42': { worktreeId: 'r1::/src/web-42', name: 'issue-42-add-dark-mode', agent: 'claude', setup: 'setup-win' } })
})

test("project.active answers the active worktree's project id and project host setup, or null with none active", async () => {
  const { worker, calls, answer } = await start(ORCA_OK)
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'github:acme/web', setup: 'worktree:r1::/src/web' })
  // The panel asks every few seconds, so only the two queries that tell it run.
  assert.deepEqual(calls.map((call) => call.args.slice(0, 2).join(' ')).sort(), ['worktree list', 'worktree ps'])

  answer({ ...ORCA_OK, 'orca worktree ps': wrap({ worktrees: [{ worktreeId: 'r2::/src/notes', isActive: true, agents: [] }] }) })
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'repo:r2', setup: 'worktree:r2::/src/notes' })

  answer({ ...ORCA_OK, 'orca worktree list': twoSetups(), 'orca worktree ps': psSelecting('r9::/wsl/web') })
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'github:acme/web', setup: 'setup-wsl' })

  answer({ ...ORCA_OK, 'orca worktree ps': wrap({ worktrees: [{ worktreeId: 'r1::/src/web', isActive: false, agents: [] }] }) })
  assert.deepEqual(await worker.request('project.active', {}), { projectId: null, setup: null })
})

test("project.active answers Orca's real message as data when Orca fails", async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree ps': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await worker.request('project.active', {}), { kind: 'error', message: 'orca failed: Orca is not running.' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const JIRA_SEARCH = wrap([
  {
    key: 'WEB-12',
    title: 'Añadir modo oscuro a ajustes',
    description: '',
    url: 'https://example.atlassian.net/browse/WEB-12',
    status: { name: 'Por hacer', categoryKey: 'new' },
    labels: []
  },
  { key: 'WEB-13', title: 'Arreglar el login', description: '', url: 'https://example.atlassian.net/browse/WEB-13', status: { name: 'Por hacer', categoryKey: 'new' }, labels: [] }
])

/** Stored settings of the web project on Jira (Orca connection), with these filters. */
const jiraSettings = (siteId = '', filters = [{ id: 'tasks', name: 'Tasks', queries: ['project = WEB'] }], shownFilterId?: string) => ({
  settings: {
    version: 1,
    projects: {
      'github:acme/web': {
        provider: 'jira-orca',
        providers: { 'jira-orca': { siteId } },
        filters: { jira: filters },
        ...(shownFilterId ? { shownFilterId: { jira: shownFilterId } } : {})
      }
    }
  }
})

test("a project on Jira (Orca connection) lists the JQL's tasks, with task worktrees linked or named after them", async () => {
  const { worker, calls } = await start(
    {
      ...ORCA_OK,
      'orca worktree list': worktreesWith(
        {
          id: 'r1::/src/dark', projectId: 'github:acme/web', displayName: 'dark-mode', isArchived: false, linkedIssue: null,
          linkedItems: [{ provider: 'jira', type: 'issue', number: 0, identifier: 'web-12', jiraIdentifier: 'web-12', url: 'https://example.atlassian.net/browse/WEB-12' }]
        },
        { id: 'r1::/src/login', projectId: 'github:acme/web', displayName: 'web-13-arreglar-el-login', isArchived: false, linkedIssue: null, linkedItems: [] }
      ),
      'orca jira search': JIRA_SEARCH
    },
    { storage: jiraSettings('site-2') }
  )
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.equal(list.provider, 'jira-orca')
  assert.deepEqual(list.tasks.map((task) => task.key), ['WEB-12', 'WEB-13'])
  assert.deepEqual(list.worktrees, {
    'WEB-12': { worktreeId: 'r1::/src/dark', name: 'dark-mode', agent: null, setup: 'worktree:r1::/src/dark' },
    'WEB-13': { worktreeId: 'r1::/src/login', name: 'web-13-arreglar-el-login', agent: null, setup: 'worktree:r1::/src/login' }
  })
  const search = calls.find((call) => call.args[0] === 'jira')
  assert.deepEqual(search?.args, ['jira', 'search', 'project = WEB', '--limit', '100', '--json', '--site', 'site-2'])
})

const board = { id: 'f-board', name: 'Board', queries: ['project = WEB ORDER BY rank', ' ', 'labels = ui'] }
const mine = { id: 'f-mine', name: 'Mine', queries: ['assignee = currentUser()'] }

/** The JQL of each `orca jira search` call. */
const searched = (calls: Call[]) => calls.filter((call) => call.args[0] === 'jira' && call.args[1] === 'search').map((call) => call.args[2])

test('tasks.load lists the filter it names, else the one shown last, else the first, and says which, with its count of queries that run', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca jira search': JIRA_SEARCH }, { storage: jiraSettings('', [board, mine], 'f-mine') })
  const shown = await worker.request('tasks.load', {})
  assert.ok(shown.kind === 'ready')
  assert.deepEqual([shown.filterId, shown.queryCount], ['f-mine', 1])
  assert.deepEqual(searched(calls.splice(0)), ['assignee = currentUser()'])

  const named = await worker.request('tasks.load', { filterId: 'f-board', query: 'dark' })
  assert.ok(named.kind === 'ready')
  assert.deepEqual([named.filterId, named.queryCount], ['f-board', 2])
  assert.deepEqual(searched(calls.splice(0)), ['(project = WEB) AND (text ~ "dark*") ORDER BY rank', '(labels = ui) AND (text ~ "dark*")'])

  const gone = await worker.request('tasks.load', { filterId: 'f-gone' })
  assert.ok(gone.kind === 'ready')
  assert.equal(gone.filterId, 'f-mine')
})

test('a Jira project without filters lists the filter "Tasks" with the default JQL', async () => {
  const settings = { version: 1, projects: { 'github:acme/web': { provider: 'jira-orca', providers: {} } } }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca jira search': JIRA_SEARCH }, { storage: { settings } })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.equal(list.filterId, 'tasks')
  assert.deepEqual(searched(calls), ['assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'])
})

test("an invalid JQL query fails the whole list, naming its filter and position, and the answer names the filter", async () => {
  const invalid = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'Error 400: La consulta JQL no es válida.' } })
  const { worker } = await start(
    { ...ORCA_OK, 'orca jira search': (args) => (args.includes('labels = ui') ? invalid : JIRA_SEARCH) },
    { storage: jiraSettings('', [mine, board]) }
  )
  assert.deepEqual(await worker.request('tasks.load', { filterId: 'f-board' }), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'Board: JQL query 3 failed: orca failed: Error 400: La consulta JQL no es válida.',
    filterId: 'f-board'
  })
})

test("a Jira failure that isn't about a query, such as no connected site, is the tool's own message and names no filter", async () => {
  const noSite = JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: 'No matching connected Jira site.' } })
  const { worker } = await start({ ...ORCA_OK, 'orca jira search': noSite }, { storage: jiraSettings('site-9', [board]) })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'orca failed: No matching connected Jira site.'
  })
})

test('a filter whose queries are all blank is an error asking for one, naming the filter, and keeps the project', async () => {
  const { worker, calls } = await start({ ...ORCA_OK }, { storage: jiraSettings('', [{ ...mine, queries: ['', ' '] }]) })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'error' && list.project?.id === 'github:acme/web')
  assert.match(list.message, /^Mine: Enter a JQL query/)
  assert.equal(list.filterId, 'f-mine')
  assert.equal(calls.some((call) => call.args[0] === 'jira'), false)
})

const sprint = { id: 'f-sprint', name: 'Sprint', queries: ['project = {{jira_project}} ORDER BY rank'] }

/** Stored settings of the web project on Jira (twg), with these filters and Jira project key. */
const twgSettings = (filters: { id: string; name: string; queries: string[] }[], jiraProjectKey?: string) => ({
  settings: {
    version: 1,
    projects: {
      'github:acme/web': {
        provider: 'jira-twg',
        providers: { 'jira-twg': { site: '', profile: '' } },
        filters: { jira: filters },
        ...(jiraProjectKey !== undefined ? { jiraProjectKey } : {})
      }
    }
  }
})

test('a filter naming {{jira_project}} lists the tasks of the Jira project key, on its first page, its next pages and in a tracker search', async () => {
  const page = JSON.stringify({
    data: { issues: [{ key: 'WEB-7', summary: 'Dark mode', assignee: null, url: 'https://example.atlassian.net/browse/WEB-7' }] },
    pageInfo: { hasNextPage: true, nextCursor: 'cursor-2' }
  })
  const { worker, calls } = await start({ ...ORCA_OK, 'twg jira workitem': page }, { storage: twgSettings([sprint], 'WEB') })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  assert.equal((await worker.request('tasks.load', { cursor: '0:cursor-2' })).kind, 'ready')
  assert.equal((await worker.request('tasks.load', { query: 'dark' })).kind, 'ready')
  const jqls = calls.filter((call) => call.tool === 'twg').map((call) => call.args[call.args.indexOf('--jql') + 1])
  assert.deepEqual(jqls, ['project = WEB ORDER BY rank', 'project = WEB ORDER BY rank', '(project = WEB) AND (text ~ "dark*") ORDER BY rank'])
})

test('without a Jira project key, a filter naming {{jira_project}} runs no query and asks for the key; a filter without it lists', async () => {
  const page = JSON.stringify({ data: { issues: [{ key: 'WEB-3', summary: 'Mine', assignee: null, url: 'https://example.atlassian.net/browse/WEB-3' }] } })
  const { worker, calls } = await start({ ...ORCA_OK, 'twg jira workitem': page }, { storage: twgSettings([sprint, mine]) })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'This filter uses {{jira_project}}. Set the Jira project key in Project settings.',
    needsTrackerKey: true
  })
  assert.equal(calls.some((call) => call.tool === 'twg'), false)
  const listed = await worker.request('tasks.load', { filterId: 'f-mine' })
  assert.ok(listed.kind === 'ready')
  assert.deepEqual(listed.tasks.map((task) => task.key), ['WEB-3'])
})

test("a global Jira filter naming {{jira_project}} lists each project's own tasks, asked for or shown last", async () => {
  const global = { filters: { jira: [{ ...sprint, id: 'g-sprint' }], github: [{ id: 'g-triage', name: 'Triage', queries: ['label:needs-triage'] }] } }
  const page = JSON.stringify({ data: { issues: [{ key: 'WEB-7', summary: 'Dark mode', assignee: null, url: 'https://example.atlassian.net/browse/WEB-7' }] } })
  const jqls: string[] = []
  for (const [jiraProjectKey, shownFilterId] of [['WEB', undefined], ['API', 'g-sprint']] as const) {
    const stored = twgSettings([mine], jiraProjectKey)
    const project = { ...stored.settings.projects['github:acme/web'], ...(shownFilterId ? { shownFilterId: { jira: shownFilterId } } : {}) }
    const settings = { version: 1, projects: { 'github:acme/web': project }, global }
    const { worker, calls } = await start({ ...ORCA_OK, 'twg jira workitem': page }, { storage: { settings } })
    const list = await worker.request('tasks.load', shownFilterId ? {} : { filterId: 'g-sprint' })
    assert.ok(list.kind === 'ready')
    assert.deepEqual([list.filterId, list.queryCount], ['g-sprint', 1])
    jqls.push(...calls.filter((call) => call.tool === 'twg').map((call) => call.args[call.args.indexOf('--jql') + 1]))
  }
  assert.deepEqual(jqls, ['project = WEB ORDER BY rank', 'project = API ORDER BY rank'])
})

test("a GitHub project isn't offered the global Jira filters: asked for one, it lists its own filter", async () => {
  const global = { filters: { jira: [{ ...sprint, id: 'g-sprint' }] } }
  const settings = { version: 1, projects: { 'github:acme/web': { providers: {} } }, global }
  const { worker, calls } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { storage: { settings } })
  const list = await worker.request('tasks.load', { filterId: 'g-sprint' })
  assert.ok(list.kind === 'ready')
  assert.equal(list.filterId, 'open')
  assert.deepEqual(calls.filter((call) => call.tool === 'gh').map((call) => call.args.at(-1)), ['(is:open) is:open'])
})

test('a GitHub search naming {{jira_project}} runs as written, with or without a Jira project key', async () => {
  for (const jiraProjectKey of ['WEB', undefined]) {
    const triage = { id: 'f-triage', name: 'Triage', queries: ['label:{{jira_project}}'] }
    const project = { providers: {}, filters: { github: [triage] }, ...(jiraProjectKey ? { jiraProjectKey } : {}) }
    const { worker, calls } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { storage: { settings: { version: 1, projects: { 'github:acme/web': project } } } })
    assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
    assert.deepEqual(calls.filter((call) => call.tool === 'gh').map((call) => call.args.at(-1)), ['(label:{{jira_project}}) is:open'])
  }
})

test("jira.sites answers the connected sites' ids and names, never email", async () => {
  const connection = wrap({
    connected: true,
    sites: [{ id: 'site-1', siteUrl: 'https://example.atlassian.net', displayName: 'Example', email: 'ana@example.com' }],
    viewer: { email: 'ana@example.com' }
  })
  const { worker, calls } = await start({ 'orca jira connection': connection })
  assert.deepEqual(await worker.request('jira.sites', {}), { kind: 'ready', sites: [{ id: 'site-1', name: 'Example' }] })
  assert.deepEqual(calls[0].args, ['jira', 'connection', '--json'])
})

test('jira.sites answers a failure as data', async () => {
  const { worker } = await start({ 'orca jira connection': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await worker.request('jira.sites', {}), { kind: 'error', message: 'orca failed: Orca is not running.' })
})

/** A `list-issues` row of the invented Acme workspace, with these fields changed. */
const linearIssue = (identifier: string, fields: Record<string, unknown> = {}) => ({
  id: `uuid-${identifier}`,
  identifier,
  title: `Task ${identifier}`,
  url: `https://linear.app/acme/issue/${identifier}/task`,
  description: 'Some **Markdown**.',
  state: { id: 'st-1', name: 'Todo', type: 'unstarted', color: '#000000' },
  team: { id: 'tm-1', name: 'Engineering', key: 'ENG', color: '#000000' },
  project: null,
  cycle: null,
  assignee: { id: 'us-1', displayName: 'Ana Example', avatarUrl: null },
  labels: [{ id: 'lb-1', name: 'Feature', color: '#000000' }],
  priority: 2,
  priorityLabel: 'High',
  branchName: `${identifier.toLowerCase()}-task`,
  workspace: { id: 'ws-1', name: 'Acme' },
  ...fields
})

/** `orca linear list-issues --json` with these rows, and `nextCursor` while there are more. */
const linearPage = (issues: unknown[], nextCursor: string | null = null) =>
  wrap({
    issues,
    truncated: false,
    meta: { limit: 50, returned: issues.length, hasMore: nextCursor !== null, ...(nextCursor ? { nextCursor } : {}), orderBy: 'updatedAt', workspaceId: 'ws-1', partial: false, workspaceErrors: [] }
  })

/** Stored settings of the web project on Linear (Orca connection), with these other fields. */
const linearSettings = (project: Record<string, unknown> = {}) => ({
  settings: { version: 1, projects: { 'github:acme/web': { provider: 'linear-orca', providers: { 'linear-orca': { workspaceId: '' } }, ...project } } }
})

/** The arguments of each `orca linear list-issues` call. */
const linearCalls = (calls: Call[]) => calls.filter((call) => call.args[0] === 'linear' && call.args[1] === 'list-issues').map((call) => call.args)

test("a Linear project lists the open issues assigned to the user, its initial filter, through Orca's Linear connection", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([linearIssue('ENG-12', { title: 'Add dark mode to settings' })]) }, { storage: linearSettings() })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.equal(list.provider, 'linear-orca')
  assert.deepEqual([list.filterId, list.queryCount, list.nextCursor, list.truncated], ['assigned', 1, null, false])
  assert.deepEqual(list.tasks, [
    {
      tracker: 'linear',
      key: 'ENG-12',
      title: 'Add dark mode to settings',
      url: 'https://linear.app/acme/issue/ENG-12/task',
      description: 'Some **Markdown**.',
      status: 'Todo',
      statusCategory: 'todo',
      assignees: ['Ana Example'],
      labels: ['Feature']
    }
  ])
  assert.deepEqual(linearCalls(calls), [['linear', 'list-issues', '--state', 'open', '--assignee', 'me', '--order-by', 'updatedAt', '--limit', '50', '--json']])
})

test('a task listed by tasks.load on Jira, through Orca or twg, or on Linear carries its description cut to MAX_DESCRIPTION characters, also in a tracker search and on a next page', async () => {
  const jiraOrca = await start(
    { ...ORCA_OK, 'orca jira search': wrap([{ key: 'WEB-12', title: 'Add dark mode', description: HUGE_DESCRIPTION, url: 'https://example.atlassian.net/browse/WEB-12', status: { name: 'To Do', categoryKey: 'new' }, labels: [] }]) },
    { storage: jiraSettings() }
  )
  assert.deepEqual(descriptionLengths(await jiraOrca.worker.request('tasks.load', {})), [MAX_DESCRIPTION])
  assert.deepEqual(descriptionLengths(await jiraOrca.worker.request('tasks.load', { query: 'dark' })), [MAX_DESCRIPTION])

  const adf = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: HUGE_DESCRIPTION }] }] }
  const twgPage = JSON.stringify({
    data: { issues: [{ key: 'WEB-12', summary: 'Add dark mode', assignee: null, description: adf, url: 'https://example.atlassian.net/browse/WEB-12' }] },
    pageInfo: { hasNextPage: true, nextCursor: 'cursor-2' }
  })
  const twgSettings = { settings: { version: 1, projects: { 'github:acme/web': { provider: 'jira-twg', providers: { 'jira-twg': { site: '', profile: '' } }, filters: { jira: [{ id: 'tasks', name: 'Tasks', queries: ['project = WEB'] }] } } } } }
  const twg = await start({ ...ORCA_OK, 'twg jira workitem': twgPage }, { storage: twgSettings })
  assert.deepEqual(descriptionLengths(await twg.worker.request('tasks.load', {})), [MAX_DESCRIPTION])
  assert.deepEqual(descriptionLengths(await twg.worker.request('tasks.load', { cursor: '0:cursor-2' })), [MAX_DESCRIPTION])

  const linear = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([linearIssue('ENG-12', { description: HUGE_DESCRIPTION })]) }, { storage: linearSettings() })
  assert.deepEqual(descriptionLengths(await linear.worker.request('tasks.load', {})), [MAX_DESCRIPTION])
})

test("a Linear task's status category comes from its state's type, whatever the state is called, and an unknown type gives none", async () => {
  const types = ['backlog', 'triage', 'unstarted', 'started', 'completed', 'canceled', 'duplicate', 'paused']
  const issues = types.map((type, index) => linearIssue(`ENG-${index + 1}`, { state: { id: `st-${index}`, name: `Estado ${type}`, type } }))
  const { worker } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage(issues) }, { storage: linearSettings() })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(
    list.tasks.map((task) => [task.status, task.statusCategory]),
    [
      ['Estado backlog', 'todo'],
      ['Estado triage', 'todo'],
      ['Estado unstarted', 'todo'],
      ['Estado started', 'in_progress'],
      ['Estado completed', 'done'],
      ['Estado canceled', 'done'],
      ['Estado duplicate', 'done'],
      ['Estado paused', null]
    ]
  )
})

test('an unassigned Linear issue has no assignees, one with no description an empty one, and rows without an identifier, title or URL are dropped', async () => {
  const issues = [
    linearIssue('ENG-1', { assignee: null, description: null, labels: [] }),
    linearIssue('ENG-2', { identifier: null }),
    linearIssue('ENG-3', { title: '' }),
    linearIssue('ENG-4', { url: undefined }),
    'not a row',
    linearIssue('ENG-5')
  ]
  const { worker } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage(issues) }, { storage: linearSettings() })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.tasks.map((task) => task.key), ['ENG-1', 'ENG-5'])
  assert.deepEqual([list.tasks[0].assignees, list.tasks[0].description, list.tasks[0].labels], [[], '', []])
  assert.deepEqual([list.tasks[1].assignees, list.tasks[1].description, list.tasks[1].labels], [['Ana Example'], 'Some **Markdown**.', ['Feature']])
})

test("Load more reads Linear's next page with its cursor, then the filter's next Linear query, each task once where it first appears", async () => {
  const everything = JSON.stringify({ team: 'ENG', state: 'Todo', assignee: 'null', label: 'Bug', project: 'proj-1', orderBy: 'createdAt', cycle: 'c-1' })
  const filter = { id: 'f-two', name: 'Two', queries: ['{"assignee":"me"}', ' ', everything] }
  const answer = (args: string[]) => {
    if (args.includes('--team')) return linearPage([linearIssue('ENG-2'), linearIssue('ENG-3')])
    return args.includes('--cursor') ? linearPage([linearIssue('ENG-2')]) : linearPage([linearIssue('ENG-1')], 'cursor-2')
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': answer }, { storage: linearSettings({ filters: { linear: [filter] } }) })
  const first = await worker.request('tasks.load', {})
  assert.ok(first.kind === 'ready')
  assert.deepEqual([first.filterId, first.queryCount, first.tasks.map((task) => task.key), first.nextCursor], ['f-two', 2, ['ENG-1'], '0:cursor-2'])
  const more = await worker.request('tasks.load', { cursor: '0:cursor-2' })
  assert.ok(more.kind === 'ready')
  assert.deepEqual([more.tasks.map((task) => task.key), more.nextCursor], [['ENG-2', 'ENG-3'], null])
  assert.deepEqual(linearCalls(calls), [
    ['linear', 'list-issues', '--state', 'open', '--assignee', 'me', '--order-by', 'updatedAt', '--limit', '50', '--json'],
    ['linear', 'list-issues', '--state', 'open', '--assignee', 'me', '--order-by', 'updatedAt', '--limit', '50', '--cursor', 'cursor-2', '--json'],
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'Todo', '--assignee', 'null', '--label', 'Bug', '--project', 'proj-1', '--order-by', 'createdAt', '--limit', '49', '--json']
  ])
})

test('a Linear query that is not a JSON object lists with every default, and a field of the wrong type is ignored', async () => {
  const filter = { id: 'f-odd', name: 'Odd', queries: ['assignee = me', '{"assignee":"someone","team":7,"orderBy":"rank"}'] }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([]) }, { storage: linearSettings({ filters: { linear: [filter] } }) })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  const defaults = ['linear', 'list-issues', '--state', 'open', '--order-by', 'updatedAt']
  assert.deepEqual(linearCalls(calls), [
    [...defaults, '--limit', '50', '--json'],
    [...defaults, '--limit', '50', '--json']
  ])
})

test('a tracker search on Linear adds the trimmed words, whole, as --query to each Linear query, and its next page sends them again', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca linear list-issues': (args) => linearPage([linearIssue('ENG-7')], args.includes('--cursor') ? null : 'cursor-2') },
    { storage: linearSettings() }
  )
  const found = await worker.request('tasks.load', { query: '  dark mode ' })
  assert.ok(found.kind === 'ready')
  assert.equal(found.nextCursor, '0:cursor-2')
  await worker.request('tasks.load', { query: '  dark mode ', cursor: '0:cursor-2' })
  assert.deepEqual(linearCalls(calls).map((args) => args.slice(-5)), [
    ['--limit', '50', '--query', 'dark mode', '--json'],
    ['--cursor', 'cursor-2', '--query', 'dark mode', '--json']
  ])
})

test('a tracker search on Linear runs every Linear query of the filter shown, each with its own fields and --query, and pages on from a later query', async () => {
  const filter = { id: 'f-two', name: 'Two', queries: ['{"assignee":"me"}', '{"team":"ENG","label":"Bug"}'] }
  const answer = (args: string[]) => (args.includes('--team') ? linearPage([linearIssue('ENG-3')], args.includes('--cursor') ? null : 'cursor-9') : linearPage([linearIssue('ENG-1')]))
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': answer }, { storage: linearSettings({ filters: { linear: [filter] } }) })
  const found = await worker.request('tasks.load', { filterId: 'f-two', query: 'dark mode' })
  assert.ok(found.kind === 'ready')
  assert.deepEqual([found.filterId, found.queryCount, found.tasks.map((task) => task.key), found.nextCursor], ['f-two', 2, ['ENG-1', 'ENG-3'], '1:cursor-9'])
  const more = await worker.request('tasks.load', { filterId: 'f-two', query: 'dark mode', cursor: '1:cursor-9' })
  assert.ok(more.kind === 'ready')
  assert.deepEqual([more.tasks.map((task) => task.key), more.nextCursor], [['ENG-3'], null])
  assert.deepEqual(linearCalls(calls), [
    ['linear', 'list-issues', '--state', 'open', '--assignee', 'me', '--order-by', 'updatedAt', '--limit', '50', '--query', 'dark mode', '--json'],
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'open', '--label', 'Bug', '--order-by', 'updatedAt', '--limit', '49', '--query', 'dark mode', '--json'],
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'open', '--label', 'Bug', '--order-by', 'updatedAt', '--limit', '50', '--cursor', 'cursor-9', '--query', 'dark mode', '--json']
  ])
})

test('a blank tracker search on Linear lists the filter as usual, without --query', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([linearIssue('ENG-1')]) }, { storage: linearSettings() })
  const list = await worker.request('tasks.load', { query: '   ' })
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.tasks.map((task) => task.key), ['ENG-1'])
  assert.deepEqual(linearCalls(calls), [['linear', 'list-issues', '--state', 'open', '--assignee', 'me', '--order-by', 'updatedAt', '--limit', '50', '--json']])
})

test("a Linear query whose team is {{linear_team}} lists the project's Linear team key, on its first page, its next pages and in a tracker search", async () => {
  const filter = { id: 'f-team', name: 'Team open', queries: ['{"team":"{{linear_team}}"}'] }
  const answer = (args: string[]) => linearPage([linearIssue('ENG-4')], args.includes('--cursor') ? null : 'cursor-2')
  const storage = linearSettings({ linearTeamKey: 'ENG', filters: { linear: [filter] } })
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': answer }, { storage })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  assert.equal((await worker.request('tasks.load', { cursor: '0:cursor-2' })).kind, 'ready')
  assert.equal((await worker.request('tasks.load', { query: 'dark' })).kind, 'ready')
  assert.deepEqual(linearCalls(calls), [
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'open', '--order-by', 'updatedAt', '--limit', '50', '--json'],
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'open', '--order-by', 'updatedAt', '--limit', '50', '--cursor', 'cursor-2', '--json'],
    ['linear', 'list-issues', '--team', 'ENG', '--state', 'open', '--order-by', 'updatedAt', '--limit', '50', '--query', 'dark', '--json']
  ])
})

test('without a Linear team key, a filter whose team is {{linear_team}} runs no query and asks for the key in Project settings; a filter without it lists', async () => {
  const team = { id: 'f-team', name: 'Team open', queries: ['{"assignee":"me"}', '{"team":"{{linear_team}}"}'] }
  const mine = { id: 'f-mine', name: 'Mine', queries: ['{"assignee":"me"}'] }
  const storage = linearSettings({ jiraProjectKey: 'WEB', filters: { linear: [team, mine] } })
  const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([linearIssue('ENG-3')]) }, { storage })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'This filter uses {{linear_team}}. Set the Linear team key in Project settings.',
    needsTrackerKey: true
  })
  assert.deepEqual(linearCalls(calls), [])
  const listed = await worker.request('tasks.load', { filterId: 'f-mine' })
  assert.ok(listed.kind === 'ready')
  assert.deepEqual(listed.tasks.map((task) => task.key), ['ENG-3'])
})

test("a global Linear filter whose team is {{linear_team}} lists each project's own team", async () => {
  const global = { filters: { linear: [{ id: 'g-team', name: 'Team open', queries: ['{"team":"{{linear_team}}"}'] }] } }
  const teams: string[] = []
  for (const linearTeamKey of ['ENG', 'OPS']) {
    const project = { ...linearSettings({ linearTeamKey }).settings.projects['github:acme/web'] }
    const { worker, calls } = await start({ ...ORCA_OK, 'orca linear list-issues': linearPage([]) }, { storage: { settings: { version: 1, projects: { 'github:acme/web': project }, global } } })
    const list = await worker.request('tasks.load', {})
    assert.ok(list.kind === 'ready')
    assert.equal(list.filterId, 'g-team')
    teams.push(...linearCalls(calls).map((args) => args[args.indexOf('--team') + 1]))
  }
  assert.deepEqual(teams, ['ENG', 'OPS'])
})

test('a Linear filter whose queries are all blank fails without running Orca, naming the filter for the panel to open its editor', async () => {
  const filter = { id: 'f-blank', name: 'Blank', queries: ['', ' '] }
  const { worker, calls } = await start({ ...ORCA_OK }, { storage: linearSettings({ filters: { linear: [filter] } }) })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'Blank: Add a Linear query to list Linear tasks.',
    filterId: 'f-blank'
  })
  assert.deepEqual(linearCalls(calls), [])
})

test("with no Linear connection in Orca, the list says to connect Linear in Orca's settings, and names no filter", async () => {
  const notConnected = JSON.stringify({ ok: false, error: { code: 'linear_not_connected', message: 'Linear is not signed in on this computer.' } })
  const { worker } = await start({ ...ORCA_OK, 'orca linear list-issues': notConnected }, { storage: linearSettings() })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: "Linear isn't connected in Orca. Connect Linear in Orca's settings (Settings › Integrations › Linear), then reload the tasks."
  })
})

test('a chosen Linear workspace that is no longer connected fails the list saying so, and names no filter', async () => {
  const unknown = JSON.stringify({ ok: false, error: { code: 'linear_invalid_workspace', message: 'Unknown Linear workspace ws-9.', data: { nextSteps: [] } } })
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca linear list-issues': unknown },
    { storage: linearSettings({ providers: { 'linear-orca': { workspaceId: 'ws-9' } } }) }
  )
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: "The Linear workspace chosen in Project settings isn't connected in Orca. Choose another workspace in Project settings, or connect it in Orca's settings (Settings › Integrations › Linear)."
  })
  assert.deepEqual(linearCalls(calls)[0].slice(-3), ['--workspace', 'ws-9', '--json'])
})

test("any other Orca failure on Linear is Orca's own message", async () => {
  const failed = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'Linear is down.' } })
  const { worker } = await start({ ...ORCA_OK, 'orca linear list-issues': failed }, { storage: linearSettings() })
  assert.deepEqual(await worker.request('tasks.load', {}), {
    kind: 'error',
    project: { id: 'github:acme/web', name: 'web', repo: 'acme/web' },
    message: 'orca failed: Linear is down.'
  })
})

test('a chosen Linear workspace is passed as --workspace to the list, its next page and a tracker search, and none chosen passes none', async () => {
  const answer = (args: string[]) => linearPage([linearIssue('ENG-1')], args.includes('--cursor') ? null : 'cursor-2')
  const chosen = await start({ ...ORCA_OK, 'orca linear list-issues': answer }, { storage: linearSettings({ providers: { 'linear-orca': { workspaceId: 'ws-2' } } }) })
  const first = await chosen.worker.request('tasks.load', {})
  assert.equal(first.kind, 'ready')
  await chosen.worker.request('tasks.load', { cursor: first.kind === 'ready' ? (first.nextCursor ?? undefined) : undefined })
  await chosen.worker.request('tasks.load', { query: 'dark' })
  const calls = linearCalls(chosen.calls)
  assert.equal(calls.length, 3)
  for (const args of calls) assert.deepEqual(args.slice(args.indexOf('--workspace'), args.indexOf('--workspace') + 2), ['--workspace', 'ws-2'])
  assert.ok(calls[1].includes('--cursor') && calls[2].includes('--query'))
  const none = await start({ ...ORCA_OK, 'orca linear list-issues': answer }, { storage: linearSettings() })
  await none.worker.request('tasks.load', {})
  await none.worker.request('tasks.load', { query: 'dark' })
  assert.equal(
    linearCalls(none.calls).some((args) => args.includes('--workspace')),
    false
  )
})

/** `orca linear team list --json` with these teams of the invented Acme workspace. */
const linearTeams = (teams: { key: string; name: string }[]) =>
  wrap({
    teams: teams.map((team, index) => ({ id: `tm-${index}`, ...team, url: `https://linear.app/acme/team/${team.key}`, workspace: { id: 'ws-1', name: 'Acme' } })),
    meta: { workspaceId: 'ws-1' }
  })

/** `orca linear project list --json` of the invented Acme workspace with these projects, each with
 *  what Orca also sends and Kickoff doesn't read; `url`, `workspaceName` and `teams` are left out of
 *  a project with `bare`, as Orca leaves them out when empty. */
const linearProjects = (projects: { id: string; name: string; bare?: boolean }[], truncated = false) =>
  wrap({
    projects: projects.map(({ id, name, bare }) =>
      bare
        ? { id, name }
        : { id, name, url: `https://linear.app/acme/project/${id}`, workspaceId: 'ws-1', workspaceName: 'Acme', teams: [{ id: 'tm-0', name: 'Engineering', key: 'ENG' }] }
    ),
    truncated,
    meta: { limit: 0, returned: projects.length, hasMore: truncated, partial: false, workspaceErrors: [] }
  })

test("linear.choices answers the workspace's teams by key and name and its Linear projects by id and name, and passes a chosen workspace", async () => {
  const teams = linearTeams([
    { key: 'ENG', name: 'Engineering' },
    { key: 'DES', name: 'Design' }
  ])
  const projects = linearProjects([
    { id: 'pr-1', name: 'Dark mode' },
    { id: 'pr-2', name: 'Onboarding', bare: true }
  ])
  const { worker, calls } = await start({ 'orca linear team': teams, 'orca linear project': projects })
  const expected = {
    kind: 'ready',
    teams: [
      { key: 'ENG', name: 'Engineering' },
      { key: 'DES', name: 'Design' }
    ],
    projects: [
      { id: 'pr-1', name: 'Dark mode' },
      { id: 'pr-2', name: 'Onboarding' }
    ],
    workspaces: [{ id: 'ws-1', name: 'Acme' }]
  }
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), expected)
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: ' ws-2 ' }), expected)
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['linear', 'team', 'list', '--json'],
      ['linear', 'team', 'list', '--workspace', 'all', '--json'],
      ['linear', 'project', 'list', '--json'],
      ['linear', 'team', 'list', '--workspace', 'ws-2', '--json'],
      ['linear', 'team', 'list', '--workspace', 'all', '--json'],
      ['linear', 'project', 'list', '--workspace', 'ws-2', '--json']
    ]
  )
})

/** `orca linear team list --workspace all --json` of the invented workspaces `workspaces`, by id,
 *  each with the teams of these keys. */
const linearTeamsOfWorkspaces = (workspaces: { id: string; name: string; teams: string[] }[]) =>
  wrap({
    teams: workspaces.flatMap((workspace) =>
      workspace.teams.map((key) => ({ id: `tm-${key}`, name: `Team ${key}`, key, url: `https://linear.app/x/team/${key}`, workspace: { id: workspace.id, name: workspace.name } }))
    ),
    meta: { workspaceId: 'all', returned: 0, partial: false, workspaceErrors: [] }
  })

/** The workspaces a `linear.choices` answer names, if any. */
const workspacesOf = (answer: LinearChoicesResult) => (answer.kind === 'ready' ? answer.workspaces : undefined)

test("linear.choices with no team answers the connected workspaces, each once by id and name, read from every workspace's teams, and logs none of their names", async () => {
  const every = linearTeamsOfWorkspaces([
    { id: 'ws-1', name: 'Acme', teams: ['ENG', 'DES'] },
    { id: 'ws-2', name: 'Globex', teams: ['OPS'] }
  ])
  const chosen = linearTeams([{ key: 'OPS', name: 'Operations' }])
  const teams = (args: string[]) => (args.includes('all') ? every : chosen)
  const { worker, calls } = await start({ 'orca linear team': teams, 'orca linear project': linearProjects([]) })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: 'ws-2' }), {
    kind: 'ready',
    teams: [{ key: 'OPS', name: 'Operations' }],
    projects: [],
    workspaces: [
      { id: 'ws-1', name: 'Acme' },
      { id: 'ws-2', name: 'Globex' }
    ]
  })
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['linear', 'team', 'list', '--workspace', 'ws-2', '--json'],
      ['linear', 'team', 'list', '--workspace', 'all', '--json'],
      ['linear', 'project', 'list', '--workspace', 'ws-2', '--json']
    ]
  )
  assert.deepEqual(worker.logs, [])
})

test('linear.choices answers the one workspace connected, drops teams without a workspace id or name, and reads no workspaces with a team', async () => {
  const one = linearTeamsOfWorkspaces([{ id: 'ws-1', name: 'Acme', teams: ['ENG', 'DES'] }])
  const { worker } = await start({ 'orca linear team': (args) => (args.includes('all') ? one : linearTeams([{ key: 'ENG', name: 'Engineering' }])), 'orca linear project': linearProjects([]) })
  assert.deepEqual(workspacesOf(await worker.request('linear.choices', { workspaceId: '' })), [{ id: 'ws-1', name: 'Acme' }])
  const odd = wrap({
    teams: [{ key: 'A', name: 'A', workspace: { id: '', name: 'Nameless' } }, { key: 'B', name: 'B', workspace: { id: 'ws-3' } }, { key: 'C', name: 'C' }, { key: 'D', name: 'D', workspace: { id: 'ws-4', name: 'Initech' } }],
    meta: {}
  })
  const other = await start({ 'orca linear team': (args) => (args.includes('all') ? odd : linearTeams([])), 'orca linear project': linearProjects([]) })
  assert.deepEqual(workspacesOf(await other.worker.request('linear.choices', { workspaceId: '' })), [{ id: 'ws-4', name: 'Initech' }])
  const withTeam = await start({
    'orca linear team': linearTeamCommands({ list: linearTeams([{ key: 'ENG', name: 'Engineering' }]), states: linearTeamStates('ENG', []), labels: linearTeamLabels('ENG', []) })
  })
  const answer = await withTeam.worker.request('linear.choices', { workspaceId: 'ws-1', team: 'ENG' })
  assert.equal(workspacesOf(answer), undefined)
  assert.equal(
    withTeam.calls.some((call) => call.args.includes('all')),
    false
  )
})

test("when the teams of every workspace can't be read, linear.choices still answers the workspace's teams and projects, naming no workspaces", async () => {
  const teams = (args: string[]) => {
    if (args.includes('all')) throw new CliError('orca failed: Orca is not running.')
    return linearTeams([{ key: 'ENG', name: 'Engineering' }])
  }
  const { worker } = await start({ 'orca linear team': teams, 'orca linear project': linearProjects([{ id: 'pr-1', name: 'Dark mode' }]) })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), {
    kind: 'ready',
    teams: [{ key: 'ENG', name: 'Engineering' }],
    projects: [{ id: 'pr-1', name: 'Dark mode' }]
  })
  assert.deepEqual(worker.logs, [])
})

test('linear.choices says when Orca stopped reading the Linear projects before the end, as it does at its own deadline', async () => {
  const teams = linearTeams([{ key: 'ENG', name: 'Engineering' }])
  const { worker } = await start({ 'orca linear team': teams, 'orca linear project': linearProjects([{ id: 'pr-1', name: 'Dark mode' }], true) })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), {
    kind: 'ready',
    teams: [{ key: 'ENG', name: 'Engineering' }],
    projects: [{ id: 'pr-1', name: 'Dark mode' }],
    projectsTruncated: true,
    workspaces: [{ id: 'ws-1', name: 'Acme' }]
  })
})

test('linear.choices answers no teams, projects or workspaces when Orca lists none, as it does without a Linear connection, and drops teams and projects without a key, id or name', async () => {
  const { worker } = await start({ 'orca linear team': linearTeams([]), 'orca linear project': linearProjects([]) })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), { kind: 'ready', teams: [], projects: [], workspaces: [] })
  const odd = wrap({ teams: [{ id: 'tm-1', key: 'ENG', name: '' }, { id: 'tm-2', name: 'Ops' }, 'x', { id: 'tm-3', key: 'OPS', name: 'Operations' }], meta: {} })
  const oddProjects = wrap({ projects: [{ id: 'pr-1', name: '' }, { name: 'Nameless id' }, 7, { id: 'pr-3', name: 'Billing' }], truncated: false, meta: {} })
  const { worker: other } = await start({ 'orca linear team': odd, 'orca linear project': oddProjects })
  assert.deepEqual(await other.request('linear.choices', { workspaceId: '' }), {
    kind: 'ready',
    teams: [{ key: 'OPS', name: 'Operations' }],
    projects: [{ id: 'pr-3', name: 'Billing' }],
    workspaces: []
  })
})

test("linear.choices answers Orca's message when the Linear projects can't be read, and gives Orca longer than its own 20 s deadline for them", async () => {
  const teams = linearTeams([{ key: 'ENG', name: 'Engineering' }])
  const { worker, calls } = await start({ 'orca linear team': teams, 'orca linear project': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), { kind: 'error', message: 'orca failed: Orca is not running.' })
  const unreadable = await start({ 'orca linear team': teams, 'orca linear project': wrap({ nothing: true }) })
  assert.equal((await unreadable.worker.request('linear.choices', { workspaceId: '' })).kind, 'error')
  const projectList = calls.find((call) => call.args[1] === 'project')
  assert.ok(projectList?.timeoutMs !== undefined && projectList.timeoutMs > 20_000)
})

/** `orca linear team states|labels --json` of the invented team `team` in the Acme workspace, with
 *  `list` holding `entries`, each with what Orca also sends and Kickoff doesn't read. */
const linearTeamAnswer = (team: string, list: 'states' | 'labels', entries: Record<string, unknown>[]) =>
  wrap({
    team: { id: 'tm-0', name: 'Engineering', key: team, workspace: { id: 'ws-1', name: 'Acme' } },
    [list]: entries,
    meta: { workspaceId: 'ws-1', returned: entries.length }
  })
const linearTeamStates = (team: string, states: { name: string; type: string }[]) =>
  linearTeamAnswer(team, 'states', states.map((state, index) => ({ id: `st-${index}`, ...state, color: '#888888', position: index })))
const linearTeamLabels = (team: string, labels: string[]) =>
  linearTeamAnswer(team, 'labels', labels.map((name, index) => ({ id: `lb-${index}`, name, color: '#888888' })))

/** Answers `orca linear team list|states|labels` with `answers` by subcommand. */
const linearTeamCommands =
  (answers: { list?: string; states?: string | Error; labels?: string | Error }) =>
  (args: string[]): string => {
    const answer = answers[args[2] as 'list' | 'states' | 'labels']
    if (answer === undefined) throw new CliError(`unexpected call: orca ${args.join(' ')}`)
    if (answer instanceof Error) throw answer
    return answer
  }

test("linear.choices with a team also answers the names of the team's states and labels, passing the team and a chosen workspace", async () => {
  const { worker, calls } = await start({
    'orca linear team': linearTeamCommands({
      list: linearTeams([{ key: 'ENG', name: 'Engineering' }]),
      states: linearTeamStates('ENG', [
        { name: 'Backlog', type: 'backlog' },
        { name: 'In Progress', type: 'started' },
        { name: '', type: 'started' },
        { name: 'Done', type: 'completed' }
      ]),
      labels: linearTeamLabels('ENG', ['Bug', '', 'Feature'])
    })
  })
  const expected = {
    kind: 'ready',
    teams: [{ key: 'ENG', name: 'Engineering' }],
    states: ['Backlog', 'In Progress', 'Done'],
    labels: ['Bug', 'Feature']
  }
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '', team: 'ENG' }), expected)
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: 'ws-2', team: ' ENG ' }), expected)
  const sorted = (args: string[][]) => [...args].sort((a, b) => a.join(' ').localeCompare(b.join(' ')))
  assert.deepEqual(
    sorted(calls.map((call) => call.args)),
    sorted([
      ['linear', 'team', 'list', '--json'],
      ['linear', 'team', 'states', '--team', 'ENG', '--json'],
      ['linear', 'team', 'labels', '--team', 'ENG', '--json'],
      ['linear', 'team', 'list', '--workspace', 'ws-2', '--json'],
      ['linear', 'team', 'states', '--team', 'ENG', '--workspace', 'ws-2', '--json'],
      ['linear', 'team', 'labels', '--team', 'ENG', '--workspace', 'ws-2', '--json']
    ])
  )
})

test("linear.choices with a blank team reads the teams, the workspaces and the Linear projects alone, and a team whose states or labels can't be read answers Orca's message", async () => {
  const list = linearTeams([{ key: 'ENG', name: 'Engineering' }])
  const { worker, calls } = await start({ 'orca linear team': linearTeamCommands({ list }), 'orca linear project': linearProjects([]) })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '', team: ' ' }), {
    kind: 'ready',
    teams: [{ key: 'ENG', name: 'Engineering' }],
    projects: [],
    workspaces: [{ id: 'ws-1', name: 'Acme' }]
  })
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['linear', 'team', 'list', '--json'],
      ['linear', 'team', 'list', '--workspace', 'all', '--json'],
      ['linear', 'project', 'list', '--json']
    ]
  )
  const unknown = new CliError('No connected Linear team matched OPS.', false, 'linear_team_required')
  const states = await start({ 'orca linear team': linearTeamCommands({ list, states: unknown, labels: linearTeamLabels('OPS', []) }) })
  assert.deepEqual(await states.worker.request('linear.choices', { workspaceId: '', team: 'OPS' }), { kind: 'error', message: 'No connected Linear team matched OPS.' })
  const labels = await start({ 'orca linear team': linearTeamCommands({ list, states: linearTeamStates('ENG', []), labels: wrap({ nothing: true }) }) })
  assert.equal((await labels.worker.request('linear.choices', { workspaceId: '', team: 'ENG' })).kind, 'error')
})

test('linear.choices answers a failure, or output it cannot read, as data', async () => {
  const { worker } = await start({ 'orca linear team': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await worker.request('linear.choices', { workspaceId: '' }), { kind: 'error', message: 'orca failed: Orca is not running.' })
  const { worker: other } = await start({ 'orca linear team': wrap({ nothing: true }) })
  const answer = await other.request('linear.choices', { workspaceId: '' })
  assert.equal(answer.kind, 'error')
})

const eng12: Task = {
  tracker: 'linear',
  key: 'ENG-12',
  title: 'Add dark mode to settings',
  url: 'https://linear.app/acme/issue/ENG-12/add-dark-mode-to-settings',
  description: 'Users want a **dark** theme.',
  status: 'Todo',
  statusCategory: 'todo',
  assignees: ['Ana Example'],
  labels: ['Feature']
}

test('Start on Linear links the worktree with --reference <issue URL>, names it after the identifier and fills the branch template with the fallback branch type', async () => {
  const storage = linearSettings({
    branchTemplate: '{{branch_type}}/{{task_key}}-{{task_slug}}',
    branchTypes: [{ issueType: 'Feature', branchType: 'feat' }],
    branchTypeFallback: 'task',
    templates: [{ id: 'default', name: 'Default', text: '{{tracker}} {{task_key}} {{task_status}}: {{task_description}}' }]
  })
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: eng12, templateId: 'default' }), { ok: true, underWay: true })
  assert.deepEqual(creates(calls)[0].args, [
    'worktree', 'create', '--project', 'github:acme/web', '--name', 'eng-12-add-dark-mode-to', '--branch', 'task/ENG-12-add-dark-mode-to', '--no-parent', '--json',
    '--reference', 'https://linear.app/acme/issue/ENG-12/add-dark-mode-to-settings',
    '--agent', 'claude', '--prompt', 'linear ENG-12 Todo: Users want a **dark** theme.'
  ])
})

test("a Linear project's task worktrees are those linked to a Linear issue, with or without linearIdentifier, else named after an identifier", async () => {
  const linked = (id: string, item: Record<string, unknown>) => ({
    id: `r1::/src/${id}`, projectId: 'github:acme/web', displayName: id, isArchived: false, linkedIssue: null,
    linkedItems: [{ type: 'issue', number: 0, url: 'https://linear.app/acme/issue/x', ...item }]
  })
  const worktrees = worktreesWith(
    linked('dark', { provider: 'linear', identifier: 'ENG-12', linearIdentifier: 'eng-12', linearOrganizationUrlKey: 'acme' }),
    linked('login', { provider: 'linear', identifier: 'eng-13' }),
    linked('jira-linked', { provider: 'jira', identifier: 'ENG-15', jiraIdentifier: 'ENG-15' }),
    { id: 'r1::/src/eng-14', projectId: 'github:acme/web', displayName: 'eng-14-fix-the-login', isArchived: false, linkedIssue: null, linkedItems: [] }
  )
  const { worker } = await start(
    { ...ORCA_OK, 'orca worktree list': worktrees, 'orca linear list-issues': linearPage([linearIssue('ENG-12')]) },
    { storage: linearSettings() }
  )
  const expected = {
    'ENG-12': { worktreeId: 'r1::/src/dark', name: 'dark', agent: null, setup: 'worktree:r1::/src/dark' },
    'ENG-13': { worktreeId: 'r1::/src/login', name: 'login', agent: null, setup: 'worktree:r1::/src/login' },
    'ENG-14': { worktreeId: 'r1::/src/eng-14', name: 'eng-14-fix-the-login', agent: null, setup: 'worktree:r1::/src/eng-14' }
  }
  assert.deepEqual(await worker.request('worktrees.load', { projectId: 'github:acme/web' }), { kind: 'ready', worktrees: expected })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.worktrees, expected)
})

test('a Start of a Linear task already linked in Orca creates nothing, and Run here launches the agent for a Linear task', async () => {
  const linkedEng12 = {
    id: 'r1::/src/dark', projectId: 'github:acme/web', displayName: 'dark', isArchived: false, linkedIssue: null,
    linkedItems: [{ provider: 'linear', type: 'issue', number: 0, identifier: 'ENG-12', linearIdentifier: 'ENG-12', url: eng12.url }]
  }
  const started = await start({ ...ORCA_OK, 'orca worktree list': worktreesWith(linkedEng12) }, { storage: linearSettings() })
  assert.deepEqual(await started.worker.request('task.start', { projectId: 'github:acme/web', task: eng12, templateId: 'default' }), { ok: true, underWay: false })
  assert.deepEqual(creates(started.calls), [])

  const here = await start({ ...ORCA_OK, 'orca agent launch': wrap({ outcome: { kind: 'terminal' } }) }, { storage: linearSettings() })
  assert.deepEqual(await here.worker.request('task.runHere', { projectId: 'github:acme/web', task: eng12, templateId: 'default', taskWorktreeId: null }), { ok: true })
  const launch = here.calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'launch')
  assert.deepEqual(launch?.args, [
    'agent', 'launch', '--agent', 'claude', '--worktree', 'id:r1::/src/web', '--prompt', `Complete ENG-12: ${eng12.url}`, '--json'
  ])
})

const web12: Task = {
  tracker: 'jira',
  key: 'WEB-12',
  title: 'Añadir modo oscuro a ajustes',
  url: 'https://example.atlassian.net/browse/WEB-12',
  description: '',
  status: 'Por hacer',
  statusCategory: 'todo',
  assignees: [],
  labels: []
}

test('Start on Jira links the worktree with --reference <task URL>, never --issue', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: jiraSettings() })
  assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: web12, templateId: 'default' }), { ok: true, underWay: true })
  assert.deepEqual(creates(calls)[0].args, [
    'worktree', 'create', '--project', 'github:acme/web', '--name', 'web-12-anadir-modo-oscuro-a', '--no-parent', '--json',
    '--reference', 'https://example.atlassian.net/browse/WEB-12',
    '--agent', 'claude', '--prompt', 'Complete WEB-12: https://example.atlassian.net/browse/WEB-12'
  ])
})

/** Settings of the web project on Jira (twg) with the branch template of a team convention. */
const branchConvention = (project: Record<string, unknown> = {}) => ({
  settings: {
    version: 1,
    projects: {
      'github:acme/web': {
        provider: 'jira-twg',
        providers: { 'jira-twg': { site: '', profile: '' } },
        branchTemplate: '{{branch_type}}/{{task_key}}__{{task_slug}}--AB',
        branchTypes: [{ issueType: 'Bug', branchType: 'bugfix' }],
        branchTypeFallback: 'feature',
        ...project
      }
    }
  }
})

const taggedWeb12 = (issueType?: string): Task => ({ ...web12, title: '[FE] | [Mobile][Widgets] Add dark mode', ...(issueType ? { issueType } : {}) })

/** The value that follows `flag` in a create's arguments, or undefined. */
const flagValue = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)

test('with an empty branch template, a Start passes no --branch', async () => {
  for (const storage of [jiraSettings(), branchConvention({ branchTemplate: '' })]) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
    await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' })
    assert.ok(!creates(calls)[0].args.includes('--branch'))
  }
})

test('a Start passes the filled-in branch template as --branch, with the branch type of the issue type, and keeps the worktree name', async () => {
  for (const [issueType, branch] of [['Bug', 'bugfix/WEB-12__add-dark-mode--AB'], ['Story', 'feature/WEB-12__add-dark-mode--AB'], [undefined, 'feature/WEB-12__add-dark-mode--AB']] as const) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: branchConvention() })
    assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12(issueType), templateId: 'default' }), { ok: true, underWay: true })
    const { args } = creates(calls)[0]
    assert.equal(flagValue(args, '--branch'), branch)
    assert.equal(flagValue(args, '--name'), 'web-12-add-dark-mode')
  }
})

test('a GitHub issue fills {{task_key}} without # and gets the fallback branch type', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: branchConvention({ provider: 'github' }) })
  await worker.request('task.start', startWeb42)
  assert.equal(flagValue(creates(calls)[0].args, '--branch'), 'feature/42__add-dark-mode--AB')
})

test('the worktree name uses the title exclusion pattern without a branch template too', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: jiraSettings() })
  await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12(), templateId: 'default' })
  assert.equal(flagValue(creates(calls)[0].args, '--name'), 'web-12-add-dark-mode')
})

test('a Start whose filled-in branch git would refuse fails with a message and creates nothing', async () => {
  const storage = branchConvention({ branchTypes: [{ issueType: 'Bug', branchType: 'bug fix' }] })
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' }), {
    ok: false,
    message:
      'The branch for WEB-12, "bug fix/WEB-12__add-dark-mode--AB", has a space or a control character, which git can\'t hold in a branch name. Change the branch template or the branch types in Project settings.'
  })
  assert.equal(creates(calls).length, 0)
})

test('{{branch}} in a prompt gives the filled-in branch with a branch template, and the worktree name without one', async () => {
  const template = { templates: [{ id: 'default', name: 'Default', text: 'Work on {{branch}}' }] }
  for (const [storage, prompt] of [
    [branchConvention(template), 'Work on bugfix/WEB-12__add-dark-mode--AB'],
    [branchConvention({ ...template, branchTemplate: '' }), 'Work on web-12-add-dark-mode']
  ] as const) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
    await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' })
    assert.equal(flagValue(creates(calls)[0].args, '--prompt'), prompt)
  }
})

/** Settings of the web project on Jira (twg) with `project` added, and the global branch settings
 *  that every project of a team uses. */
const globalTeamBranch = (project: Record<string, unknown> = {}) => ({
  settings: {
    version: 1,
    projects: { 'github:acme/web': { provider: 'jira-twg', providers: { 'jira-twg': { site: '', profile: '' } }, ...project } },
    global: {
      branch: { branchTemplate: 'team/{{branch_type}}/{{task_key}}', branchTypes: [{ issueType: 'Bug', branchType: 'fix' }], branchTypeFallback: 'feat', titleExclusion: '' }
    }
  }
})

test('a Start in a project with none of its own branch settings uses the global ones: the branch, the worktree name and {{branch}}', async () => {
  const template = { templates: [{ id: 'default', name: 'Default', text: 'Work on {{branch}}' }] }
  for (const storage of [globalTeamBranch(template), globalTeamBranch({ ...template, branchTemplate: 'mine/{{task_key}}', branchSettingsUsed: 'global' })]) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
    assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' }), { ok: true, underWay: true })
    const { args } = creates(calls)[0]
    assert.equal(flagValue(args, '--branch'), 'team/fix/WEB-12')
    // The global title exclusion pattern removes nothing.
    assert.equal(flagValue(args, '--name'), 'web-12-fe-mobile-widgets-add')
    assert.equal(flagValue(args, '--prompt'), 'Work on team/fix/WEB-12')
  }
})

test('a Start in a project with its own branch settings, or marked as using its own, ignores the global ones', async () => {
  for (const [storage, branch] of [
    [globalTeamBranch({ branchTemplate: '' }), undefined],
    [globalTeamBranch({ branchTemplate: 'mine/{{task_key}}' }), 'mine/WEB-12'],
    [globalTeamBranch({ branchSettingsUsed: 'own' }), undefined]
  ] as const) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
    await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' })
    const { args } = creates(calls)[0]
    assert.equal(flagValue(args, '--branch'), branch)
    assert.equal(flagValue(args, '--name'), 'web-12-add-dark-mode')
  }
})

test('a Start refuses a branch the global branch settings fill in that git would refuse', async () => {
  const storage = globalTeamBranch()
  storage.settings.global.branch.branchTypes = [{ issueType: 'Bug', branchType: 'a b' }]
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  const answer = await worker.request('task.start', { projectId: 'github:acme/web', task: taggedWeb12('Bug'), templateId: 'default' })
  assert.equal(answer.ok, false)
  assert.match(answer.ok ? '' : answer.message, /^The branch for WEB-12, "team\/a b\/WEB-12", has a space/)
  assert.equal(creates(calls).length, 0)
})

test("a Start of a Jira task already linked in Orca doesn't run worktree create", async () => {
  const linked = {
    id: 'r1::/src/dark', projectId: 'github:acme/web', displayName: 'dark-mode', isArchived: false, linkedIssue: null,
    linkedItems: [{ provider: 'jira', type: 'issue', jiraIdentifier: 'WEB-12', url: 'https://example.atlassian.net/browse/WEB-12' }]
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree list': worktreesWith(linked) }, { storage: jiraSettings() })
  assert.deepEqual(await worker.request('task.start', { projectId: 'github:acme/web', task: web12, templateId: 'default' }), { ok: true, underWay: false })
  assert.equal(creates(calls).length, 0)
})

test('worktrees.load answers the task worktrees of a project', async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree list': worktreesWith(started42) })
  assert.deepEqual(await worker.request('worktrees.load', { projectId: 'github:acme/web' }), {
    kind: 'ready',
    worktrees: { '#42': { worktreeId: 'r1::/src/web-42', name: 'issue-42-add-dark-mode', agent: null, setup: 'worktree:r1::/src/web-42' } }
  })
})

test('worktrees.load answers an error as data when Orca fails', async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree list': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await worker.request('worktrees.load', { projectId: 'github:acme/web' }), {
    kind: 'error',
    message: 'orca failed: Orca is not running.'
  })
})

test("Start creates a linked worktree with Orca's default agent and the filled-in prompt", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  const [create] = creates(calls)
  assert.deepEqual(create.args, [
    'worktree', 'create', '--project', 'github:acme/web', '--name', 'issue-42-add-dark-mode', '--no-parent', '--json',
    '--issue', '42', '--agent', 'claude', '--prompt', 'Complete #42: https://github.com/acme/web/issues/42'
  ])
  // The request doesn't wait for the create, so its limit is Orca's, not the panel's.
  assert.equal(create.timeoutMs, 600_000)
})

test("Start uses the template's text and agent choice, and a template without one launches Orca's default agent", async () => {
  const storage = (agent?: { agent: string }) => ({
    settings: {
      version: 1,
      projects: { 'github:acme/web': { providers: {}, templates: [{ id: 'default', name: 'Default', text: 'Fix {{ task_title }} in {{repo}}', ...(agent ? { agent } : {}) }] } }
    }
  })
  const codex = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: storage({ agent: 'codex' }) })
  await codex.worker.request('task.start', startWeb42)
  assert.deepEqual(creates(codex.calls)[0].args.slice(-4), ['--agent', 'codex', '--prompt', 'Fix Add dark mode in acme/web'])

  for (const agent of [undefined, { agent: 'orca-default' }]) {
    const orcaDefault = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: storage(agent) })
    assert.deepEqual(await orcaDefault.worker.request('task.start', startWeb42), { ok: true, underWay: true })
    assert.deepEqual(creates(orcaDefault.calls)[0].args.slice(-4), ['--agent', 'claude', '--prompt', 'Fix Add dark mode in acme/web'])
  }
})

test('Start launches the agent stored for the project before templates had one, and Orca\'s default agent for the old "none"', async () => {
  const storage = (agent: string) => ({
    settings: { version: 1, projects: { 'github:acme/web': { providers: {}, agent, template: 'Fix {{ task_title }} in {{repo}}' } } }
  })
  for (const [stored, launched] of [['codex', 'codex'], ['none', 'claude'], ['orca-default', 'claude']]) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: storage(stored) })
    await worker.request('task.start', startWeb42)
    assert.deepEqual(creates(calls)[0].args.slice(-4), ['--agent', launched, '--prompt', 'Fix Add dark mode in acme/web'])
  }
})

test("Start launches the card's agent choice, else the chosen template's, else Orca's default agent", async () => {
  const storage: Record<string, JsonValue> = {
    settings: {
      version: 1,
      projects: {
        'github:acme/web': {
          providers: {},
          templates: [
            { id: 't-impl', name: 'Implement', text: 'a', agent: { agent: 'codex' } },
            { id: 't-triage', name: 'Triage', text: 'b', agent: { agent: 'gemini' } },
            { id: 't-plain', name: 'Plain', text: 'c' }
          ],
          defaultTemplateId: 't-impl'
        }
      }
    }
  }
  const cases = [
    { templateId: 't-triage', agent: undefined, launched: 'gemini' },
    { templateId: 't-plain', agent: undefined, launched: 'claude' },
    { templateId: 't-triage', agent: { agent: 'codex' }, launched: 'codex' },
    { templateId: 't-triage', agent: { agent: 'orca-default' }, launched: 'claude' }
  ]
  for (const { templateId, agent, launched } of cases) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
    assert.deepEqual(await worker.request('task.start', { ...startWeb42, templateId, ...(agent ? { agent } : {}) }), { ok: true, underWay: true })
    assert.equal(flagValue(creates(calls)[0].args, '--agent'), launched, `${templateId} ${JSON.stringify(agent)}`)
    assert.deepEqual(worker.host.data().storage, storage)
  }
})

const twoTemplates = {
  settings: {
    version: 1,
    projects: {
      'github:acme/web': {
        providers: {},
        templates: [
          { id: 't-impl', name: 'Implement', text: '/acme-skills:tdd {{task_url}}' },
          { id: 't-triage', name: 'Triage', text: 'Triage {{task_key}}' }
        ],
        defaultTemplateId: 't-impl'
      }
    }
  }
}

test("Start fills {{jira_project}} with the project's Jira project key, or with nothing without one", async () => {
  for (const [jiraProjectKey, prompt] of [['WEB', 'Fix #42 in WEB'], [undefined, 'Fix #42 in ']] as const) {
    const project = { providers: {}, template: 'Fix {{task_key}} in {{jira_project}}', ...(jiraProjectKey ? { jiraProjectKey } : {}) }
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: { settings: { version: 1, projects: { 'github:acme/web': project } } } })
    await worker.request('task.start', startWeb42)
    assert.deepEqual(creates(calls)[0].args.slice(-2), ['--prompt', prompt])
  }
})

test("Start fills {{linear_team}} with the project's Linear team key, or with nothing without one", async () => {
  for (const [linearTeamKey, prompt] of [['ENG', 'Fix #42 for ENG'], [undefined, 'Fix #42 for ']] as const) {
    const project = { providers: {}, template: 'Fix {{task_key}} for {{linear_team}}', jiraProjectKey: 'WEB', ...(linearTeamKey ? { linearTeamKey } : {}) }
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: { settings: { version: 1, projects: { 'github:acme/web': project } } } })
    await worker.request('task.start', startWeb42)
    assert.deepEqual(creates(calls)[0].args.slice(-2), ['--prompt', prompt])
  }
})

test('Start fills the prompt from the template it is given, not the default one', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: twoTemplates })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, templateId: 't-triage' }), { ok: true, underWay: true })
  assert.deepEqual(creates(calls)[0].args.slice(-2), ['--prompt', 'Triage #42'])
})

test("Start finds the chosen template among the global ones too, in a project with none of its own", async () => {
  const storage = {
    settings: {
      version: 1,
      projects: { 'github:acme/web': { providers: {} } },
      global: { templates: [{ id: 't-review', name: 'Review', text: 'Review {{task_key}} in {{repo}}' }] }
    }
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, templateId: 't-review' }), { ok: true, underWay: true })
  assert.deepEqual(creates(calls)[0].args.slice(-2), ['--prompt', 'Review #42 in acme/web'])
})

test('a Start of the initial template fails once a global template exists, since the project no longer lists it', async () => {
  const storage = {
    settings: { version: 1, projects: {}, global: { templates: [{ id: 't-review', name: 'Review', text: '' }] } }
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: false, message: 'The prompt template you chose no longer exists — pick another one.' })
  assert.equal(creates(calls).length, 0)
})

test('a Start whose template no longer exists fails with a message and creates nothing', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: twoTemplates })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, templateId: 'default' }), {
    ok: false,
    message: 'The prompt template you chose no longer exists — pick another one.'
  })
  assert.equal(creates(calls).length, 0)
  assert.deepEqual(worker.posts, [])
})

test('Start of a project Orca no longer has fails in its answer, without creating anything', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED })
  assert.deepEqual(await worker.request('task.start', { projectId: 'repo:gone', task: issue42, templateId: 'default' }), {
    ok: false,
    message: 'Orca has no project "repo:gone".'
  })
  assert.equal(creates(calls).length, 0)
  assert.deepEqual(worker.posts, [])
})

const agentChecks = (calls: Call[]) => calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'installed').map((call) => call.args)

/** The web project with the initial template, `agent` its agent choice. */
const withAgent = (agent: string) => ({
  settings: { version: 1, projects: { 'github:acme/web': { providers: {}, templates: [{ id: 'default', name: 'Default', text: 'Complete {{task_key}}: {{task_url}}', agent: { agent } }] } } }
})

/** Claude, Codex and Gemini, Claude marked default, as `installedAgents()` lists them. */
const THREE_AGENTS = {
  kind: 'ready',
  agents: [
    { id: 'claude', name: 'Claude', default: true },
    { id: 'codex', name: 'Codex', default: false },
    { id: 'gemini', name: 'Gemini', default: false }
  ]
} as const

test("agents.load answers the agents of the selected worktree's project host setup, read once on it by its id", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree list': twoSetups(), 'orca worktree ps': psSelecting('r2::/src/notes'), 'orca agent installed': installedAgents('codex') })
  assert.deepEqual(await worker.request('agents.load', {}), {
    kind: 'ready',
    selected: 'setup-notes',
    setups: {
      'setup-notes': {
        kind: 'ready',
        agents: [
          { id: 'claude', name: 'Claude', default: false },
          { id: 'codex', name: 'Codex', default: true },
          { id: 'gemini', name: 'Gemini', default: false }
        ]
      }
    }
  })
  assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', 'id:r2::/src/notes', '--json']])
})

const inWsl42 = { id: 'r9::/wsl/web-42', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-wsl', displayName: 'issue-42', isArchived: false, linkedIssue: 42 }

test("agents.load reads the agents of each setup the active project's task worktrees are in once, and those of the selected worktree's", async () => {
  const inWsl7 = { id: 'r9::/wsl/web-7', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-wsl', displayName: 'issue-7', isArchived: false, linkedIssue: 7 }
  const inWindows8 = { id: 'r1::/src/web-8', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-win', displayName: 'issue-8', isArchived: false, linkedIssue: 8 }
  const { worker, calls } = await start({
    ...ORCA_OK,
    'orca worktree list': twoSetups(inWsl42, inWsl7, inWindows8),
    'orca worktree ps': psSelecting('r1::/src/web'),
    'orca agent installed': agentsBySetup
  })
  assert.deepEqual(await worker.request('agents.load', {}), {
    kind: 'ready',
    selected: 'setup-win',
    setups: { 'setup-win': THREE_AGENTS, 'setup-wsl': { kind: 'ready', agents: [] } }
  })
  assert.deepEqual(agentChecks(calls), [
    ['agent', 'installed', '--worktree', 'id:r1::/src/web', '--json'],
    ['agent', 'installed', '--worktree', 'id:r9::/wsl/web-42', '--json']
  ])
})

test("agents.load answers a setup whose agents can't be read as that setup's failure, keeping the others", async () => {
  const { worker } = await start({
    ...ORCA_OK,
    'orca worktree list': twoSetups(inWsl42),
    'orca worktree ps': psSelecting('r1::/src/web'),
    'orca agent installed': (args) => (args.includes('id:r9::/wsl/web-42') ? 'Unknown command: agent installed' : installedAgents())
  })
  assert.deepEqual(await worker.request('agents.load', {}), {
    kind: 'ready',
    selected: 'setup-win',
    setups: { 'setup-win': THREE_AGENTS, 'setup-wsl': { kind: 'error', message: "orca returned output Kickoff couldn't read. Update orca and try again." } }
  })
})

test('with no worktree selected in Orca, agents.load answers an error that says so and reads no agents', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith(null) })
  assert.deepEqual(await worker.request('agents.load', {}), {
    kind: 'error',
    message: "No worktree is selected in Orca, so Kickoff can't read the agents Orca can start there."
  })
  assert.deepEqual(agentChecks(calls), [])
})

test("agents.load answers a failure as data: a setup's failed command, or an older Orca without it, and Orca not answering", async () => {
  const failed = await start({ ...ORCA_OK, 'orca agent installed': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await failed.worker.request('agents.load', {}), {
    kind: 'ready',
    selected: 'worktree:r1::/src/web',
    setups: { 'worktree:r1::/src/web': { kind: 'error', message: 'orca failed: Orca is not running.' } }
  })
  const older = await start({ ...ORCA_OK, 'orca agent installed': 'Unknown command: agent installed' })
  assert.deepEqual(await older.worker.request('agents.load', {}), {
    kind: 'ready',
    selected: 'worktree:r1::/src/web',
    setups: { 'worktree:r1::/src/web': { kind: 'error', message: "orca returned output Kickoff couldn't read. Update orca and try again." } }
  })
  const noOrca = await start({ ...ORCA_OK, 'orca worktree list': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await noOrca.worker.request('agents.load', {}), { kind: 'error', message: 'orca failed: Orca is not running.' })
})

const effort = (value: string, label: string) => ({ value, label })
const LOW = effort('low', 'Low')
const MEDIUM = effort('medium', 'Medium')
const HIGH = effort('high', 'High')

/** `orca agent models --json` answering `models`, as Orca 1.4.304 does (docs/reference.md). */
const agentModels = (agent: string, models: object[]) =>
  wrap({ agent, origin: 'probe', models, fastModeSupport: 'none', fetchedAt: 1765400000000, listingNamesConfiguredModel: false, modelsDifferByWorkspace: true })

/** A Claude-like catalog, with invented ids next to Orca's public ones: a current model, an older
 *  one without Extra high, a model with no efforts, and an alias. */
const CLAUDE_MODELS = agentModels('claude', [
  {
    id: 'claude-opus-5-5',
    resolvedModel: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'The strongest model.',
    isDefault: false,
    efforts: [LOW, MEDIUM, HIGH, effort('xhigh', 'Extra high'), effort('max', 'Max')],
    defaultEffort: 'high',
    declaredDefaultEffort: null
  },
  { id: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5', label: 'Sonnet 5.5', description: '', isDefault: true, efforts: [LOW, MEDIUM, HIGH] },
  { id: 'claude-haiku-5-5', resolvedModel: 'claude-haiku-5-5', label: 'Haiku 5.5', description: '', isDefault: false, efforts: [] },
  { id: 'opus', resolvedModel: 'claude-opus-5-5', label: 'Opus', description: 'Alias.', isDefault: false, efforts: [LOW, HIGH] }
])

/** An OpenCode-like catalog: `provider/model` ids, every model with a `default` effort, one without
 *  a label, and one whose efforts Orca doesn't know. */
const OPENCODE_MODELS = agentModels('opencode', [
  { id: 'opencode/example-free', label: 'Example Free', isDefault: false, efforts: [effort('default', 'Default'), HIGH, effort('minimal', 'Minimal')] },
  { id: 'opencode/example-pro', isDefault: false, efforts: [effort('default', 'Default')] },
  { id: 'acme/example-new', label: 'Example New', isDefault: false, efforts: [effort('default', 'Default'), HIGH], effortsKnown: false }
])

const modelChecks = (calls: Call[]) => calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'models').map((call) => call.args)

test("models.load answers a Claude-like catalog's models in Orca's order, with their labels and efforts", async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca agent models': CLAUDE_MODELS })
  assert.deepEqual(await worker.request('models.load', { agent: 'claude', setup: 'worktree:r1::/src/web' }), {
    kind: 'ready',
    models: [
      { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: [LOW, MEDIUM, HIGH, effort('xhigh', 'Extra high'), effort('max', 'Max')] },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [LOW, MEDIUM, HIGH] },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: [] },
      { id: 'opus', label: 'Opus', efforts: [LOW, HIGH] }
    ]
  })
})

test("models.load drops OpenCode's literal default effort, names a model without a label by its id, and gives a model with unknown efforts none", async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca agent models': OPENCODE_MODELS })
  assert.deepEqual(await worker.request('models.load', { agent: 'opencode', setup: 'worktree:r1::/src/web' }), {
    kind: 'ready',
    models: [
      { id: 'opencode/example-free', label: 'Example Free', efforts: [HIGH, effort('minimal', 'Minimal')] },
      { id: 'opencode/example-pro', label: 'opencode/example-pro', efforts: [] },
      { id: 'acme/example-new', label: 'Example New', efforts: [] }
    ]
  })
})

test('models.load reads the agent on a worktree of the setup asked for, by its id', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree list': twoSetups(inWsl42), 'orca agent models': CLAUDE_MODELS })
  assert.equal((await worker.request('models.load', { agent: 'claude', setup: 'setup-wsl' })).kind, 'ready')
  assert.equal((await worker.request('models.load', { agent: 'codex', setup: 'setup-notes' })).kind, 'ready')
  assert.deepEqual(modelChecks(calls), [
    ['agent', 'models', '--agent', 'claude', '--worktree', 'id:r9::/wsl/web', '--json'],
    ['agent', 'models', '--agent', 'codex', '--worktree', 'id:r2::/src/notes', '--json']
  ])
})

test('models.load answers none for an agent that takes no model and for an Orca without the command', async () => {
  const unsupported = new CliError('orca failed: Agent opencode2 does not support --model at launch.', false, 'capability_unsupported')
  const older = new CliError('orca failed: Unknown command: agent models', false, 'invalid_argument')
  for (const failure of [unsupported, older]) {
    const { worker } = await start({ ...ORCA_OK, 'orca agent models': failure })
    assert.deepEqual(await worker.request('models.load', { agent: 'opencode2', setup: 'worktree:r1::/src/web' }), { kind: 'none' })
  }
})

test("models.load answers other failures as an error with Orca's message, and a setup Orca lists no worktree of", async () => {
  const cases = [
    { answer: new CliError('orca failed: Agent gemini is disabled on this host.', false, 'agent_unconfigured'), message: 'orca failed: Agent gemini is disabled on this host.' },
    { answer: new CliError('orca failed: Unknown TUI agent "nope"', false, 'invalid_argument'), message: 'orca failed: Unknown TUI agent "nope"' },
    { answer: new CliError("orca didn't answer in time.", true), message: "orca didn't answer in time." },
    { answer: 'Unknown command', message: "orca returned output Kickoff couldn't read. Update orca and try again." }
  ]
  for (const { answer, message } of cases) {
    const { worker } = await start({ ...ORCA_OK, 'orca agent models': answer })
    assert.deepEqual(await worker.request('models.load', { agent: 'gemini', setup: 'worktree:r1::/src/web' }), { kind: 'error', message })
  }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca agent models': CLAUDE_MODELS })
  assert.deepEqual(await worker.request('models.load', { agent: 'claude', setup: 'setup-gone' }), {
    kind: 'error',
    message: "Orca lists no worktree of this project's setup, so Kickoff can't read the agent's models there."
  })
  assert.deepEqual(modelChecks(calls), [])
  const noOrca = await start({ ...ORCA_OK, 'orca worktree list': new CliError('orca failed: Orca is not running.') })
  assert.deepEqual(await noOrca.worker.request('models.load', { agent: 'claude', setup: 'setup-win' }), { kind: 'error', message: 'orca failed: Orca is not running.' })
})

/** The web project with the initial template, `choice` its agent choice. */
const withChoice = (choice: AgentChoice) => ({
  settings: { version: 1, projects: { 'github:acme/web': { providers: {}, templates: [{ id: 'default', name: 'Default', text: 'Complete {{task_key}}: {{task_url}}', agent: choice } ] } } }
})

/** The arguments of a launch from `--agent` up to the `--worktree` or `--prompt` after it. */
const agentFlags = (args: string[]) => {
  const from = args.indexOf('--agent')
  const to = args.findIndex((arg, index) => index > from && (arg === '--worktree' || arg === '--prompt'))
  return args.slice(from, to)
}

/** `orca agent installed` listing Claude, marked default, and OpenCode. */
const CLAUDE_AND_OPENCODE = wrap({ agents: [{ id: 'claude', name: 'Claude', default: true }, { id: 'opencode', name: 'OpenCode', default: false }] })

const ORCA_MODELS = { ...ORCA_OK, 'orca worktree create': CREATED, 'orca agent models': CLAUDE_MODELS }

test("a Start passes the model and the effort of the template's agent choice after the agent, reading the models of the setup it creates in", async () => {
  const cases = [
    { choice: { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'low' }, flags: ['--agent', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'low'] },
    { choice: { agent: 'claude', model: 'claude-opus-5-5' }, flags: ['--agent', 'claude', '--model', 'claude-opus-5-5'] },
    { choice: { agent: 'claude', model: 'opus', effort: 'high' }, flags: ['--agent', 'claude', '--model', 'opus', '--effort', 'high'] }
  ]
  for (const { choice, flags } of cases) {
    const { worker, calls } = await start(ORCA_MODELS, { storage: withChoice(choice) })
    assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
    assert.deepEqual(agentFlags(creates(calls)[0].args), flags)
    assert.deepEqual(modelChecks(calls), [['agent', 'models', '--agent', 'claude', '--worktree', 'id:r1::/src/web', '--json']])
  }
})

test('a Start of a choice that names no model passes no --model or --effort, and reads no models', async () => {
  for (const choice of [{ agent: 'claude' }, { agent: 'orca-default' }]) {
    const { worker, calls } = await start(ORCA_MODELS, { storage: withChoice(choice) })
    await worker.request('task.start', startWeb42)
    assert.deepEqual(agentFlags(creates(calls)[0].args), ['--agent', 'claude'])
    assert.deepEqual(modelChecks(calls), [])
  }
})

test("a Start and a Run here launch the card's model and effort in place of the template's", async () => {
  const card = { agent: 'claude', model: 'claude-opus-5-5', effort: 'max' }
  const started = await start(ORCA_MODELS, { storage: withChoice({ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'low' }) })
  await started.worker.request('task.start', { ...startWeb42, agent: card })
  assert.deepEqual(agentFlags(creates(started.calls)[0].args), ['--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'max'])

  const here = await start({ ...ORCA_MODELS, 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED }, { storage: shipWith('codex') })
  assert.deepEqual(await here.worker.request('task.runHere', { ...runWeb42, agent: card }), { ok: true })
  assert.deepEqual(agentFlags(launches(here.calls)[0].args), ['--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'max'])
})

test("a Start fails, creating nothing, for a model the agent's models don't list, or an effort the model doesn't", async () => {
  const cases = [
    {
      choice: { agent: 'claude', model: 'claude-opus-4-1', effort: 'high' },
      message: "claude-opus-4-1 isn't available for claude: choose another model on the task's card or in the prompt template."
    },
    {
      choice: { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'max' },
      message: "max isn't available for claude-sonnet-5-5: choose another effort on the task's card or in the prompt template."
    },
    {
      choice: { agent: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
      message: "low isn't available for claude-haiku-5-5: choose another effort on the task's card or in the prompt template."
    }
  ]
  for (const { choice, message } of cases) {
    const { worker, calls } = await start(ORCA_MODELS, { storage: withChoice(choice) })
    assert.deepEqual(await worker.request('task.start', startWeb42), { ok: false, message })
    assert.equal(creates(calls).length, 0)
  }
})

test("a Start passes the model and the effort to Orca as they are when the models can't be read, or an older Orca can't list them", async () => {
  const failures = [
    new CliError('orca failed: Orca is not running.'),
    new CliError('orca failed: Unknown command: agent models', false, 'invalid_argument'),
    new CliError('orca failed: Agent claude does not support --model at launch.', false, 'capability_unsupported')
  ]
  for (const failure of failures) {
    const { worker, calls } = await start({ ...ORCA_MODELS, 'orca agent models': failure }, { storage: withChoice({ agent: 'claude', model: 'claude-opus-9', effort: 'turbo' }) })
    assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
    assert.deepEqual(agentFlags(creates(calls)[0].args), ['--agent', 'claude', '--model', 'claude-opus-9', '--effort', 'turbo'])
  }
})

test('a Start of OpenCode with a model fails, creating nothing, while a Run here of it launches the model', async () => {
  const answers = { ...ORCA_OK, 'orca agent installed': CLAUDE_AND_OPENCODE, 'orca agent models': OPENCODE_MODELS, 'orca worktree create': CREATED }
  const choice = { agent: 'opencode', model: 'opencode/example-free', effort: 'high' }
  const started = await start(answers, { storage: withChoice(choice) })
  assert.deepEqual(await started.worker.request('task.start', startWeb42), {
    ok: false,
    message: "OpenCode can't take a model when Orca creates the worktree: choose Default, or start the task and then Run here."
  })
  assert.equal(creates(started.calls).length, 0)

  const plain = await start(answers, { storage: withChoice({ agent: 'opencode' }) })
  assert.deepEqual(await plain.worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.deepEqual(agentFlags(creates(plain.calls)[0].args), ['--agent', 'opencode'])

  const here = await start({ ...answers, 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED }, { storage: shipWith('claude') })
  assert.deepEqual(await here.worker.request('task.runHere', { ...runWeb42, agent: choice }), { ok: true })
  assert.deepEqual(agentFlags(launches(here.calls)[0].args), ['--agent', 'opencode', '--model', 'opencode/example-free', '--effort', 'high'])
})

test("a Run here reads the models in the worktree it launches in, fails for a model or an effort they don't list, and passes them as they are when they can't be read", async () => {
  const shipChoice = (agent: Record<string, string>) =>
    shipTemplate({ templates: [{ id: 't-ship', name: 'Ship', text: '/ship-tickets {{task_key}} on {{branch}} in {{repo}}', agent }] })
  const answers = { ...ORCA_OK, 'orca worktree list': worktreesWith(started42), 'orca worktree ps': PS_STARTED, 'orca agent launch': LAUNCHED, 'orca agent models': CLAUDE_MODELS }
  const startedRun = { ...runWeb42, taskWorktreeId: 'r1::/src/web-42' }

  const named = await start(answers, { storage: shipChoice({ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }) })
  assert.deepEqual(await named.worker.request('task.runHere', startedRun), { ok: true })
  assert.deepEqual(agentFlags(launches(named.calls)[0].args), ['--agent', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'medium'])
  assert.deepEqual(modelChecks(named.calls), [['agent', 'models', '--agent', 'claude', '--worktree', 'id:r1::/src/web-42', '--json']])

  const missing = await start(answers, { storage: shipChoice({ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'xhigh' }) })
  assert.deepEqual(await missing.worker.request('task.runHere', startedRun), {
    ok: false,
    message: "xhigh isn't available for claude-sonnet-5-5: choose another effort on the task's card or in the prompt template."
  })
  assert.equal(launches(missing.calls).length, 0)

  const unreadable = await start({ ...answers, 'orca agent models': new CliError('orca failed: Orca is not running.') }, { storage: shipChoice({ agent: 'claude', model: 'claude-opus-9' }) })
  assert.deepEqual(await unreadable.worker.request('task.runHere', startedRun), { ok: true })
  assert.deepEqual(agentFlags(launches(unreadable.calls)[0].args), ['--agent', 'claude', '--model', 'claude-opus-9'])

  const plain = await start(answers, { storage: shipChoice({ agent: 'claude' }) })
  assert.deepEqual(await plain.worker.request('task.runHere', startedRun), { ok: true })
  assert.deepEqual(agentFlags(launches(plain.calls)[0].args), ['--agent', 'claude'])
  assert.deepEqual(modelChecks(plain.calls), [])
})

test("a Start with an agent passes it in place of the template's agent choice, and the template doesn't change", async () => {
  const storage = withAgent('codex')
  const named = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  assert.deepEqual(await named.worker.request('task.start', { ...startWeb42, agent: { agent: 'gemini' } }), { ok: true, underWay: true })
  assert.equal(flagValue(creates(named.calls)[0].args, '--agent'), 'gemini')
  assert.deepEqual(named.worker.host.data().storage, storage)

  const orcaDefault = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  await orcaDefault.worker.request('task.start', { ...startWeb42, agent: { agent: 'orca-default' } })
  assert.equal(flagValue(creates(orcaDefault.calls)[0].args, '--agent'), 'claude')
})

test("a Start with an agent Orca can't start fails with #140's message, creating nothing", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: withAgent('codex') })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, agent: { agent: 'opencode' } }), {
    ok: false,
    message: "opencode isn't available in Orca: choose another agent on the task's card or in the prompt template."
  })
  assert.equal(creates(calls).length, 0)
})

/** The web project set up twice on one host, as a Windows checkout and a WSL clone: `worktree list`
 *  with the main worktree of each setup, the notes project's, and these others. */
const twoSetups = (...extra: object[]) =>
  wrap({
    worktrees: [
      { id: 'r1::/src/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-win', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 'r9::/wsl/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-wsl', displayName: 'web (WSL)', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 'r2::/src/notes', projectId: 'repo:r2', hostId: 'local', projectHostSetupId: 'setup-notes', displayName: 'notes', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      ...extra
    ]
  })

/** `worktree ps` with the worktree `id` selected. */
const psSelecting = (id: string) =>
  wrap({
    worktrees: ['r1::/src/web', 'r9::/wsl/web', 'r2::/src/notes'].map((worktreeId) => ({ worktreeId, isActive: worktreeId === id, branch: 'refs/heads/main', agents: [] }))
  })

/** `orca agent installed` answering `installedAgents` on the Windows setup's worktrees and none on the
 *  WSL setup's, as the two setups of #192 did. */
const agentsBySetup = (args: string[]) =>
  args.some((arg) => arg.startsWith('id:r9::')) ? wrap({ agents: [] }) : installedAgents()

test("a Start creates the worktree in the project host setup of the selected worktree, and checks the agent there", async () => {
  const answers = { ...ORCA_OK, 'orca worktree list': twoSetups(), 'orca agent installed': agentsBySetup, 'orca worktree create': CREATED }
  const wsl = await start({ ...answers, 'orca worktree ps': psSelecting('r9::/wsl/web') })
  assert.deepEqual(await wsl.worker.request('task.start', { ...startWeb42, agent: { agent: 'claude' } }), {
    ok: false,
    message: "Orca can't start any agent where this task launches: install one there, or turn one on in Orca's Settings → Agents."
  })
  assert.deepEqual(agentChecks(wsl.calls), [['agent', 'installed', '--worktree', 'id:r9::/wsl/web', '--json']])
  assert.equal(creates(wsl.calls).length, 0)

  const windows = await start({ ...answers, 'orca worktree ps': psSelecting('r1::/src/web') })
  assert.deepEqual(await windows.worker.request('task.start', { ...startWeb42, agent: { agent: 'claude' } }), { ok: true, underWay: true })
  assert.deepEqual(agentChecks(windows.calls), [['agent', 'installed', '--worktree', 'id:r1::/src/web', '--json']])
  const args = creates(windows.calls)[0].args
  assert.equal(flagValue(args, '--project-host-setup'), 'setup-win')
  assert.ok(!args.includes('--project'))
})

test("with the selected worktree in another project, a Start uses the project's only setup, or launches nothing when it has several", async () => {
  const one = await start({ ...ORCA_OK, 'orca worktree ps': psWith('notes'), 'orca agent installed': installedAgents('gemini'), 'orca worktree create': CREATED })
  assert.deepEqual(await one.worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.deepEqual(agentChecks(one.calls), [['agent', 'installed', '--worktree', 'id:r1::/src/web', '--json']])
  assert.equal(flagValue(creates(one.calls)[0].args, '--agent'), 'gemini')

  const several = await start({
    ...ORCA_OK,
    'orca worktree list': twoSetups(),
    'orca worktree ps': psSelecting('r2::/src/notes'),
    'orca agent installed': agentsBySetup,
    'orca worktree create': CREATED
  })
  assert.deepEqual(await several.worker.request('task.start', startWeb42), {
    ok: false,
    message: "The worktree selected in Orca isn't one of web, which is set up in more than one place. Select a worktree of web to start #42 in its place."
  })
  assert.deepEqual(agentChecks(several.calls), [])
  assert.equal(creates(several.calls).length, 0)
})

test("a Start with an agent Orca can't start fails with a message naming it, creating nothing", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage: withAgent('opencode') })
  assert.deepEqual(await worker.request('task.start', startWeb42), {
    ok: false,
    message: "opencode isn't available in Orca: choose another agent on the task's card or in the prompt template."
  })
  assert.equal(creates(calls).length, 0)
})

test('a Start with "Orca default" fails, creating nothing, when no agent is marked default or the agents can\'t be read', async () => {
  const unmarked = await start({ ...ORCA_OK, 'orca agent installed': installedAgents(null), 'orca worktree create': CREATED })
  assert.deepEqual(await unmarked.worker.request('task.start', startWeb42), { ok: false, message: "Orca has no default agent: choose one on the task's card or in the prompt template." })
  const failed = await start({ ...ORCA_OK, 'orca agent installed': new CliError('orca failed: ssh_host_not_served'), 'orca worktree create': CREATED })
  assert.deepEqual(await failed.worker.request('task.start', startWeb42), {
    ok: false,
    message: "Couldn't read Orca's default agent: choose an agent in the prompt template. orca failed: ssh_host_not_served"
  })
  for (const { calls } of [unmarked, failed]) assert.equal(creates(calls).length, 0)
})

test("a Start with a named agent passes it to Orca as it is when the agents can't be read", async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca agent installed': new CliError('orca failed: Orca is not running.'), 'orca worktree create': CREATED },
    { storage: withAgent('opencode') }
  )
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.equal(flagValue(creates(calls)[0].args, '--agent'), 'opencode')
})

/** Waits until `done` holds, a millisecond at a time. */
async function until(done: () => boolean): Promise<void> {
  for (let tick = 0; tick < 500 && !done(); tick++) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** A command, such as `worktree create`, that answers only when the test calls `finish` or `fail`. */
function slowCreate() {
  const create = { finish: (_stdout: string) => {}, fail: (_error: Error) => {} }
  const answer = () =>
    new Promise<string>((resolve, reject) => {
      create.finish = resolve
      create.fail = reject
    })
  return { create, answer }
}

test('Start answers that it is under way before a slow worktree create ends, then posts the end', async () => {
  const { create, answer } = slowCreate()
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': answer })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.equal(creates(calls).length, 1)
  assert.deepEqual(worker.posts, [])

  create.finish(CREATED)
  await until(() => worker.posts.length > 0)
  assert.deepEqual(worker.posts, [{ event: 'start.ended', payload: { projectId: 'github:acme/web', taskKey: '#42', ok: true } }])
})

test("the task list and starts.load report the project's Starts under way until each create ends", async () => {
  const creates42 = slowCreate()
  const creates7 = slowCreate()
  const { worker, calls } = await start({
    ...ORCA_OK,
    'orca worktree create': (args) => (args.includes('42') ? creates42.answer() : creates7.answer()),
    'gh issue list': GH_ISSUES
  })
  const underWay = async () => {
    const list = await worker.request('tasks.load', {})
    const before = calls.length
    const starts = await worker.request('starts.load', { projectId: 'github:acme/web' })
    // The panel asks it every few seconds, so it runs no command.
    assert.equal(calls.length, before)
    assert.ok(list.kind === 'ready')
    assert.deepEqual(list.starting, starts.starting)
    return [...starts.starting].sort()
  }
  assert.deepEqual(await underWay(), [])
  await worker.request('task.start', startWeb42)
  await worker.request('task.start', { ...startWeb42, task: { ...issue42, key: '#7', url: 'https://github.com/acme/web/issues/7' } })
  assert.deepEqual(await underWay(), ['#42', '#7'])
  assert.deepEqual(await worker.request('starts.load', { projectId: 'repo:r2' }), { starting: [] })

  creates42.create.finish(CREATED)
  await until(() => worker.posts.length === 1)
  assert.deepEqual(await underWay(), ['#7'])
  creates7.create.fail(new CliError('orca failed: Pick a different worktree name'))
  await until(() => worker.posts.length === 2)
  assert.deepEqual(await underWay(), [])
})

test('a second Start, during the checks or the create of the first, answers under way and creates once', async () => {
  const { create, answer } = slowCreate()
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': answer })
  const together = await Promise.all([worker.request('task.start', startWeb42), worker.request('task.start', startWeb42)])
  assert.deepEqual(together, [{ ok: true, underWay: true }, { ok: true, underWay: true }])
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.equal(creates(calls).length, 1)
  create.finish(CREATED)
  await until(() => worker.posts.length > 0)
  assert.equal(worker.posts.length, 1)
})

test("a Start of an already started task doesn't run worktree create", async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree list': worktreesWith(started42), 'orca worktree create': CREATED })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: false })
  assert.equal(creates(calls).length, 0)
  assert.deepEqual(worker.posts, [])
})

/** The `count`th Start end the worker posted, once it has. */
async function nthEnd(worker: { posts: readonly { event: string; payload?: unknown }[] }, count = 1): Promise<StartEnded> {
  await until(() => worker.posts.length >= count)
  const post = worker.posts[count - 1]
  assert.equal(post?.event, 'start.ended')
  return post.payload as StartEnded
}

test('a timed-out create posts a failed end, and the same task waits five minutes before creating again', async () => {
  let clock = 1_000_000
  const timeout = new CliError("orca didn't answer in time.", true)
  const { worker, calls, answer } = await start({ ...ORCA_OK, 'orca worktree create': timeout }, { now: () => clock })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  const ended = await nthEnd(worker)
  assert.equal(ended.taskKey, '#42')
  assert.equal(ended.projectId, 'github:acme/web')
  assert.ok(!ended.ok)
  assert.match(ended.message, /may still be creating/)

  answer({ ...ORCA_OK, 'orca worktree create': CREATED })
  clock += 4 * 60_000
  const waiting = await worker.request('task.start', startWeb42)
  assert.ok(!waiting.ok)
  assert.match(waiting.message, /wait/i)
  assert.equal(creates(calls).length, 1)

  clock += 61_000
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.equal(creates(calls).length, 2)
  assert.deepEqual(await nthEnd(worker, 2), { projectId: 'github:acme/web', taskKey: '#42', ok: true })
})

test('a worktree Orca finished after a timeout counts as started', async () => {
  const timeout = new CliError("orca didn't answer in time.", true)
  const { worker, calls, answer } = await start({ ...ORCA_OK, 'orca worktree create': timeout })
  await worker.request('task.start', startWeb42)
  await nthEnd(worker)
  answer({ ...ORCA_OK, 'orca worktree list': worktreesWith(started42) })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: false })
  assert.equal(creates(calls).length, 1)
})

test('a Start whose end Orca refuses to post still ends: starts.load no longer reports it', async () => {
  const { create, answer } = slowCreate()
  const { worker } = await start({ ...ORCA_OK, 'orca worktree create': answer }, { postThrows: new Error('post refused') })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.deepEqual(await worker.request('starts.load', { projectId: 'github:acme/web' }), { starting: ['#42'] })

  create.finish(CREATED)
  // A rejection nobody handles would fail the test while it waits here.
  await until(() => worker.logs.length > 0)
  assert.deepEqual(await worker.request('starts.load', { projectId: 'github:acme/web' }), { starting: [] })
  assert.deepEqual(worker.logs, ["Couldn't post the end of the Start of #42: post refused"])
})

test("a failed create posts a failed end with Orca's real message", async () => {
  const { worker } = await start({ ...ORCA_OK, 'orca worktree create': new CliError('orca failed: Pick a different worktree name') })
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.deepEqual(await nthEnd(worker), {
    projectId: 'github:acme/web',
    taskKey: '#42',
    ok: false,
    message: 'orca failed: Pick a different worktree name'
  })
})

test('a prompt over the limit fails Start without creating anything', async () => {
  const storage = { settings: { version: 1, projects: { 'github:acme/web': { providers: {}, template: '{{task_description}}'.repeat(8) } } } }
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': CREATED }, { storage })
  const result = await worker.request('task.start', { ...startWeb42, task: { ...issue42, description: 'x'.repeat(5000) } })
  assert.ok(!result.ok)
  assert.match(result.message, /30000/)
  assert.equal(creates(calls).length, 0)
})

const launches = (calls: Call[]) => calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'launch')

/** `worktree ps` with the web project's main worktree on `main` and the notes worktree, `active`
 *  the one selected in Orca, or neither. */
const psWith = (active: 'web' | 'notes' | null, webBranch: string | null = 'refs/heads/main') =>
  wrap({
    worktrees: [
      { worktreeId: 'r1::/src/web', isActive: active === 'web', branch: webBranch, agents: [] },
      { worktreeId: 'r2::/src/notes', isActive: active === 'notes', branch: 'refs/heads/main', agents: [] }
    ]
  })

const LAUNCHED = wrap({ outcome: { kind: 'terminal', handle: 'term_1', paneKey: 'tab-1:leaf-1' }, prompt: { delivery: 'submit', outcome: 'handed-to-terminal' } })

/** `orca terminal switch`'s answer showing the terminal of `LAUNCHED`. */
const SWITCHED = wrap({ focus: { handle: 'term_1', tabId: 'tab-1', worktreeId: 'r1::/src/web', navigated: true } })

const switches = (calls: Call[]) => calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'switch')

const shipTemplate = (project: Record<string, unknown> = {}) => ({
  settings: {
    version: 1,
    projects: {
      'github:acme/web': {
        providers: {},
        templates: [{ id: 't-ship', name: 'Ship', text: '/ship-tickets {{task_key}} on {{branch}} in {{repo}}' }],
        ...project
      }
    }
  }
})

/** `shipTemplate` with `agent` the Ship template's agent choice. */
const shipWith = (agent: string) =>
  shipTemplate({ templates: [{ id: 't-ship', name: 'Ship', text: '/ship-tickets {{task_key}} on {{branch}} in {{repo}}', agent: { agent } }] })

const runWeb42 = { projectId: 'github:acme/web', task: issue42, templateId: 't-ship', taskWorktreeId: null }

/** `worktree ps` with the web project's main worktree selected on `main`, and #42's task worktree
 *  on its own branch, where Codex runs. */
const PS_STARTED = wrap({
  worktrees: [
    { worktreeId: 'r1::/src/web', isActive: true, branch: 'refs/heads/main', agents: [] },
    { worktreeId: 'r1::/src/web-42', isActive: false, branch: 'refs/heads/issue-42-add-dark-mode', agents: [{ agentType: 'codex', state: 'working', mainAgent: true }] }
  ]
})

test('Run here launches the agent in the active worktree with the prompt filled, {{branch}} its current branch, creates no worktree, then shows its terminal', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca worktree ps': psWith('web', 'refs/heads/someone/spike'), 'orca agent launch': LAUNCHED, 'orca terminal switch': SWITCHED },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: true })
  // Without --focus: with it, Orca refuses an OpenCode launch (issue #210). The switch shows the tab instead.
  assert.deepEqual(launches(calls).map((call) => call.args), [
    ['agent', 'launch', '--agent', 'claude', '--worktree', 'id:r1::/src/web', '--prompt', '/ship-tickets #42 on someone/spike in acme/web', '--json']
  ])
  assert.deepEqual(switches(calls).map((call) => call.args), [['terminal', 'switch', '--terminal', 'term_1', '--json']])
  const order = calls.map((call) => call.args.slice(0, 2).join(' '))
  assert.ok(order.indexOf('agent launch') < order.indexOf('terminal switch'))
  assert.equal(creates(calls).length, 0)
  assert.deepEqual(worker.posts, [])
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(await worker.request('starts.load', { projectId: 'github:acme/web' }), { starting: [] })
})

test('Run here of OpenCode launches without --focus and shows its terminal (issue #210)', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca agent installed': wrap({ agents: [{ id: 'opencode', name: 'OpenCode', default: true }] }), 'orca agent launch': LAUNCHED, 'orca terminal switch': SWITCHED },
    { storage: shipWith('opencode') }
  )
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: true })
  assert.equal(launches(calls).length, 1)
  assert.equal(launches(calls)[0].args.includes('--focus'), false)
  assert.deepEqual(switches(calls).map((call) => call.args), [['terminal', 'switch', '--terminal', 'term_1', '--json']])
})

test('a Run here whose launch names no terminal selects its worktree instead', async () => {
  const chat = wrap({ outcome: { kind: 'chat' }, worktreeId: 'r1::/src/web' })
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca agent launch': chat, 'orca worktree activate': wrap({ worktree: { id: 'r1::/src/web' } }) },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: true })
  assert.deepEqual(switches(calls), [])
  assert.deepEqual(
    calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'activate').map((call) => call.args),
    [['worktree', 'activate', '--worktree', 'id:r1::/src/web', '--json']]
  )
  assert.deepEqual(worker.logs, [])
})

test('a Run here whose agent launched still succeeds when its terminal or worktree fails to show, logging why, so a second press launches no second agent', async () => {
  const stale = new CliError('orca failed: terminal_handle_stale')
  const switchFails = await start({ ...ORCA_OK, 'orca agent launch': LAUNCHED, 'orca terminal switch': stale }, { storage: shipTemplate() })
  assert.deepEqual(await switchFails.worker.request('task.runHere', runWeb42), { ok: true })
  assert.equal(launches(switchFails.calls).length, 1)
  assert.deepEqual(switchFails.worker.logs, ["Run here launched the agent of #42, but Orca couldn't show it: orca failed: terminal_handle_stale"])

  const chat = wrap({ outcome: { kind: 'chat' } })
  const activateFails = await start({ ...ORCA_OK, 'orca agent launch': chat, 'orca worktree activate': stale }, { storage: shipTemplate() })
  assert.deepEqual(await activateFails.worker.request('task.runHere', runWeb42), { ok: true })
  assert.deepEqual(activateFails.worker.logs, ["Run here launched the agent of #42, but Orca couldn't show it: orca failed: terminal_handle_stale"])
})

test('Run here in a worktree with no branch fills {{branch}} with nothing', async () => {
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith('web', null), 'orca agent launch': LAUNCHED }, { storage: shipTemplate() })
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: true })
  assert.equal(flagValue(launches(calls)[0].args, '--prompt'), '/ship-tickets #42 on  in acme/web')
})

test('Run here refuses, launching nothing, when no worktree is active, reading no agents then, or the active one is in another project', async () => {
  const cases = [
    { active: null, message: 'No worktree is selected in Orca. Select a worktree of web to run #42 here.' },
    { active: 'notes' as const, message: "The worktree selected in Orca isn't one of web. Select a worktree of web to run #42 here." }
  ]
  for (const { active, message } of cases) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith(active), 'orca agent launch': LAUNCHED }, { storage: shipTemplate() })
    assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: false, message })
    assert.equal(launches(calls).length, 0)
    if (active === null) assert.deepEqual(agentChecks(calls), [])
  }
})

test('Run here on a started task launches in its task worktree, though another is selected and an agent runs there, {{branch}} its branch, checking the agent in its setup', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca worktree list': worktreesWith(started42), 'orca worktree ps': PS_STARTED, 'orca agent launch': LAUNCHED },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await worker.request('task.runHere', { ...runWeb42, taskWorktreeId: 'r1::/src/web-42' }), { ok: true })
  assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', 'id:r1::/src/web-42', '--json']])
  assert.deepEqual(launches(calls).map((call) => call.args), [
    ['agent', 'launch', '--agent', 'claude', '--worktree', 'id:r1::/src/web-42', '--prompt', '/ship-tickets #42 on issue-42-add-dark-mode in acme/web', '--json']
  ])
  assert.equal(creates(calls).length, 0)
})

test('Run here refuses, launching nothing and reading no agents, when the task worktree its card showed is no longer the task\'s', async () => {
  const unlinked = { ...started42, displayName: 'dark-mode-spike', linkedIssue: null }
  const cases = [
    { worktrees: worktreesWith(), message: "#42's task worktree is gone. Reload the tasks." },
    { worktrees: worktreesWith(unlinked), message: "dark-mode-spike is no longer #42's task worktree. Reload the tasks." }
  ]
  for (const { worktrees, message } of cases) {
    const { worker, calls } = await start(
      { ...ORCA_OK, 'orca worktree list': worktrees, 'orca worktree ps': PS_STARTED, 'orca agent launch': LAUNCHED },
      { storage: shipTemplate() }
    )
    assert.deepEqual(await worker.request('task.runHere', { ...runWeb42, taskWorktreeId: 'r1::/src/web-42' }), { ok: false, message })
    assert.deepEqual(agentChecks(calls), [])
    assert.equal(launches(calls).length, 0)
  }
})

test('Run here refuses, launching nothing, a task shown as not started that has been started since', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca worktree list': worktreesWith(started42), 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: false, message: '#42 already has a task worktree, issue-42-add-dark-mode. Reload the tasks.' })
  assert.equal(launches(calls).length, 0)
})

test('Run here checks the agent in the setup of the active worktree, read on it by its id', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent installed': installedAgents('codex'), 'orca agent launch': LAUNCHED },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: true })
  assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', 'id:r1::/src/web', '--json']])
  assert.equal(flagValue(launches(calls)[0].args, '--agent'), 'codex')
})

test('Run here refuses, launching nothing, with an Orca default that is not set, also in a project stored with the old "none", or an agent Orca can\'t start', async () => {
  const cases = [
    { agents: installedAgents(null), storage: shipTemplate({ agent: 'none' }), message: "Orca has no default agent: choose one on the task's card or in the prompt template." },
    { agents: installedAgents(null), storage: shipTemplate(), message: "Orca has no default agent: choose one on the task's card or in the prompt template." },
    { agents: installedAgents(null), storage: shipWith('orca-default'), message: "Orca has no default agent: choose one on the task's card or in the prompt template." },
    { agents: installedAgents(), storage: shipWith('opencode'), message: "opencode isn't available in Orca: choose another agent on the task's card or in the prompt template." }
  ]
  for (const { agents, storage, message } of cases) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent installed': agents, 'orca agent launch': LAUNCHED }, { storage })
    assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: false, message })
    assert.equal(launches(calls).length, 0)
  }
})

test("Run here launches the card's agent choice, else the template's, else Orca's default agent, and the template doesn't change", async () => {
  const ORCA_HERE = { ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED }
  const cases = [
    { storage: shipWith('gemini'), agent: undefined, launched: 'gemini' },
    { storage: shipTemplate(), agent: undefined, launched: 'claude' },
    { storage: shipWith('orca-default'), agent: { agent: 'codex' }, launched: 'codex' },
    { storage: shipWith('codex'), agent: { agent: 'orca-default' }, launched: 'claude' }
  ]
  for (const { storage, agent, launched } of cases) {
    const { worker, calls } = await start(ORCA_HERE, { storage })
    assert.deepEqual(await worker.request('task.runHere', { ...runWeb42, ...(agent ? { agent } : {}) }), { ok: true })
    assert.equal(flagValue(launches(calls)[0].args, '--agent'), launched)
    assert.deepEqual(worker.host.data().storage, storage)
  }
})

test("Run here with an agent Orca can't start refuses, launching nothing, whatever the template's agent choice", async () => {
  const cases = [
    { agent: { agent: 'opencode' }, message: "opencode isn't available in Orca: choose another agent on the task's card or in the prompt template." }
  ]
  for (const { agent, message } of cases) {
    const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED }, { storage: shipWith('codex') })
    assert.deepEqual(await worker.request('task.runHere', { ...runWeb42, agent }), { ok: false, message })
    assert.equal(launches(calls).length, 0)
  }
})

test('a Start or a Run here with a template that no longer exists says so, also when Orca has no default agent', async () => {
  const answers = { ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent installed': installedAgents(null), 'orca worktree create': CREATED, 'orca agent launch': LAUNCHED }
  const gone = { ok: false, message: 'The prompt template you chose no longer exists — pick another one.' }
  const here = await start(answers, { storage: shipTemplate() })
  assert.deepEqual(await here.worker.request('task.runHere', { ...runWeb42, templateId: 't-gone' }), gone)
  const started = await start(answers, { storage: shipTemplate() })
  assert.deepEqual(await started.worker.request('task.start', { ...startWeb42, templateId: 't-gone' }), gone)
  assert.equal(launches(here.calls).length + creates(started.calls).length, 0)
})

test("Run here refuses, launching nothing, a template that no longer exists, a prompt over the limit, and an Orca default whose agents can't be read", async () => {
  const ORCA_HERE = { ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent launch': LAUNCHED }
  const gone = await start(ORCA_HERE, { storage: shipTemplate() })
  assert.deepEqual(await gone.worker.request('task.runHere', { ...runWeb42, templateId: 't-gone' }), {
    ok: false,
    message: 'The prompt template you chose no longer exists — pick another one.'
  })
  const long = await start(ORCA_HERE, { storage: shipTemplate({ templates: [{ id: 't-ship', name: 'Ship', text: '{{task_description}}'.repeat(8) }] }) })
  const tooLong = await long.worker.request('task.runHere', { ...runWeb42, task: { ...issue42, description: 'x'.repeat(5000) } })
  assert.ok(!tooLong.ok)
  assert.match(tooLong.message, /30000/)
  const unreadable = await start({ ...ORCA_HERE, 'orca agent installed': new CliError('orca failed: Orca is not running.') }, { storage: shipTemplate() })
  assert.deepEqual(await unreadable.worker.request('task.runHere', runWeb42), {
    ok: false,
    message: "Couldn't read Orca's default agent: choose an agent in the prompt template. orca failed: Orca is not running."
  })
  for (const { calls } of [gone, long, unreadable]) assert.equal(launches(calls).length, 0)
})

test("a failed launch, or Orca failing to answer, is a Run here's failure with Orca's real message", async () => {
  const failed = await start(
    { ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent launch': new CliError('orca failed: Unknown TUI agent "nope"') },
    { storage: shipTemplate() }
  )
  assert.deepEqual(await failed.worker.request('task.runHere', runWeb42), { ok: false, message: 'orca failed: Unknown TUI agent "nope"' })
  const down = await start({ ...ORCA_OK, 'orca worktree ps': new CliError('orca failed: Orca is not running.') }, { storage: shipTemplate() })
  assert.deepEqual(await down.worker.request('task.runHere', runWeb42), { ok: false, message: 'orca failed: Orca is not running.' })
  assert.equal(launches(down.calls).length, 0)
})

test('a second Run here of the task while the first runs joins it and launches one agent', async () => {
  const { create: launch, answer } = slowCreate()
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree ps': psWith('web'), 'orca agent launch': answer }, { storage: shipTemplate() })
  const first = worker.request('task.runHere', runWeb42)
  const second = worker.request('task.runHere', runWeb42)
  await until(() => launches(calls).length > 0)
  launch.finish(LAUNCHED)
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }])
  assert.equal(launches(calls).length, 1)
  // Once it ended, the task can be run here again.
  const again = worker.request('task.runHere', runWeb42)
  await until(() => launches(calls).length === 2)
  launch.finish(LAUNCHED)
  assert.deepEqual(await again, { ok: true })
})

test('Run here refuses a task whose Start is under way', async () => {
  const { answer: slow } = slowCreate()
  const { worker, calls } = await start({ ...ORCA_OK, 'orca worktree create': slow, 'orca agent launch': LAUNCHED }, { storage: shipTemplate() })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, templateId: 't-ship' }), { ok: true, underWay: true })
  assert.deepEqual(await worker.request('task.runHere', runWeb42), { ok: false, message: '#42 is being started. Wait for its worktree.' })
  assert.equal(launches(calls).length, 0)
})

test('worktree.open activates the worktree in Orca', async () => {
  const { worker, calls } = await start({ 'orca worktree activate': wrap({ worktree: { id: 'r1::/src/web-42' } }) })
  assert.deepEqual(await worker.request('worktree.open', { worktreeId: 'r1::/src/web-42' }), { ok: true })
  assert.deepEqual(calls.map((call) => call.args), [['worktree', 'activate', '--worktree', 'id:r1::/src/web-42', '--json']])
})

const HASH = 'a3f0c1d2e4b5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f809'
const manifestOf = (version: string) => JSON.stringify({ manifestVersion: 2, id: 'kickoff', name: 'Kickoff', version })

test("about.load answers the version of the manifest next to the worker's src folder, a development plugin, and logs where the worker runs", async () => {
  const { worker, calls } = await start({}, { files: { [DEVELOPMENT_MANIFEST]: manifestOf('0.7.0') } })
  assert.deepEqual(await worker.request('about.load', {}), { version: '0.7.0', development: true })
  assert.deepEqual(worker.logs, [`about.load: the worker runs from ${DEVELOPMENT_WORKER}`])
  assert.deepEqual(calls, [])
})

test('about.load answers an installed Kickoff as not a development plugin', async () => {
  const folder = `file:///C:/Users/example/AppData/Roaming/orca/plugins/acme.kickoff/${HASH}`
  const { worker } = await start({}, { workerUrl: `${folder}/src/worker.ts`, files: { [`${folder}/orca-plugin.json`]: manifestOf('0.6.0') } })
  assert.deepEqual(await worker.request('about.load', {}), { version: '0.6.0', development: false })
})

test("about.load answers null and logs why when the manifest can't be read or has no version", async () => {
  const missing = await start({})
  assert.equal(await missing.worker.request('about.load', {}), null)
  assert.deepEqual(missing.worker.logs.slice(1), [
    `Couldn't read Kickoff's version from ${DEVELOPMENT_MANIFEST}: ENOENT: no such file or directory, open '/home/example/code/orca-kickoff/orca-plugin.json'`
  ])
  const broken = await start({}, { files: { [DEVELOPMENT_MANIFEST]: '{ "version": ' } })
  assert.equal(await broken.worker.request('about.load', {}), null)
  assert.deepEqual(broken.worker.logs.slice(1), [`Couldn't read Kickoff's version from ${DEVELOPMENT_MANIFEST}: it isn't JSON with a version.`])
})

test('worktree.open answers a failure as data', async () => {
  const { worker } = await start({ 'orca worktree activate': new CliError('orca failed: No worktree matches.') })
  assert.deepEqual(await worker.request('worktree.open', { worktreeId: 'gone' }), { ok: false, message: 'orca failed: No worktree matches.' })
})

/** `orca worktree ps` of this machine while no worktree of it is selected, as when a paired server's is. */
const PS_NONE_SELECTED = wrap({ worktrees: [{ worktreeId: 'r1::/src/web', isActive: false, agents: [] }] })

const STUDIO = { id: 'env-studio', name: 'studio.example.com:6768' }
const ATTIC = { id: 'env-attic', name: 'attic' }

/** `orca environment list` with these paired servers, as Orca gives them, with fields Kickoff ignores. */
const environments = (...servers: { id: string; name: string }[]) =>
  wrap({ environments: servers.map((server) => ({ ...server, runtimeId: 'rt-9', endpoints: [{ id: 'ep-1', kind: 'ws', endpoint: 'ws://192.0.2.10:6768' }] })) })

/** This machine while a worktree of a paired server is selected, paired with `servers`. */
const pairedWith = (...servers: { id: string; name: string }[]) => ({
  ...ORCA_OK,
  'orca worktree ps': PS_NONE_SELECTED,
  'orca environment list': environments(...servers),
  'gh issue list': GH_ISSUES
})

/** The Orca of the paired server studio: another copy of the web project, set up once, with a task
 *  worktree for #42, and an api project, whose worktree is the one its own window shows. */
const STUDIO_ORCA = {
  'orca project list': wrap({
    projects: [
      { id: 'github:acme/web', displayName: 'web', providerIdentity: { provider: 'github', owner: 'acme', repo: 'web' } },
      { id: 'github:acme/api', displayName: 'api', providerIdentity: { provider: 'github', owner: 'acme', repo: 'api' } }
    ]
  }),
  'orca worktree list': wrap({
    worktrees: [
      { id: 's1::/srv/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-studio', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 's1::/srv/web-42', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-studio', displayName: 'studio-42', isArchived: false, linkedIssue: 42 },
      { id: 's2::/srv/api', projectId: 'github:acme/api', hostId: 'local', projectHostSetupId: 'setup-api', displayName: 'api', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] }
    ]
  }),
  'orca worktree ps': wrap({
    worktrees: [
      { worktreeId: 's1::/srv/web', isActive: false, agents: [] },
      { worktreeId: 's1::/srv/web-42', isActive: false, agents: [{ agentType: 'codex', state: 'working', mainAgent: true }] },
      { worktreeId: 's2::/srv/api', isActive: true, agents: [] }
    ]
  }),
  'orca agent installed': installedAgents('codex')
}

/** Each command as `<tool> <subcommand> <subcommand>`, with `@<server id>` when it goes to a paired server. */
const commandsRun = (calls: Call[]) =>
  calls.map(({ tool, args }) => {
    const server = serverOf(args)
    return [tool, ...args.slice(0, 2)].join(' ') + (server === null ? '' : ` @${server}`)
  })

test("with a paired server's worktree selected, tasks.load lists its project's tasks, with that server and its task worktrees", async () => {
  const { worker, calls } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  // The server's own window shows its api project: that is no selection of this machine's.
  assert.deepEqual(list.project, { id: 'github:acme/web', name: 'web', repo: 'acme/web', server: STUDIO })
  assert.deepEqual(list.tasks.map((task) => task.key), ['#42'])
  assert.deepEqual(list.worktrees, { '#42': { worktreeId: 's1::/srv/web-42', name: 'studio-42', agent: 'codex', setup: 'setup-studio' } })
  assert.equal(list.warning, null)
  // gh runs on this machine, with its login.
  assert.deepEqual(commandsRun(calls).filter((command) => command.startsWith('gh')), ['gh issue list'])
  assert.deepEqual(worker.logs, [])
})

test('with a local worktree selected, no server is asked nor looked for, and the commands are the ones of a machine with none', async () => {
  const { worker, calls } = await start(
    { ...ORCA_OK, 'orca environment list': environments(STUDIO), 'gh issue list': GH_ISSUES },
    { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' }
  )
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.project, { id: 'github:acme/web', name: 'web', repo: 'acme/web' })
  assert.deepEqual(commandsRun(calls.splice(0)), ['orca project list', 'orca worktree list', 'orca worktree ps', 'gh issue list'])
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'github:acme/web', setup: 'worktree:r1::/src/web' })
  assert.deepEqual(commandsRun(calls), ['orca worktree list', 'orca worktree ps'])
})

test('project.active follows the selection between this machine and a server, and between the two copies of one repository', async () => {
  let focused = 's1::/srv/web'
  const { worker, answer } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => focused })
  const onStudio = { projectId: 'github:acme/web', setup: 'setup-studio', server: STUDIO.id, worktreeId: 's1::/srv/web' }
  assert.deepEqual(await worker.request('project.active', {}), onStudio)
  focused = 's2::/srv/api'
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'github:acme/api', setup: 'setup-api', server: STUDIO.id, worktreeId: 's2::/srv/api' })
  // This machine's copy of web: the same project id, with no server.
  answer(ORCA_OK)
  assert.deepEqual(await worker.request('project.active', {}), { projectId: 'github:acme/web', setup: 'worktree:r1::/src/web' })
  answer(pairedWith(STUDIO))
  focused = 's1::/srv/web'
  assert.deepEqual(await worker.request('project.active', {}), onStudio)
})

test('of several paired servers, all are asked the first time a worktree is selected, and only the one that has it from then on', async () => {
  const empty = { 'orca worktree list': wrap({ worktrees: [] }) }
  const { worker, calls } = await start(pairedWith(ATTIC, STUDIO), { servers: { [ATTIC.id]: empty, [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  const here = ['orca worktree list', 'orca worktree ps']
  assert.equal((await worker.request('project.active', {}) as { server?: string }).server, STUDIO.id)
  assert.deepEqual(commandsRun(calls.splice(0)), [...here, 'orca environment list', `orca worktree list @${ATTIC.id}`, `orca worktree list @${STUDIO.id}`])
  assert.equal((await worker.request('project.active', {}) as { server?: string }).server, STUDIO.id)
  assert.deepEqual(commandsRun(calls), [...here, `orca worktree list @${STUDIO.id}`])
})

test('a server that never answers holds nothing up when another has the selected worktree', async () => {
  const never = { 'orca worktree list': () => new Promise<string>(() => {}) }
  const { worker } = await start(pairedWith(ATTIC, STUDIO), { servers: { [ATTIC.id]: never, [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.project.server, STUDIO)
})

test('there is no project with no paired server, with an Orca that has no command to list them, or with a focused workspace no server has', async () => {
  const unknownCommand = new CliError('orca failed: Unknown command: environment list', false, 'invalid_argument')
  const cases: [string, Record<string, Answer>, string | null][] = [
    ['no paired server', pairedWith(), 's1::/srv/web'],
    ['no command', { ...pairedWith(), 'orca environment list': unknownCommand }, 's1::/srv/web'],
    ['on no server', pairedWith(STUDIO), 's9::/srv/gone'],
    ['nothing focused', pairedWith(STUDIO), null]
  ]
  for (const [name, answers, focused] of cases) {
    const { worker } = await start(answers, { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => focused })
    assert.deepEqual(await worker.request('tasks.load', {}), { kind: 'no-project' }, name)
    assert.deepEqual(await worker.request('project.active', {}), { projectId: null, setup: null }, name)
  }
})

test('a server paired again under another id is found again', async () => {
  const { worker, answer } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  const again = { id: 'env-studio-2', name: 'studio' }
  const unknown = new CliError('orca failed: Unknown Orca server in --environment env-studio: none has that name or id.', false, 'invalid_argument')
  answer(pairedWith(again), { [STUDIO.id]: { 'orca worktree list': unknown }, [again.id]: STUDIO_ORCA })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.project.server, again)
})

const OFF_REASON = 'orca failed: Could not connect to the remote Orca runtime.'
/** What the Orca CLI gives for a paired server that is off, or whose Orca is closed. */
const OFF = new CliError(OFF_REASON, false, 'remote_runtime_unavailable')
const SERVER_TOO_OLD = new CliError('orca failed: The selected Orca server is too old for this client. Update Orca on the server.', false, 'incompatible_runtime')
const CLIENT_TOO_OLD = new CliError('orca failed: This Orca client is too old for the selected server.', false, 'incompatible_runtime')

/** The answers of a paired server that fails every command with `error`. */
const failingWith = (error: CliError): Record<string, Answer> => Object.fromEntries(Object.keys(STUDIO_ORCA).map((command) => [command, error]))

/** The copy of web on studio, as a list names it. */
const webOnStudio = { id: 'github:acme/web', name: 'web', repo: 'acme/web', server: STUDIO }

test("an outage of the selected worktree's server is its own kind of answer, with the server, the reason and the project when it was seen before, and logs nothing", async () => {
  let focused: string | null = null
  const { worker, answer } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { focused: () => focused })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  focused = 's1::/srv/web'
  const outages = [{ server: STUDIO, cause: 'unreachable', reason: OFF_REASON }]
  const web = { kind: 'outage', project: webOnStudio, outages, worktreeId: 's1::/srv/web' }
  // Never seen: no project of another machine is shown in its place.
  answer(pairedWith(STUDIO), { [STUDIO.id]: failingWith(OFF) })
  assert.deepEqual(await worker.request('tasks.load', {}), { ...web, project: null })
  assert.deepEqual(await worker.request('project.active', {}), { ...web, project: null })

  answer(pairedWith(STUDIO), { [STUDIO.id]: STUDIO_ORCA })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  answer(pairedWith(STUDIO), { [STUDIO.id]: failingWith(OFF) })
  assert.deepEqual(await worker.request('tasks.load', {}), web)
  assert.deepEqual(await worker.request('project.active', {}), web)
  // The server's other worktrees were listed with it, though none was selected yet.
  focused = 's1::/srv/web-42'
  assert.deepEqual(await worker.request('project.active', {}), { ...web, worktreeId: focused })
  focused = 's2::/srv/api'
  assert.deepEqual(await worker.request('project.active', {}), { kind: 'outage', project: { id: 'github:acme/api', name: 'api', repo: 'acme/api', server: STUDIO }, outages, worktreeId: focused })
  focused = 's9::/srv/new'
  assert.deepEqual(await worker.request('project.active', {}), { ...web, project: null, worktreeId: focused })

  focused = 's1::/srv/web'
  answer(pairedWith(STUDIO), { [STUDIO.id]: STUDIO_ORCA })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  assert.deepEqual(worker.logs, [])
})

test('an outage says whether the server is off, its Orca or this one is too old, or it failed otherwise', async () => {
  const cases: [CliError, string][] = [
    [OFF, 'unreachable'],
    [new CliError("orca didn't answer in time.", true), 'unreachable'],
    [SERVER_TOO_OLD, 'server-too-old'],
    [CLIENT_TOO_OLD, 'client-too-old'],
    [new CliError('orca failed: Something else.', false, 'runtime_error'), 'failed']
  ]
  for (const [error, cause] of cases) {
    const { worker } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: failingWith(error) }, focused: () => 's1::/srv/web' })
    const outage = { kind: 'outage', project: null, outages: [{ server: STUDIO, cause, reason: error.message }], worktreeId: 's1::/srv/web' }
    assert.deepEqual(await worker.request('tasks.load', {}), outage, cause)
    assert.deepEqual(await worker.request('project.active', {}), outage, cause)
    assert.deepEqual(worker.logs, [], cause)
  }
})

test('an outage names the server as Orca named it on the last load, though it was found under another name', async () => {
  const { worker, answer } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  await worker.request('tasks.load', {})
  const renamed = { id: STUDIO.id, name: 'studio' }
  answer(pairedWith(renamed))
  await worker.request('tasks.load', {})
  answer(pairedWith(renamed), { [STUDIO.id]: failingWith(OFF) })
  const active = await worker.request('project.active', {})
  assert.ok('kind' in active && active.kind === 'outage')
  assert.deepEqual([active.project?.server, active.outages[0].server], [renamed, renamed])
})

test("a selected worktree on no server that answered names every server that didn't, and only those", async () => {
  const BARN = { id: 'env-barn', name: 'barn' }
  const servers = { [ATTIC.id]: failingWith(SERVER_TOO_OLD), [STUDIO.id]: STUDIO_ORCA, [BARN.id]: failingWith(OFF) }
  const { worker } = await start(pairedWith(ATTIC, STUDIO, BARN), { servers, focused: () => 'b1::/srv/barn' })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'outage')
  assert.equal(list.project, null)
  assert.deepEqual(list.outages.map(({ server, cause }) => [server, cause]), [[ATTIC, 'server-too-old'], [BARN, 'unreachable']])
})

test('a worktree selected while a paired server that is off holds the answer up is answered for at once, and the server that fails later changes nothing', async () => {
  for (const request of ['tasks.load', 'project.active'] as const) {
    for (const to of ['this machine', 'another server'] as const) {
      const { create: off, answer: held } = slowCreate()
      let focused = 's1::/srv/web'
      const servers = { [STUDIO.id]: { ...STUDIO_ORCA, 'orca worktree list': held }, [ATTIC.id]: STUDIO_ORCA }
      const { worker, calls, answer } = await start(pairedWith(STUDIO), { servers, focused: () => focused, pause: () => new Promise((resolve) => setTimeout(resolve, 1)) })
      const asked = worker.request(request, {})
      await until(() => calls.some((call) => serverOf(call.args) === STUDIO.id))
      if (to === 'this machine') {
        focused = 'identity:web'
        answer({ ...ORCA_OK, 'gh issue list': GH_ISSUES })
      } else {
        focused = 's2::/srv/api'
        answer(pairedWith(ATTIC))
      }
      const name = `${request}, to ${to}`
      let answered = false
      void asked.then(() => (answered = true))
      await until(() => answered)
      assert.ok(answered, `${name}: answered before the server`)
      const given = await asked
      const project = to === 'this machine' ? { id: 'github:acme/web', server: undefined } : { id: 'github:acme/api', server: ATTIC.id }
      if (request === 'tasks.load') {
        assert.ok('kind' in given && given.kind === 'ready', name)
        assert.deepEqual({ id: given.project.id, server: given.project.server?.id }, project, name)
      } else {
        assert.ok('projectId' in given, name)
        assert.deepEqual({ id: given.projectId, server: given.server }, project, name)
      }
      off.fail(OFF)
      await new Promise((resolve) => setTimeout(resolve, 5))
      assert.deepEqual(worker.logs, [], name)
    }
  }
})

test('a paired server that is slow to answer is asked once while the selection stays, also while Orca names no focused workspace', async () => {
  const { create: off, answer: held } = slowCreate()
  let pauses = 0
  const pause = () => new Promise<void>((resolve) => setTimeout(() => resolve(void pauses++), 1))
  const { worker, calls } = await start(pairedWith(STUDIO), {
    servers: { [STUDIO.id]: { ...STUDIO_ORCA, 'orca worktree list': held } },
    focused: () => (pauses % 2 === 0 ? 's1::/srv/web' : null),
    pause
  })
  const asked = worker.request('project.active', {})
  await until(() => pauses > 4)
  off.fail(OFF)
  const given = await asked
  assert.ok('kind' in given && given.kind === 'outage')
  assert.deepEqual(commandsRun(calls), ['orca worktree list', 'orca worktree ps', 'orca environment list', `orca worktree list @${STUDIO.id}`])
})

test("a server lost once its worktrees were read, or while its tracker is asked, is an outage, and an error of the tracker there is not", async () => {
  const ask = async (there: Record<string, Answer>, storage: Record<string, JsonValue> = {}) => {
    const { worker } = await start(pairedWith(STUDIO), { storage, servers: { [STUDIO.id]: { ...STUDIO_ORCA, ...there } }, focused: () => 's1::/srv/web' })
    return worker.request('tasks.load', {})
  }
  const outage = (cause: string, reason: string) => ({ kind: 'outage', project: webOnStudio, outages: [{ server: STUDIO, cause, reason }], worktreeId: 's1::/srv/web' })
  assert.deepEqual(await ask({ 'orca worktree ps': OFF }), { ...outage('unreachable', OFF_REASON), project: null })
  assert.deepEqual(await ask({ 'orca jira search': OFF }, jiraSettings()), outage('unreachable', OFF_REASON))
  assert.deepEqual(await ask({ 'orca jira search': SERVER_TOO_OLD }, jiraSettings()), outage('server-too-old', SERVER_TOO_OLD.message))

  // Jira didn't answer the server's Orca, which did answer.
  const slow = await ask({ 'orca jira search': new CliError("orca didn't answer in time.", true) }, jiraSettings())
  assert.ok(slow.kind === 'error')
  assert.deepEqual(slow.project, webOnStudio)
})

test("agents.load and models.load read a server's project host setups on the server", async () => {
  const servers = { [STUDIO.id]: { ...STUDIO_ORCA, 'orca agent models': CLAUDE_MODELS } }
  const { worker, calls } = await start(pairedWith(STUDIO), { servers, focused: () => 's1::/srv/web' })
  const agents = await worker.request('agents.load', { server: STUDIO.id })
  assert.ok(agents.kind === 'ready')
  assert.equal(agents.selected, 'setup-studio')
  assert.deepEqual(Object.keys(agents.setups), ['setup-studio'])
  assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', 'id:s1::/srv/web', '--json', '--environment', STUDIO.id]])
  calls.length = 0
  assert.equal((await worker.request('models.load', { agent: 'claude', setup: 'setup-studio', server: STUDIO.id })).kind, 'ready')
  assert.deepEqual(commandsRun(calls), [`orca worktree list @${STUDIO.id}`, `orca agent models @${STUDIO.id}`])
})

test('agents.load answers no agents when the selection is on another machine than the one asked for', async () => {
  const message = "The worktree selected in Orca is on another machine now, so Kickoff can't read the agents Orca can start there."
  const { worker, answer } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('agents.load', {}), { kind: 'error', message })
  answer(ORCA_OK)
  assert.deepEqual(await worker.request('agents.load', { server: STUDIO.id }), { kind: 'error', message })
})

test("worktrees.load answers the task worktrees of the machine asked for, whatever is selected", async () => {
  const { worker, calls, answer } = await start({ ...pairedWith(STUDIO), 'orca worktree list': worktreesWith(started42) }, { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  const names = async (project: { projectId: string; server?: string }) => {
    const answered = await worker.request('worktrees.load', project)
    return answered.kind === 'ready' ? Object.values(answered.worktrees).map((worktree) => worktree.name) : answered
  }
  assert.deepEqual(await names({ projectId: 'github:acme/web', server: STUDIO.id }), ['studio-42'])
  assert.ok(calls.every((call) => serverOf(call.args) === STUDIO.id))
  assert.deepEqual(await names({ projectId: 'github:acme/web' }), ['issue-42-add-dark-mode'])
  answer({ ...ORCA_OK, 'orca worktree list': worktreesWith(started42) })
  assert.deepEqual(await names({ projectId: 'github:acme/web', server: STUDIO.id }), ['studio-42'])
})

test("a server's project reads Jira and Linear through the server's Orca, and Jira through this machine's twg", async () => {
  const lists = async (settings: Record<string, JsonValue>, server: Record<string, Answer>, here: Record<string, Answer> = {}) => {
    const { worker, calls } = await start({ ...pairedWith(STUDIO), ...here }, { storage: settings, servers: { [STUDIO.id]: { ...STUDIO_ORCA, ...server } }, focused: () => 's1::/srv/web' })
    const list = await worker.request('tasks.load', {})
    assert.ok(list.kind === 'ready')
    return { keys: list.tasks.map((task) => task.key), trackerCommands: commandsRun(calls).filter((command) => /jira|linear/.test(command)) }
  }
  const linear = { settings: { version: 1, projects: { 'github:acme/web': { provider: 'linear-orca', providers: { 'linear-orca': { workspaceId: '' } } } } } }
  const twg = { settings: { version: 1, projects: { 'github:acme/web': { provider: 'jira-twg', providers: { 'jira-twg': { site: '', profile: '' } } } } } }
  const issue = { data: { issues: [{ key: 'WEB-1', summary: 'Task WEB-1', assignee: null, url: 'https://example.atlassian.net/browse/WEB-1' }] } }

  assert.deepEqual(await lists(jiraSettings(), { 'orca jira search': JIRA_SEARCH }), { keys: ['WEB-12', 'WEB-13'], trackerCommands: [`orca jira search @${STUDIO.id}`] })
  assert.deepEqual((await lists(linear, { 'orca linear list-issues': wrap({ issues: [], truncated: false, meta: { hasMore: false } }) })).trackerCommands, [`orca linear list-issues @${STUDIO.id}`])
  assert.deepEqual(await lists(twg, {}, { 'twg jira workitem': JSON.stringify(issue) }), { keys: ['WEB-1'], trackerCommands: ['twg jira workitem'] })
})

test("jira.sites and linear.choices read the connection of the machine asked for, and log nothing", async () => {
  const jira = (id: string, displayName: string) => wrap({ connected: true, sites: [{ id, displayName }] })
  const linear = (key: string, workspace: string): Record<string, Answer> => ({
    'orca linear team': linearTeamCommands({
      list: linearTeamsOfWorkspaces([{ id: workspace, name: workspace, teams: [key] }]),
      states: linearTeamStates(key, [{ name: `${key} state`, type: 'started' }]),
      labels: linearTeamLabels(key, [`${key} label`])
    }),
    'orca linear project': linearProjects([{ id: `pr-${key}`, name: key }])
  })
  const { worker, calls } = await start(
    { ...pairedWith(STUDIO), 'orca jira connection': jira('site-here', 'Here'), ...linear('ENG', 'Acme') },
    { servers: { [STUDIO.id]: { ...STUDIO_ORCA, 'orca jira connection': jira('site-studio', 'Studio'), ...linear('OPS', 'Globex') } }, focused: () => 's1::/srv/web' }
  )
  for (const { server, site, key, workspace } of [
    { server: STUDIO.id, site: { id: 'site-studio', name: 'Studio' }, key: 'OPS', workspace: 'Globex' },
    { server: undefined, site: { id: 'site-here', name: 'Here' }, key: 'ENG', workspace: 'Acme' }
  ]) {
    const on = server === undefined ? {} : { server }
    const teams = [{ key, name: `Team ${key}` }]
    assert.deepEqual(await worker.request('jira.sites', on), { kind: 'ready', sites: [site] })
    assert.deepEqual(await worker.request('linear.choices', { workspaceId: '', ...on }), {
      kind: 'ready',
      teams,
      projects: [{ id: `pr-${key}`, name: key }],
      workspaces: [{ id: workspace, name: workspace }]
    })
    assert.deepEqual(await worker.request('linear.choices', { workspaceId: '', team: key, ...on }), { kind: 'ready', teams, states: [`${key} state`], labels: [`${key} label`] })
    const asked = calls.splice(0)
    assert.equal(asked.length, 7)
    assert.ok(asked.every((call) => serverOf(call.args) === (server ?? null)))
  }
  assert.deepEqual(worker.logs, [])
})

test("a server's project whose tracker needs a login says where it is missing: gh's and twg's on this machine, Jira's and Linear's in the server's Orca, by its name, and logs nothing", async () => {
  const orcaError = (code: string, message: string) => new CliError(`orca failed: ${message}`, false, code)
  const noSite = { 'orca jira search': orcaError('invalid_argument', 'No matching connected Jira site. Check orca jira connection and Orca Jira settings.') }
  const noGh = new CliError(cliFailureMessage('gh', { kind: 'not-found' }), false, null, true)
  const noTwgLogin = new CliError('twg failed: authentication required.', false, 'AUTH_REQUIRED', true)
  const cases: { storage: Record<string, JsonValue>; here?: Record<string, Answer>; there?: Record<string, Answer>; message: string }[] = [
    { storage: {}, here: { 'gh issue list': noGh }, message: `Kickoff runs gh on this machine, not on the server. ${noGh.message}` },
    { storage: twgSettings([mine]), here: { 'twg jira workitem': noTwgLogin }, message: `Kickoff runs twg on this machine, not on the server. ${noTwgLogin.message}` },
    { storage: jiraSettings(), there: noSite, message: `Jira isn't connected in ${STUDIO.name}'s Orca. Connect Jira in the settings of ${STUDIO.name}'s Orca, then reload the tasks.` },
    {
      storage: jiraSettings('site-9'),
      there: noSite,
      message: `The Jira site chosen in Project settings isn't connected in ${STUDIO.name}'s Orca. Choose another site in Project settings, or connect it in the settings of ${STUDIO.name}'s Orca.`
    },
    {
      storage: linearSettings(),
      there: { 'orca linear list-issues': orcaError('linear_not_connected', 'Linear is not signed in on this computer.') },
      message: `Linear isn't connected in ${STUDIO.name}'s Orca. Connect Linear in the settings of ${STUDIO.name}'s Orca (Settings › Integrations › Linear), then reload the tasks.`
    },
    {
      storage: linearSettings({ providers: { 'linear-orca': { workspaceId: 'ws-9' } } }),
      there: { 'orca linear list-issues': orcaError('linear_invalid_workspace', 'Unknown Linear workspace ws-9.') },
      message: `The Linear workspace chosen in Project settings isn't connected in ${STUDIO.name}'s Orca. Choose another workspace in Project settings, or connect it in the settings of ${STUDIO.name}'s Orca (Settings › Integrations › Linear).`
    }
  ]
  for (const { storage, here = {}, there = {}, message } of cases) {
    const { worker } = await start({ ...pairedWith(STUDIO), ...here }, { storage, servers: { [STUDIO.id]: { ...STUDIO_ORCA, ...there } }, focused: () => 's1::/srv/web' })
    // It names no filter: the filter editor doesn't open for a login.
    assert.deepEqual(await worker.request('tasks.load', {}), { kind: 'error', project: { id: 'github:acme/web', name: 'web', repo: 'acme/web', server: STUDIO }, message })
    assert.deepEqual(worker.logs, [])
  }
})

const issue7: Task = { ...issue42, key: '#7', url: 'https://github.com/acme/web/issues/7' }

/** A Start of #7, not started on either machine, on the copy of web on studio. */
const startWeb7OnStudio = { ...startWeb42, task: issue7, server: STUDIO.id }

test("a Start of a server's project creates the linked worktree there, in the selected worktree's setup, with the chosen agent, model, effort and prompt", async () => {
  const servers = { [STUDIO.id]: { ...STUDIO_ORCA, 'orca agent models': CLAUDE_MODELS, 'orca agent installed': installedAgents('codex'), 'orca worktree create': CREATED } }
  const storage = {
    settings: { version: 1, projects: { 'github:acme/web': { providers: {}, branchTemplate: 'feature/{{task_key}}', templates: [{ id: 'default', name: 'Default', text: 'Work on {{task_key}} in {{branch}}' }] } } }
  }
  const { worker, calls } = await start(pairedWith(STUDIO), { servers, storage, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', { ...startWeb7OnStudio, agent: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } }), { ok: true, underWay: true })
  assert.deepEqual(await nthEnd(worker), { projectId: 'github:acme/web', server: STUDIO.id, taskKey: '#7', ok: true })
  assert.deepEqual(creates(calls).map((call) => call.args), [
    [
      'worktree', 'create', '--project-host-setup', 'setup-studio', '--name', 'issue-7-add-dark-mode', '--branch', 'feature/7', '--no-parent', '--json', '--issue', '7',
      '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high', '--prompt', 'Work on #7 in feature/7', '--environment', STUDIO.id
    ]
  ])
  assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', 'id:s1::/srv/web', '--json', '--environment', STUDIO.id]])
  // No command shows a terminal or a worktree: that could move the server's own window.
  assert.deepEqual(
    commandsRun(calls).filter((command) => command.includes('@')),
    ['orca project list', 'orca worktree list', 'orca worktree ps', 'orca agent installed', 'orca agent models', 'orca worktree create'].map((command) => `${command} @${STUDIO.id}`)
  )
  assert.deepEqual(worker.logs, [])
})

/** Studio's Orca with web set up twice there, and its own window on the second setup's worktree. */
const STUDIO_TWO_SETUPS = {
  ...STUDIO_ORCA,
  'orca worktree list': wrap({
    worktrees: [
      { id: 's1::/srv/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-studio', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 's3::/wsl/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-studio-wsl', displayName: 'web (WSL)', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] }
    ]
  }),
  'orca worktree ps': wrap({
    worktrees: [
      { worktreeId: 's1::/srv/web', isActive: false, agents: [] },
      { worktreeId: 's3::/wsl/web', isActive: true, agents: [] }
    ]
  }),
  'orca worktree create': CREATED
}

test("a Start of a server's project uses the setup of the worktree selected here, never of the one the server's own window shows", async () => {
  const { worker, calls } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_TWO_SETUPS }, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', startWeb7OnStudio), { ok: true, underWay: true })
  assert.equal(flagValue(creates(calls)[0].args, '--project-host-setup'), 'setup-studio')
})

test("a Start goes to the server whose list it was pressed on, though the selection has changed to this machine or to another server since", async () => {
  const off = new CliError('orca failed: Could not connect to the remote Orca runtime.', false, 'remote_runtime_unavailable')
  const attic = { 'orca worktree list': off, 'orca project list': off, 'orca worktree ps': off }
  const created = { ...STUDIO_ORCA, 'orca worktree create': CREATED }
  const askedToSelect = {
    ok: false,
    message: "The worktree selected in Orca isn't one of web, which is set up in more than one place. Select a worktree of web to start #7 in its place."
  }
  // A local worktree is active: Orca's window can still give the server's as the focused one.
  const here = { ...pairedWith(ATTIC, STUDIO), 'orca worktree ps': ORCA_OK['orca worktree ps'] }
  const cases: [string, Record<string, Answer>, string][] = [
    ['this machine', here, 's1::/srv/web'],
    ['a server that is off', pairedWith(ATTIC, STUDIO), 'a1::/srv/attic']
  ]
  for (const [name, answers, focused] of cases) {
    const one = await start(answers, { servers: { [ATTIC.id]: attic, [STUDIO.id]: created }, focused: () => focused })
    assert.deepEqual(await one.worker.request('task.start', startWeb7OnStudio), { ok: true, underWay: true }, name)
    assert.deepEqual(creates(one.calls).map((call) => serverOf(call.args)), [STUDIO.id], name)
    assert.equal(flagValue(creates(one.calls)[0].args, '--project-host-setup'), 'setup-studio', name)

    const several = await start(answers, { servers: { [ATTIC.id]: attic, [STUDIO.id]: STUDIO_TWO_SETUPS }, focused: () => focused })
    assert.deepEqual(await several.worker.request('task.start', startWeb7OnStudio), askedToSelect, name)
    assert.equal(creates(several.calls).length, 0, name)
  }
})

test("a Start of a server's project with an agent the server doesn't have creates nothing on either machine, and says why", async () => {
  // This machine's Orca has Claude; studio's has none but Codex.
  const codexOnly = wrap({ agents: [{ id: 'codex', name: 'Codex', default: true }] })
  const servers = { [STUDIO.id]: { ...STUDIO_ORCA, 'orca agent installed': codexOnly, 'orca worktree create': CREATED } }
  const { worker, calls } = await start({ ...pairedWith(STUDIO), 'orca worktree create': CREATED }, { servers, storage: withAgent('claude'), focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', startWeb7OnStudio), {
    ok: false,
    message: "claude isn't available in Orca: choose another agent on the task's card or in the prompt template."
  })
  assert.equal(creates(calls).length, 0)
})

test("a task counts as started only by the worktrees of the machine its Start is for", async () => {
  const both = { 'orca worktree create': CREATED }
  // #42 has a task worktree on studio, and none here.
  const { worker, calls, answer } = await start({ ...pairedWith(STUDIO), ...both }, { servers: { [STUDIO.id]: { ...STUDIO_ORCA, ...both } }, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, server: STUDIO.id }), { ok: true, underWay: false })
  assert.equal(creates(calls).length, 0)
  assert.deepEqual(await worker.request('task.start', startWeb42), { ok: true, underWay: true })
  assert.deepEqual(creates(calls.splice(0)).map((call) => serverOf(call.args)), [null])

  // And the other way round for #7.
  const started7 = { id: 'r1::/src/web-7', projectId: 'github:acme/web', displayName: 'issue-7-add-dark-mode', isArchived: false, linkedIssue: 7 }
  answer({ ...pairedWith(STUDIO), ...both, 'orca worktree list': worktreesWith(started7) })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, task: issue7 }), { ok: true, underWay: false })
  assert.deepEqual(await worker.request('task.start', startWeb7OnStudio), { ok: true, underWay: true })
  assert.deepEqual(creates(calls).map((call) => serverOf(call.args)), [STUDIO.id])
})

test("a second Start on a server joins the first, while the same task starts on this machine and each end names its machine", async () => {
  const there = slowCreate()
  const here = slowCreate()
  const servers = { [STUDIO.id]: { ...STUDIO_ORCA, 'orca worktree create': there.answer } }
  const { worker, calls } = await start({ ...pairedWith(STUDIO), 'orca worktree create': here.answer }, { servers, focused: () => 's1::/srv/web' })
  const underWay = { ok: true, underWay: true }
  const web = { projectId: 'github:acme/web' }
  const onStudio = { ...web, server: STUDIO.id }
  assert.deepEqual(await Promise.all([worker.request('task.start', startWeb7OnStudio), worker.request('task.start', startWeb7OnStudio)]), [underWay, underWay])
  assert.deepEqual(await worker.request('task.start', startWeb7OnStudio), underWay)
  assert.deepEqual(creates(calls).map((call) => serverOf(call.args)), [STUDIO.id])
  assert.deepEqual(await worker.request('starts.load', onStudio), { starting: ['#7'] })
  assert.deepEqual(await worker.request('starts.load', web), { starting: [] })

  assert.deepEqual(await worker.request('task.start', { ...startWeb42, task: issue7 }), underWay)
  assert.deepEqual(creates(calls).map((call) => serverOf(call.args)), [STUDIO.id, null])
  there.create.finish(CREATED)
  assert.deepEqual(await nthEnd(worker), { ...onStudio, taskKey: '#7', ok: true })
  assert.deepEqual(await worker.request('starts.load', onStudio), { starting: [] })
  assert.deepEqual(await worker.request('starts.load', web), { starting: ['#7'] })
  here.create.finish(CREATED)
  assert.deepEqual(await nthEnd(worker, 2), { ...web, taskKey: '#7', ok: true })
})

test("a Start that timed out on one machine is guarded for five minutes there, and leaves the same task on the other free to start", async () => {
  const timeout = { 'orca worktree create': new CliError("orca didn't answer in time.", true) }
  const works = { 'orca worktree create': CREATED }
  const web7 = { ...startWeb42, task: issue7 }
  for (const [first, second, server] of [
    [startWeb7OnStudio, web7, STUDIO.id],
    [web7, startWeb7OnStudio, null]
  ] as const) {
    let clock = 1_000_000
    const failing = (machine: string | null) => (machine === server ? timeout : works)
    const { worker, calls, answer } = await start(
      { ...pairedWith(STUDIO), ...failing(null) },
      { servers: { [STUDIO.id]: { ...STUDIO_ORCA, ...failing(STUDIO.id) } }, focused: () => 's1::/srv/web', now: () => clock }
    )
    assert.deepEqual(await worker.request('task.start', first), { ok: true, underWay: true })
    const ended = await nthEnd(worker)
    assert.equal(ended.server ?? null, server)
    assert.ok(!ended.ok)

    answer({ ...pairedWith(STUDIO), ...works }, { [STUDIO.id]: { ...STUDIO_ORCA, ...works } })
    const waiting = await worker.request('task.start', first)
    assert.ok(!waiting.ok)
    assert.match(waiting.message, /timed out less than five minutes ago/)
    assert.deepEqual(await worker.request('task.start', second), { ok: true, underWay: true })
    assert.equal(creates(calls).length, 2)
    clock += 5 * 60_000 + 1
    assert.deepEqual(await worker.request('task.start', first), { ok: true, underWay: true })
    assert.equal(creates(calls).length, 3)
  }
})

test("a Start whose connection to the server is lost during the create is guarded as one that timed out, while on this machine it can be tried again at once", async () => {
  const message = 'orca failed: Orca could not confirm the launch outcome; the agent may already be running and the prompt may already be submitted.'
  const lost = { 'orca worktree create': new CliError(message, false, 'agent_session_operation_unknown') }
  const servers = { [STUDIO.id]: { ...STUDIO_ORCA, ...lost } }
  const { worker, calls } = await start({ ...pairedWith(STUDIO), ...lost }, { servers, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', startWeb7OnStudio), { ok: true, underWay: true })
  assert.deepEqual(await nthEnd(worker), {
    projectId: 'github:acme/web',
    server: STUDIO.id,
    taskKey: '#7',
    ok: false,
    message: `${message} Wait a few minutes and reload the tasks before starting #7 again.`
  })
  const waiting = await worker.request('task.start', startWeb7OnStudio)
  assert.ok(!waiting.ok)
  assert.match(waiting.message, /less than five minutes ago/)
  assert.equal(creates(calls.splice(0)).length, 1)

  const web7 = { ...startWeb42, task: issue7 }
  assert.deepEqual(await worker.request('task.start', web7), { ok: true, underWay: true })
  assert.deepEqual(await nthEnd(worker, 2), { projectId: 'github:acme/web', taskKey: '#7', ok: false, message })
  assert.deepEqual(await worker.request('task.start', web7), { ok: true, underWay: true })
  assert.equal(creates(calls).length, 2)
})

test("a Start of this machine's project runs on this machine, and marks nothing on the server's copy, when the selection has moved to it", async () => {
  const { create, answer: slow } = slowCreate()
  const { worker, calls } = await start({ ...pairedWith(STUDIO), 'orca worktree create': slow }, { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.start', { ...startWeb42, task: issue7 }), { ok: true, underWay: true })
  assert.ok(calls.every((call) => serverOf(call.args) === null))
  assert.equal(creates(calls).length, 1)

  assert.deepEqual(await worker.request('starts.load', { projectId: 'github:acme/web' }), { starting: ['#7'] })
  assert.deepEqual(await worker.request('starts.load', { projectId: 'github:acme/web', server: STUDIO.id }), { starting: [] })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual([list.project.server, list.starting], [STUDIO, []])
  create.finish(CREATED)
  await until(() => worker.posts.length > 0)
  assert.deepEqual(worker.posts.map((post) => post.payload), [{ projectId: 'github:acme/web', taskKey: '#7', ok: true }])
})

test("a server's project is listed though this machine's project list fails, never this machine's last known one", async () => {
  const { worker, answer } = await start({ ...ORCA_OK, 'gh issue list': GH_ISSUES }, { focused: () => 's1::/srv/web' })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  answer({ ...pairedWith(STUDIO), 'orca project list': new CliError("orca didn't answer in time.", true) }, { [STUDIO.id]: STUDIO_ORCA })
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual([list.project.server, list.warning], [STUDIO, null])
})

test('a server renamed in Orca shows its new name on the next load', async () => {
  const { worker, answer } = await start(pairedWith(STUDIO), { servers: { [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  assert.equal((await worker.request('tasks.load', {})).kind, 'ready')
  answer(pairedWith({ id: STUDIO.id, name: 'studio' }))
  const list = await worker.request('tasks.load', {})
  assert.ok(list.kind === 'ready')
  assert.deepEqual(list.project.server, { id: STUDIO.id, name: 'studio' })
})

test('the same server paired twice, so two have the selected worktree, gives the same one on every check', async () => {
  let answerAttic = (_stdout: string) => {}
  let asked = 0
  // Only the first check waits for the test, so a check that asks it again fails instead of hanging.
  const slow = {
    ...STUDIO_ORCA,
    'orca worktree list': () => (asked++ === 0 ? new Promise<string>((resolve) => (answerAttic = resolve)) : STUDIO_ORCA['orca worktree list'])
  }
  const { worker } = await start(pairedWith(ATTIC, STUDIO), { servers: { [ATTIC.id]: slow, [STUDIO.id]: STUDIO_ORCA }, focused: () => 's1::/srv/web' })
  const active = { projectId: 'github:acme/web', setup: 'setup-studio', server: STUDIO.id, worktreeId: 's1::/srv/web' }
  assert.deepEqual(await worker.request('project.active', {}), active)
  answerAttic(STUDIO_ORCA['orca worktree list'])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(await worker.request('project.active', {}), active)
})

/** Studio's Orca with #42's task worktree on its own branch, in the setup `setup-wsl`, and each
 *  launch answered as Orca answers a paired machine's. */
const STUDIO_RUNS = {
  ...STUDIO_ORCA,
  'orca worktree list': wrap({
    worktrees: [
      { id: 's1::/srv/web', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-studio', displayName: 'web', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] },
      { id: 's1::/srv/web-42', projectId: 'github:acme/web', hostId: 'local', projectHostSetupId: 'setup-wsl', displayName: 'studio-42', isArchived: false, linkedIssue: 42 },
      { id: 's2::/srv/api', projectId: 'github:acme/api', hostId: 'local', projectHostSetupId: 'setup-api', displayName: 'api', isArchived: false, isMainWorktree: true, linkedIssue: null, linkedItems: [] }
    ]
  }),
  'orca worktree ps': wrap({
    worktrees: [
      { worktreeId: 's1::/srv/web', isActive: false, branch: 'refs/heads/someone/spike', agents: [] },
      { worktreeId: 's1::/srv/web-42', isActive: false, branch: 'refs/heads/feature/42', agents: [] },
      { worktreeId: 's2::/srv/api', isActive: true, branch: 'refs/heads/main', agents: [] }
    ]
  }),
  'orca agent installed': installedAgents('codex'),
  'orca agent models': CLAUDE_MODELS,
  'orca agent launch': LAUNCHED
}

/** A Run here of #7, not started on either machine, on the copy of web on studio. */
const runWeb7OnStudio = { ...runWeb42, task: issue7, server: STUDIO.id }

test("a Run here of a server's project launches the agent there, in the worktree selected on it or in the task's own, and shows no terminal or worktree", async () => {
  const claude = { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' }
  const cases = [
    { request: { ...runWeb7OnStudio, agent: claude }, worktree: 'id:s1::/srv/web', prompt: '/ship-tickets #7 on someone/spike in acme/web' },
    { request: { ...runWeb42, server: STUDIO.id, taskWorktreeId: 's1::/srv/web-42', agent: claude }, worktree: 'id:s1::/srv/web-42', prompt: '/ship-tickets #42 on feature/42 in acme/web' }
  ]
  // A launch on the chat surface names no terminal: the worktree isn't activated either.
  for (const answer of [LAUNCHED, wrap({ outcome: { kind: 'structured' } })]) {
    for (const { request, worktree, prompt } of cases) {
      const servers = { [STUDIO.id]: { ...STUDIO_RUNS, 'orca agent launch': answer } }
      const { worker, calls } = await start(pairedWith(STUDIO), { servers, storage: shipTemplate(), focused: () => 's1::/srv/web' })
      assert.deepEqual(await worker.request('task.runHere', request), { ok: true })
      assert.deepEqual(launches(calls).map((call) => call.args), [
        ['agent', 'launch', '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high', '--worktree', worktree, '--prompt', prompt, '--json', '--environment', STUDIO.id]
      ])
      assert.deepEqual(agentChecks(calls), [['agent', 'installed', '--worktree', worktree, '--json', '--environment', STUDIO.id]])
      // On this machine it only asks what is selected; on the server, nothing that shows a terminal or a worktree.
      const run = commandsRun(calls)
      assert.deepEqual(run.filter((command) => !command.includes('@')), ['orca worktree ps'])
      assert.deepEqual(
        run.filter((command) => command.includes('@')),
        ['orca project list', 'orca worktree list', 'orca worktree ps', 'orca agent installed', 'orca agent models', 'orca agent launch'].map((command) => `${command} @${STUDIO.id}`)
      )
      assert.deepEqual(worker.logs, [])
    }
  }
})

test('a Run here of a task not started launches nothing, on any machine, when the selection has changed to another project or machine since the list loaded, and says why', async () => {
  const elsewhere = (key: string) => ({ ok: false, message: `The worktree selected in Orca isn't one of web on the machine this list is from. Select a worktree of web there to run ${key} here.` })
  const launched = { 'orca agent launch': LAUNCHED }
  const onServer = { ...pairedWith(ATTIC, STUDIO), ...launched }
  // A local worktree is active: Orca's window can still give the server's as the focused one.
  const here = { ...onServer, 'orca worktree ps': ORCA_OK['orca worktree ps'] }
  const web42 = { ...runWeb42, taskWorktreeId: null }
  const cases: [string, typeof runWeb42 & { server?: string }, Record<string, Answer>, string | null, { ok: boolean; message: string }][] = [
    ['from a server to this machine', runWeb7OnStudio, here, 's1::/srv/web', elsewhere('#7')],
    ['from a server to another', runWeb7OnStudio, onServer, 'a1::/srv/web', elsewhere('#7')],
    ['from this machine to a server', web42, onServer, 's1::/srv/web', elsewhere('#42')],
    ['to another project of the server', runWeb7OnStudio, onServer, 's2::/srv/api', { ok: false, message: "The worktree selected in Orca isn't one of web. Select a worktree of web to run #7 here." }],
    // The server's own window has a worktree selected, which says nothing here.
    ['to none', runWeb7OnStudio, onServer, null, { ok: false, message: 'No worktree is selected in Orca. Select a worktree of web to run #7 here.' }]
  ]
  for (const [name, request, answers, focused, refused] of cases) {
    const { worker, calls } = await start(answers, { servers: { [ATTIC.id]: STUDIO_RUNS, [STUDIO.id]: STUDIO_RUNS }, storage: shipTemplate(), focused: () => focused })
    assert.deepEqual(await worker.request('task.runHere', request), refused, name)
    assert.equal(launches(calls).length, 0, name)
    // The other server isn't asked: one that is off would hold the answer up.
    assert.ok(calls.every((call) => serverOf(call.args) !== ATTIC.id), name)
  }
})

test("a second Run here on a server joins the first, and leaves the same task free to run here on this machine", async () => {
  const there = slowCreate()
  const here = slowCreate()
  const servers = { [STUDIO.id]: { ...STUDIO_RUNS, 'orca agent launch': there.answer } }
  // A local worktree is selected, so the server's copy of the task runs in its own task worktree.
  const { worker, calls } = await start({ ...ORCA_OK, 'orca agent launch': here.answer, 'orca terminal switch': SWITCHED }, { servers, storage: shipTemplate() })
  const web42OnStudio = { ...runWeb42, server: STUDIO.id, taskWorktreeId: 's1::/srv/web-42', agent: { agent: 'codex' } }
  const first = worker.request('task.runHere', web42OnStudio)
  const second = worker.request('task.runHere', web42OnStudio)
  await until(() => launches(calls).length > 0)
  const onThisMachine = worker.request('task.runHere', runWeb42)
  await until(() => launches(calls).length > 1)
  assert.deepEqual(launches(calls).map((call) => serverOf(call.args)), [STUDIO.id, null])

  here.create.finish(LAUNCHED)
  assert.deepEqual(await onThisMachine, { ok: true })
  there.create.finish(LAUNCHED)
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }])
  assert.equal(launches(calls).length, 2)
  // Only the local one shows its agent.
  assert.deepEqual(switches(calls).map((call) => serverOf(call.args)), [null])
})

test("a Run here on a server is refused while the task's Start runs there, not while it runs on this machine", async () => {
  const slow = slowCreate()
  const create = { 'orca worktree create': slow.answer }
  const codex = { agent: 'codex' }
  const start7 = { ...startWeb42, task: issue7, templateId: 't-ship', agent: codex }
  const cases = [
    { startOf7: { ...start7, server: STUDIO.id }, answer: { ok: false, message: '#7 is being started. Wait for its worktree.' }, launched: 0 },
    { startOf7: start7, answer: { ok: true }, launched: 1 }
  ]
  for (const { startOf7, answer, launched } of cases) {
    const servers = { [STUDIO.id]: { ...STUDIO_RUNS, ...create } }
    const { worker, calls } = await start({ ...pairedWith(STUDIO), ...create }, { servers, storage: shipTemplate(), focused: () => 's1::/srv/web' })
    assert.deepEqual(await worker.request('task.start', startOf7), { ok: true, underWay: true })
    assert.deepEqual(await worker.request('task.runHere', { ...runWeb7OnStudio, agent: codex }), answer)
    assert.equal(launches(calls).length, launched)
  }
})

test("a Run here on a server with an agent the server doesn't have launches nothing, and says why as on this machine", async () => {
  // This machine's Orca has Claude; studio's has none but Codex.
  const codexOnly = wrap({ agents: [{ id: 'codex', name: 'Codex', default: true }] })
  const servers = { [STUDIO.id]: { ...STUDIO_RUNS, 'orca agent installed': codexOnly } }
  const { worker, calls } = await start({ ...pairedWith(STUDIO), 'orca agent launch': LAUNCHED }, { servers, storage: shipWith('claude'), focused: () => 's1::/srv/web' })
  assert.deepEqual(await worker.request('task.runHere', runWeb7OnStudio), {
    ok: false,
    message: "claude isn't available in Orca: choose another agent on the task's card or in the prompt template."
  })
  assert.equal(launches(calls).length, 0)
})

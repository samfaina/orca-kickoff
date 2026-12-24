import { assert, test } from 'orca/testing'
import { findActiveWorktreeId, type OrcaWorktree, type OrcaWorktreeStatus } from './orca'
import type { ProjectRef, Task } from './protocol'
import { runHereDestination, runHereLaunch } from './run-here'

const web: ProjectRef = { id: 'github:acme/web', name: 'web', repo: 'acme/web' }
const notes: ProjectRef = { id: 'repo:r2', name: 'notes', repo: null }

const issue42: Task = {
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

const worktree = (id: string, projectId: string, name: string, more: Partial<OrcaWorktree> = {}): OrcaWorktree => ({
  id,
  projectId,
  name,
  isArchived: false,
  isMain: false,
  setupId: null,
  githubIssues: [],
  jiraKeys: [],
  linearKeys: [],
  ...more
})

const main = worktree('r1::/src/web', web.id, 'web', { isMain: true })
const spike = worktree('r1::/src/spike', web.id, 'spike')
const notesMain = worktree('r2::/src/notes', notes.id, 'notes', { isMain: true })
const task42 = worktree('r1::/src/web-42', web.id, 'issue-42-add-dark-mode', { githubIssues: [42] })

/** `worktree ps` rows for `worktrees`, `active` the selected one, with `branches` by id. */
const ps = (worktrees: OrcaWorktree[], active: string | null, branches: Record<string, string> = {}): OrcaWorktreeStatus[] =>
  worktrees.map((row) => ({ worktreeId: row.id, isActive: row.id === active, branch: branches[row.id] ?? 'main', agent: null }))

const where = (worktrees: OrcaWorktree[], statuses: OrcaWorktreeStatus[], taskWorktreeId: string | null) =>
  runHereDestination({ projectId: web.id, task: issue42, taskWorktreeId, projects: [web, notes], worktrees, statuses, selectedId: findActiveWorktreeId(statuses), selectedElsewhere: false })

test('a started task runs here in the task worktree its card showed, with its branch, whichever worktree is selected', () => {
  const worktrees = [main, spike, task42, notesMain]
  const branches = { [task42.id]: 'feature/42-dark-mode' }
  for (const active of [spike.id, notesMain.id, null, task42.id]) {
    assert.deepEqual(where(worktrees, ps(worktrees, active, branches), task42.id), {
      ok: true,
      destination: { project: web, worktreeId: task42.id, branch: 'feature/42-dark-mode' }
    })
  }
})

test('a card that showed a task worktree refuses, asking to reload, when Orca no longer links it to the task: unlinked, archived, gone or replaced', () => {
  // Unlinked and renamed: a name after the task would still make it the task worktree.
  const unlinked = { ...task42, name: 'dark-mode-spike', githubIssues: [] }
  const archived = { ...task42, isArchived: true }
  const other = worktree('r1::/src/web-42-b', web.id, 'issue-42-dark-mode-again', { githubIssues: [42] })
  const cases = [
    { worktrees: [main, unlinked], message: "dark-mode-spike is no longer #42's task worktree. Reload the tasks." },
    { worktrees: [main, archived], message: "issue-42-add-dark-mode is no longer #42's task worktree. Reload the tasks." },
    { worktrees: [main], message: "#42's task worktree is gone. Reload the tasks." },
    { worktrees: [main, other], message: "#42's task worktree is gone. Reload the tasks." }
  ]
  for (const { worktrees, message } of cases) {
    // Never the worktree selected in Orca instead, though it is one of the project.
    assert.deepEqual(where(worktrees, ps(worktrees, main.id), task42.id), { ok: false, message })
  }
})

test('a task not started runs here in the worktree selected in Orca, with its branch', () => {
  const worktrees = [main, spike, notesMain]
  assert.deepEqual(where(worktrees, ps(worktrees, spike.id, { [spike.id]: 'someone/spike' }), null), {
    ok: true,
    destination: { project: web, worktreeId: spike.id, branch: 'someone/spike' }
  })
})

test('a card that showed the task as not started refuses when none is selected, the selected one is of another project, or the task was started since', () => {
  const cases = [
    { worktrees: [main, notesMain], active: null, message: 'No worktree is selected in Orca. Select a worktree of web to run #42 here.' },
    { worktrees: [main, notesMain], active: notesMain.id, message: "The worktree selected in Orca isn't one of web. Select a worktree of web to run #42 here." },
    // Never the task worktree instead, though the task has one now.
    { worktrees: [main, task42], active: main.id, message: '#42 already has a task worktree, issue-42-add-dark-mode. Reload the tasks.' },
    { worktrees: [main, task42], active: task42.id, message: '#42 already has a task worktree, issue-42-add-dark-mode. Reload the tasks.' }
  ]
  for (const { worktrees, active, message } of cases) {
    assert.deepEqual(where(worktrees, ps(worktrees, active), null), { ok: false, message })
  }
})

test('with the selected worktree on another machine, a task not started refuses, and a started one runs here in its task worktree', () => {
  const worktrees = [main, task42]
  const elsewhere = { projectId: web.id, task: issue42, projects: [web], statuses: ps(worktrees, null), selectedId: null, selectedElsewhere: true }
  assert.deepEqual(runHereDestination({ ...elsewhere, worktrees: [main], taskWorktreeId: null }), {
    ok: false,
    message: "The worktree selected in Orca isn't one of web on the machine this list is from. Select a worktree of web there to run #42 here."
  })
  assert.deepEqual(runHereDestination({ ...elsewhere, worktrees, taskWorktreeId: task42.id }), {
    ok: true,
    destination: { project: web, worktreeId: task42.id, branch: 'main' }
  })
})

test('a project Orca no longer has refuses either way', () => {
  for (const taskWorktreeId of [null, task42.id]) {
    const worktrees = [main, task42]
    assert.deepEqual(runHereDestination({ projectId: 'github:acme/gone', task: issue42, taskWorktreeId, projects: [web], worktrees, statuses: ps(worktrees, main.id), selectedId: main.id, selectedElsewhere: false }), {
      ok: false,
      message: 'Orca has no project "github:acme/gone".'
    })
  }
})

const ship = { id: 't-ship', name: 'Ship', text: '/ship-tickets {{task_key}} on {{branch}} in {{repo}}' }
const toTask42 = { project: web, worktreeId: task42.id, branch: 'feature/42-dark-mode' }

test("a Run here launches the agent in its destination with the prompt filled, {{branch}} the destination's branch", () => {
  assert.deepEqual(runHereLaunch({ destination: toTask42, task: issue42, agent: { ok: true, agent: 'codex' }, template: ship, keys: {} }), {
    ok: true,
    args: ['agent', 'launch', '--agent', 'codex', '--worktree', 'id:r1::/src/web-42', '--prompt', '/ship-tickets #42 on feature/42-dark-mode in acme/web', '--json']
  })
})

test("a Run here launches nothing when the agent doesn't resolve, the template is gone or the prompt is over the limit", () => {
  const noAgent = { ok: false as const, message: "Orca has no default agent: choose one on the task's card or in the prompt template." }
  assert.deepEqual(runHereLaunch({ destination: toTask42, task: issue42, agent: noAgent, template: ship, keys: {} }), noAgent)
  const gone = { ok: false, message: 'The prompt template you chose no longer exists — pick another one.' }
  assert.deepEqual(runHereLaunch({ destination: toTask42, task: issue42, agent: { ok: true, agent: 'claude' }, template: undefined, keys: {} }), gone)
  // The agent may be the template's, so a template that is gone says so first.
  assert.deepEqual(runHereLaunch({ destination: toTask42, task: issue42, agent: noAgent, template: undefined, keys: {} }), gone)
  const long = runHereLaunch({
    destination: toTask42,
    task: { ...issue42, description: 'x'.repeat(5000) },
    agent: { ok: true, agent: 'claude' },
    template: { ...ship, text: '{{task_description}}'.repeat(8) },
    keys: {}
  })
  assert.ok(!long.ok)
  assert.match(long.message, /30000/)
})

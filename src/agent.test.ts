import { assert, test } from 'orca/testing'
import { agentInstalledArgs, agentModelsArgs, parseAvailableAgents } from './agent'

/** `orca agent installed --json` as Orca 1.4.271 answers (docs/reference.md). */
const installed = (agents: unknown[]) => JSON.stringify({ id: 'req-1', ok: true, result: { agents }, _meta: { runtimeId: 'rt-1' } })

test('orca agent installed asks for the agents of the setup of the worktree named by its id', () => {
  assert.deepEqual(agentInstalledArgs('r1::/src/web'), ['agent', 'installed', '--worktree', 'id:r1::/src/web', '--json'])
})

test('the available agents are read from orca agent installed, in its order, with the one marked default', () => {
  const stdout = installed([
    { id: 'claude', name: 'Claude', default: true },
    { id: 'codex', name: 'Codex', default: false },
    { id: 'copilot', name: 'GitHub Copilot', default: false }
  ])
  assert.deepEqual(parseAvailableAgents(stdout), {
    kind: 'ready',
    agents: [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
      { id: 'copilot', name: 'GitHub Copilot', default: false }
    ]
  })
})

test('with no agent Orca can start, the list is empty', () => {
  assert.deepEqual(parseAvailableAgents(installed([])), { kind: 'ready', agents: [] })
})

test("an error answer is a failure with Orca's message", () => {
  const stdout = JSON.stringify({ id: 'local', ok: false, error: { code: 'incompatible_runtime', message: 'The paired runtime is too old.' } })
  assert.deepEqual(parseAvailableAgents(stdout), { kind: 'error', message: 'orca failed: The paired runtime is too old.' })
})

test('output that is not JSON, or not of the expected shape, is a failure', () => {
  const unreadable = { kind: 'error', message: "orca returned output Kickoff couldn't read. Update orca and try again." }
  assert.deepEqual(parseAvailableAgents('Unknown command: agent installed'), unreadable)
  assert.deepEqual(parseAvailableAgents(JSON.stringify({ ok: true, result: {} })), unreadable)
})

test('orca agent models asks for the models of the agent in the setup of the worktree named by its id', () => {
  assert.deepEqual(agentModelsArgs('claude', 'r1::/src/web'), ['agent', 'models', '--agent', 'claude', '--worktree', 'id:r1::/src/web', '--json'])
})

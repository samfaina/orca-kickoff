import { assert, test } from 'orca/testing'
import { agentFlags, agentWithModel, resolveAgent } from './agent-choice'
import type { AgentsResult, ModelsResult } from './protocol'

const agents = (defaultId: string | null): AgentsResult => ({
  kind: 'ready',
  agents: [
    { id: 'claude', name: 'Claude', default: defaultId === 'claude' },
    { id: 'gemini', name: 'Gemini', default: defaultId === 'gemini' },
    { id: 'opencode', name: 'OpenCode', default: false }
  ]
})

const unreadable: AgentsResult = { kind: 'error', message: 'orca failed: Orca is not running.' }

/** Invented Gemini-like models: one with two efforts, one whose efforts Orca doesn't know. */
const geminiModels: ModelsResult = {
  kind: 'ready',
  models: [
    { id: 'gemini-pro', label: 'Gemini Pro', efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] },
    { id: 'gemini-next', label: 'Gemini Next', efforts: [] }
  ]
}

test('"Orca default", also with no agent choice, resolves to the agent marked default', () => {
  assert.deepEqual(resolveAgent({ agent: 'orca-default' }, agents('gemini')), { ok: true, agent: 'gemini' })
  assert.deepEqual(resolveAgent(undefined, agents('claude')), { ok: true, agent: 'claude' })
})

test('"Orca default" with no agent marked default fails with a message to choose one, never guessing', () => {
  const failure = { ok: false, message: "Orca has no default agent: choose one on the task's card or in the prompt template." }
  assert.deepEqual(resolveAgent({ agent: 'orca-default' }, agents(null)), failure)
  assert.deepEqual(resolveAgent(undefined, agents(null)), failure)
})

test('with no agent Orca can start, any choice fails with a message saying so, not one to choose another', () => {
  const failure = { ok: false, message: "Orca can't start any agent where this task launches: install one there, or turn one on in Orca's Settings → Agents." }
  for (const choice of [undefined, { agent: 'orca-default' }, { agent: 'claude' }, { agent: 'claude', model: 'opus' }]) {
    assert.deepEqual(resolveAgent(choice, { kind: 'ready', agents: [] }), failure)
  }
})

test('"Orca default" with a list that can\'t be read fails with a message and the reason', () => {
  assert.deepEqual(resolveAgent({ agent: 'orca-default' }, unreadable), {
    ok: false,
    message: "Couldn't read Orca's default agent: choose an agent in the prompt template. orca failed: Orca is not running."
  })
})

test('an available agent without a model resolves to itself', () => {
  assert.deepEqual(resolveAgent({ agent: 'gemini' }, agents('claude')), { ok: true, agent: 'gemini' })
})

test("an agent the list doesn't have fails with a message naming it, before its model is checked", () => {
  const failure = { ok: false, message: "codex isn't available in Orca: choose another agent on the task's card or in the prompt template." }
  assert.deepEqual(resolveAgent({ agent: 'codex' }, agents('claude')), failure)
  assert.deepEqual(resolveAgent({ agent: 'codex', model: 'gemini-pro' }, agents('claude'), { models: geminiModels }), failure)
})

test("a named agent with a list that can't be read is passed to Orca as it is", () => {
  assert.deepEqual(resolveAgent({ agent: 'codex' }, unreadable), { ok: true, agent: 'codex' })
})

test('a listed model and effort resolve to themselves, and an effort is passed only with a model', () => {
  assert.deepEqual(resolveAgent({ agent: 'gemini', model: 'gemini-pro', effort: 'high' }, agents('claude'), { models: geminiModels }), {
    ok: true,
    agent: 'gemini',
    model: 'gemini-pro',
    effort: 'high'
  })
  assert.deepEqual(resolveAgent({ agent: 'gemini', model: 'gemini-next' }, agents('claude'), { models: geminiModels }), { ok: true, agent: 'gemini', model: 'gemini-next' })
  assert.deepEqual(resolveAgent({ agent: 'gemini', effort: 'high' }, agents('claude'), { models: geminiModels }), { ok: true, agent: 'gemini' })
})

test("Orca's default agent takes no model or effort, whatever the choice names", () => {
  assert.deepEqual(resolveAgent({ agent: 'orca-default', model: 'gemini-pro', effort: 'high' }, agents('gemini'), { models: geminiModels }), { ok: true, agent: 'gemini' })
})

test("a model or an effort the models don't list fails with a message naming it", () => {
  assert.deepEqual(resolveAgent({ agent: 'gemini', model: 'gemini-old' }, agents('claude'), { models: geminiModels }), {
    ok: false,
    message: "gemini-old isn't available for gemini: choose another model on the task's card or in the prompt template."
  })
  assert.deepEqual(resolveAgent({ agent: 'gemini', model: 'gemini-next', effort: 'low' }, agents('claude'), { models: geminiModels }), {
    ok: false,
    message: "low isn't available for gemini-next: choose another effort on the task's card or in the prompt template."
  })
})

test("a model and an effort go to Orca as they are when the models can't be read, aren't, or an older Orca lists none", () => {
  const passed = { ok: true, agent: 'gemini', model: 'gemini-old', effort: 'max' }
  for (const models of [undefined, { kind: 'none' } as const, { kind: 'error', message: 'orca failed: Orca is not running.' } as const]) {
    assert.deepEqual(resolveAgent({ agent: 'gemini', model: 'gemini-old', effort: 'max' }, agents('claude'), { models }), passed)
  }
})

test('a Start of OpenCode with a model fails, and a Run here of it, or a Start without a model, resolves', () => {
  const opencodeModels: ModelsResult = { kind: 'ready', models: [{ id: 'opencode/example-free', label: 'Example Free', efforts: [] }] }
  const choice = { agent: 'opencode', model: 'opencode/example-free' }
  assert.deepEqual(resolveAgent(choice, agents('claude'), { models: opencodeModels, start: true }), {
    ok: false,
    message: "OpenCode can't take a model when Orca creates the worktree: choose Default, or start the task and then Run here."
  })
  assert.deepEqual(resolveAgent(choice, agents('claude'), { models: opencodeModels }), { ok: true, agent: 'opencode', model: 'opencode/example-free' })
  assert.deepEqual(resolveAgent({ agent: 'opencode' }, agents('claude'), { start: true }), { ok: true, agent: 'opencode' })
})

test('only a choice that names an agent and a model needs that agent\'s models', () => {
  assert.equal(agentWithModel({ agent: 'gemini', model: 'gemini-pro' }), 'gemini')
  assert.equal(agentWithModel({ agent: 'gemini' }), null)
  assert.equal(agentWithModel({ agent: 'orca-default', model: 'gemini-pro' }), null)
  assert.equal(agentWithModel(undefined), null)
})

test('the flags are --agent, then --model and --effort only when given', () => {
  assert.deepEqual(agentFlags({ agent: 'claude' }), ['--agent', 'claude'])
  assert.deepEqual(agentFlags({ agent: 'claude', model: 'claude-sonnet-5-5' }), ['--agent', 'claude', '--model', 'claude-sonnet-5-5'])
  assert.deepEqual(agentFlags({ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'low' }), ['--agent', 'claude', '--model', 'claude-sonnet-5-5', '--effort', 'low'])
  assert.deepEqual(agentFlags({ agent: 'claude', effort: 'low' }), ['--agent', 'claude'])
})

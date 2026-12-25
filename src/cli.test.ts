import { assert, test } from 'orca/testing'
import { CliError, childProcessSetup, cliCandidates, cliFailureMessage, createRunCli, jsonErrorCode, runOnMachine, stderrReason, type Exec, type RunCli } from './cli'

const windows = (env: Record<string, string>) => ({ platform: 'win32', env, home: 'C:\\Users\\ana' })

test('on Windows each tool is tried by name, then at its default install path', () => {
  const env = { LOCALAPPDATA: 'D:\\Local', ProgramFiles: 'D:\\Programs' }
  assert.deepEqual(cliCandidates('orca', windows(env)), ['orca', 'D:\\Local\\Programs\\orca\\resources\\bin\\orca.exe'])
  assert.deepEqual(cliCandidates('gh', windows(env)), ['gh', 'D:\\Programs\\GitHub CLI\\gh.exe'])
  assert.deepEqual(cliCandidates('twg', windows(env)), ['twg', 'D:\\Local\\Programs\\twg\\bin\\twg.exe'])
})

test('on Windows the default paths are rebuilt from the home folder when the variables are missing', () => {
  assert.deepEqual(cliCandidates('orca', windows({})), [
    'orca',
    'C:\\Users\\ana\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  ])
  assert.deepEqual(cliCandidates('gh', windows({})), ['gh', 'C:\\Program Files\\GitHub CLI\\gh.exe'])
  assert.deepEqual(cliCandidates('twg', windows({})), ['twg', 'C:\\Users\\ana\\AppData\\Local\\Programs\\twg\\bin\\twg.exe'])
})

test('a *_CLI_COMMAND variable replaces the candidate list with its path', () => {
  const env = { ORCA_CLI_COMMAND: 'E:\\tools\\orca.exe', GH_CLI_COMMAND: '/opt/gh', TWG_CLI_COMMAND: '/opt/twg' }
  assert.deepEqual(cliCandidates('orca', windows(env)), ['E:\\tools\\orca.exe'])
  assert.deepEqual(cliCandidates('gh', { platform: 'linux', env, home: '/home/ana' }), ['/opt/gh'])
  assert.deepEqual(cliCandidates('twg', { platform: 'darwin', env, home: '/Users/ana' }), ['/opt/twg'])
})

test('on Linux the Orca CLI is orca-ide', () => {
  assert.deepEqual(cliCandidates('orca', { platform: 'linux', env: {}, home: '/home/ana' }), ['orca-ide'])
})

test('on macOS the app bundle and Homebrew paths follow the names', () => {
  const mac = { platform: 'darwin', env: {}, home: '/Users/ana' }
  assert.deepEqual(cliCandidates('orca', mac), ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca'])
  assert.deepEqual(cliCandidates('gh', mac), ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'])
  assert.deepEqual(cliCandidates('twg', mac), ['twg'])
})

test('the tools run from the home folder, not the worker folder', () => {
  assert.equal(childProcessSetup(windows({})).cwd, 'C:\\Users\\ana')
  assert.equal(childProcessSetup({ platform: 'darwin', env: {}, home: '/Users/ana' }).cwd, '/Users/ana')
})

test('on Windows APPDATA and LOCALAPPDATA are put back when Orca removed them', () => {
  const { env } = childProcessSetup(windows({ PATH: 'C:\\bin', ELECTRON_RUN_AS_NODE: '1' }))
  assert.deepEqual(env, {
    PATH: 'C:\\bin',
    ELECTRON_RUN_AS_NODE: '1',
    APPDATA: 'C:\\Users\\ana\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\ana\\AppData\\Local'
  })
})

test('on Windows APPDATA and LOCALAPPDATA that are set are kept', () => {
  const { env } = childProcessSetup(windows({ APPDATA: 'D:\\Roaming', LOCALAPPDATA: 'D:\\Local' }))
  assert.equal(env.APPDATA, 'D:\\Roaming')
  assert.equal(env.LOCALAPPDATA, 'D:\\Local')
})

test('elsewhere the environment is passed on as it is', () => {
  const env = { PATH: '/usr/bin' }
  assert.deepEqual(childProcessSetup({ platform: 'linux', env, home: '/home/ana' }).env, env)
})

test('a missing executable names the tool, how to install it and log in, and its path variable', () => {
  const gh = cliFailureMessage('gh', { kind: 'not-found' })
  assert.match(gh, /GitHub CLI \(gh\)/)
  assert.match(gh, /https:\/\/cli\.github\.com/)
  assert.match(gh, /gh auth login/)
  assert.match(gh, /GH_CLI_COMMAND/)

  const twg = cliFailureMessage('twg', { kind: 'not-found' })
  assert.match(twg, /twg/)
  assert.match(twg, /https:\/\/developer\.atlassian\.com\/cloud\/twg-cli\//)
  assert.match(twg, /twg login/)
  assert.match(twg, /TWG_CLI_COMMAND/)

  const orca = cliFailureMessage('orca', { kind: 'not-found' })
  assert.match(orca, /Orca CLI/)
  assert.match(orca, /Jira/)
  assert.match(orca, /ORCA_CLI_COMMAND/)
})

test('a timeout names the tool that did not answer', () => {
  assert.equal(cliFailureMessage('orca', { kind: 'timeout' }), "orca didn't answer in time.")
})

test('a JSON error on stdout gives its message and never the feedback URL', () => {
  const stdout = JSON.stringify({
    ok: false,
    error: {
      code: 'TWG_TOOL_EXECUTION_FAILED',
      message: "Error in the JQL query: the field 'sprnt' does not exist.",
      feedback: { url: 'https://feedback.example.com/?user=ana@example.com' }
    }
  })
  const message = cliFailureMessage('twg', {
    kind: 'failed',
    exitCode: 1,
    stdout,
    stderr: 'Error: something\nFeedback: https://feedback.example.com/?user=ana@example.com'
  })
  assert.equal(message, "twg failed: Error in the JQL query: the field 'sprnt' does not exist.")
})

test("a JSON error's summary follows its message, so twg logged out says how to log in", () => {
  // twg 1.4.4 without a login: exit 77, this on stdout and a readable block on stderr.
  const stdout = JSON.stringify({
    ok: false,
    error: {
      code: 'AUTH_REQUIRED',
      kind: 'twg',
      mode: 'oauth',
      statusCode: 401,
      message: 'authentication required. No valid credentials found.',
      summary: "You're not signed in. Run `twg login --force` to authenticate with your Atlassian account.",
      remediation: { command: 'twg login --force', env: ['TWG_TOKEN', 'TWG_USER'] }
    }
  })
  assert.equal(
    cliFailureMessage('twg', { kind: 'failed', exitCode: 77, stdout, stderr: 'Error: authentication required. No valid credentials found.' }),
    "twg failed: authentication required. No valid credentials found. You're not signed in. Run `twg login --force` to authenticate with your Atlassian account."
  )
})

test("without a JSON error, twg's readable stderr block gives its error line, without the feedback URL", () => {
  const stderr = [
    "Error: Error in the JQL query: the field 'sprnt' does not exist.",
    '  Code:        TWG_TOOL_EXECUTION_FAILED',
    '  Status code: 400',
    '',
    'Feedback:',
    '  URL: https://feedback.example.com/?user=ana@example.com'
  ].join('\n')
  for (const stdout of ['', JSON.stringify({ ok: false, error: { code: 'TWG_TOOL_EXECUTION_FAILED', message: '' } })]) {
    const message = cliFailureMessage('twg', { kind: 'failed', exitCode: 1, stdout, stderr })
    assert.equal(message, "twg failed: Error: Error in the JQL query: the field 'sprnt' does not exist.")
  }
})

test('any other failure gives the first non-empty stderr line', () => {
  const stderr = '\nTo get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.\n'
  assert.equal(
    cliFailureMessage('gh', { kind: 'failed', exitCode: 4, stdout: '', stderr }),
    'gh failed: To get started with GitHub CLI, please run:  gh auth login'
  )
})

const NODE_CRASH = [
  'node:internal/modules/cjs/loader:1575',
  '  throw err;',
  '  ^',
  '',
  "Error: Cannot find module 'C:\\Program Files\\Example\\project'",
  '    at Module._resolveFilename (node:internal/modules/cjs/loader:1571:15)',
  '    at node:internal/main/run_main_module:33:47 {',
  "  code: 'MODULE_NOT_FOUND',",
  '  requireStack: []',
  '}',
  '',
  'Node.js v24.0.0'
].join('\r\n')

test('a Node.js crash on stderr gives its error line, not the stack location', () => {
  assert.equal(stderrReason(NODE_CRASH), "Error: Cannot find module 'C:\\Program Files\\Example\\project'")
  assert.equal(
    cliFailureMessage('orca', { kind: 'failed', exitCode: 1, stdout: '', stderr: NODE_CRASH }),
    "orca failed: Error: Cannot find module 'C:\\Program Files\\Example\\project'"
  )
})

test('typed and coded Node.js errors count as error lines', () => {
  assert.equal(stderrReason('file.js:3\n^\nTypeError: x is not a function\n    at y (file.js:3:1)'), 'TypeError: x is not a function')
  assert.equal(
    stderrReason('node:fs:12\n  throw e;\nError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string'),
    'Error [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string'
  )
})

test('without an error line, stack locations are skipped', () => {
  assert.equal(stderrReason('node:internal/x:10\n  throw err;\n  ^\nSomething broke\n'), 'Something broke')
  assert.equal(stderrReason('node:internal/x:10\n  ^\n'), 'node:internal/x:10')
  assert.equal(stderrReason(' \n'), null)
})

test('an error line keeps email addresses out of the message', () => {
  const stderr = 'node:internal/x:10\nError: No account for ana@example.com\n    at z (node:internal/x:10:5)'
  assert.equal(cliFailureMessage('gh', { kind: 'failed', exitCode: 1, stdout: '', stderr }), 'gh failed: Error: No account for [email]')
})

test('a failure with nothing on stderr gives the exit code', () => {
  assert.equal(cliFailureMessage('gh', { kind: 'failed', exitCode: 2, stdout: '', stderr: '  \n' }), 'gh failed with exit code 2.')
})

test('messages have email addresses removed and are cut to about 300 characters', () => {
  const withEmail = cliFailureMessage('orca', {
    kind: 'failed',
    exitCode: 1,
    stdout: JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'No access for ana.example+jira@example.co.uk here' } }),
    stderr: ''
  })
  assert.equal(withEmail, 'orca failed: No access for [email] here')

  const long = cliFailureMessage('gh', { kind: 'failed', exitCode: 1, stdout: '', stderr: 'x'.repeat(1000) })
  assert.equal(long.length, 300)
  assert.ok(long.endsWith('…'))
})

const mac = { platform: 'darwin', env: {}, home: '/Users/ana' }

function fakeExec(answers: Record<string, () => { stdout: string; stderr: string }>): { exec: Exec; tried: string[] } {
  const tried: string[] = []
  const exec: Exec = async (file) => {
    tried.push(file)
    const answer = answers[file]
    if (!answer) throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })
    return answer()
  }
  return { exec, tried }
}

test('run tries the next candidate only when the executable is not found', async () => {
  const { exec, tried } = fakeExec({ '/usr/local/bin/gh': () => ({ stdout: '[]', stderr: '' }) })
  const run = createRunCli(mac, exec)
  assert.equal(await run('gh', ['issue', 'list']), '[]')
  assert.deepEqual(tried, ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'])
})

test('run stops at the first candidate that fails for another reason', async () => {
  const { exec, tried } = fakeExec({
    gh: () => {
      throw Object.assign(new Error('Command failed'), { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' })
    },
    '/opt/homebrew/bin/gh': () => ({ stdout: '[]', stderr: '' })
  })
  const run = createRunCli(mac, exec)
  await assert.rejects(run('gh', ['issue', 'list']), (error) => {
    return error instanceof CliError && error.message === 'gh failed: To get started with GitHub CLI, please run:  gh auth login'
  })
  assert.deepEqual(tried, ['gh'])
})

test('run starts each tool from the home folder with the restored environment', async () => {
  const seen: Array<{ cwd: string; appData: string | undefined }> = []
  const exec: Exec = async (_file, _args, { cwd, env }) => {
    seen.push({ cwd, appData: env.APPDATA })
    return { stdout: '{}', stderr: '' }
  }
  const run = createRunCli(windows({}), exec)
  await run('orca', ['project', 'list', '--json'])
  assert.deepEqual(seen, [{ cwd: 'C:\\Users\\ana', appData: 'C:\\Users\\ana\\AppData\\Roaming' }])
})

test('run reports a missing tool when no candidate exists', async () => {
  const run = createRunCli(mac, fakeExec({}).exec)
  await assert.rejects(run('twg', []), (error) => error instanceof CliError && /TWG_CLI_COMMAND/.test(error.message))
})

test('run reports a timeout when the process is killed', async () => {
  const { exec } = fakeExec({
    orca: () => {
      throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' })
    }
  })
  const run = createRunCli(mac, exec)
  await assert.rejects(run('orca', ['project', 'list']), (error) => error instanceof CliError && error.message === "orca didn't answer in time." && error.timedOut)
})

test('a run that fails for another reason is not a timeout', async () => {
  const run = createRunCli(mac, fakeExec({}).exec)
  await assert.rejects(run('twg', []), (error) => error instanceof CliError && !error.timedOut)
})

test("a failed run carries the code of the tool's JSON error, and any other failure none", async () => {
  const failing = (stdout: string) =>
    createRunCli(
      mac,
      fakeExec({
        twg: () => {
          throw Object.assign(new Error('Command failed'), { code: 77, stdout, stderr: '' })
        }
      }).exec
    )
  const loggedOut = JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'authentication required.' } })
  await assert.rejects(failing(loggedOut)('twg', []), (error) => error instanceof CliError && error.code === 'AUTH_REQUIRED')
  await assert.rejects(failing('')('twg', []), (error) => error instanceof CliError && error.code === null)
  await assert.rejects(createRunCli(mac, fakeExec({}).exec)('twg', []), (error) => error instanceof CliError && error.code === null)
  assert.equal(jsonErrorCode(loggedOut), 'AUTH_REQUIRED')
  assert.equal(jsonErrorCode(JSON.stringify({ ok: false, error: { message: 'no code' } })), null)
  assert.equal(jsonErrorCode(JSON.stringify({ ok: true, error: { code: 'X' } })), null)
  assert.equal(jsonErrorCode('not json'), null)
})

test("a run bound to a paired server adds --environment to orca commands and leaves gh and twg as they are, and one bound to this machine changes none", async () => {
  const calls: unknown[] = []
  const run: RunCli = async (tool, args, options) => {
    calls.push([tool, args, options])
    return `${tool} answered`
  }
  const list = ['worktree', 'list', '--json']
  const onServer = runOnMachine(run, 'env-studio')
  assert.equal(await onServer('orca', list, { timeoutMs: 1000 }), 'orca answered')
  await onServer('gh', ['issue', 'list'], { timeoutMs: 2000 })
  await onServer('twg', ['jira', 'search'])
  await runOnMachine(run, null)('orca', list)
  assert.deepEqual(calls, [
    ['orca', ['worktree', 'list', '--json', '--environment', 'env-studio'], { timeoutMs: 1000 }],
    ['gh', ['issue', 'list'], { timeoutMs: 2000 }],
    ['twg', ['jira', 'search'], undefined],
    ['orca', ['worktree', 'list', '--json'], undefined]
  ])
  assert.deepEqual(list, ['worktree', 'list', '--json'])
})

test("bound to a paired server, gh or twg missing or logged out says it is this machine's, keeping its words and code; any other failure, and every one bound to this machine, is unchanged", async () => {
  /** What `tool` fails with, bound to `server`, when its process fails with `failure`, or isn't there without one. */
  const failureOf = async (tool: 'orca' | 'gh' | 'twg', failure: Record<string, unknown> | null, server: string | null) => {
    const fail = () => {
      throw Object.assign(new Error('Command failed'), { stdout: '', stderr: '', ...failure })
    }
    const error = await runOnMachine(createRunCli(mac, fakeExec(failure ? { [tool]: fail } : {}).exec), server)(tool, []).catch((thrown: unknown) => thrown)
    assert.ok(error instanceof CliError)
    return { message: error.message, code: error.code, timedOut: error.timedOut }
  }
  const twgError = (code: string) => ({ code: 77, stdout: JSON.stringify({ ok: false, error: { code, message: 'It failed.' } }) })
  for (const [tool, failure] of [
    ['gh', null],
    ['gh', { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' }],
    ['gh', { code: 1, stderr: 'non-200 OK status code: 401 Unauthorized body: "{}"' }],
    ['twg', null],
    ['twg', twgError('AUTH_REQUIRED')]
  ] as const) {
    const here = await failureOf(tool, failure, null)
    assert.ok(!here.message.includes('this machine'))
    assert.deepEqual(await failureOf(tool, failure, 'env-studio'), { ...here, message: `Kickoff runs ${tool} on this machine, not on the server. ${here.message}` })
  }
  for (const [tool, failure] of [
    ['gh', { code: 1, stderr: 'cannot use pull request search qualifiers' }],
    ['twg', twgError('TWG_TOOL_EXECUTION_FAILED')],
    ['twg', { killed: true }],
    ['orca', null]
  ] as const) {
    assert.deepEqual(await failureOf(tool, failure, 'env-studio'), await failureOf(tool, failure, null))
  }
})

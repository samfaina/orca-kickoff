// Jira through the connection saved in Orca's settings, with `orca jira search`. Orca has no cursor
// for it, so the only page is the first 100 tasks of each JQL query of the filter, of its whole list
// or of a tracker search, joined in query order.
import { CliError, unreadableOutput, type RunCli } from '../cli'
import { isRecord, text } from '../json'
import { orcaResult } from '../orca'
import { orcaOf, orcaSettingsOf, type PairedServer, type ProviderConfigs, type Task } from '../protocol'
import { jiraSearchJql, jiraTask, jqlQueryFailure, requireJql } from './jira'
import { searchEveryQuery } from './queries'
import type { Provider } from './types'

const LIMIT = 100

type Config = Required<ProviderConfigs>['jira-orca']

export const jiraOrca: Provider<Config> = {
  id: 'jira-orca',
  tracker: 'jira',
  label: 'Jira (Orca connection)',
  async list(run, { server }, config, request = {}) {
    const { filter, queries } = requireJql(request.filter)
    return searchEveryQuery(
      queries,
      (query) => search(run, config, jiraSearchJql(query.text, request.query)),
      (query, error) => jqlQueryFailure(filter, query, jiraConnectionFailure(error, config, server))
    )
  }
}

/** What `orca jira search` says both with no Jira connection and with a site that isn't connected
 *  (`docs/reference.md`). */
const NO_CONNECTED_SITE = 'No matching connected Jira site'

/** `error` from the Orca of the paired server `server`, saying to connect Jira there, by its name,
 *  when it lacks the connection. Any other failure, and every one of this machine's Orca, is
 *  `error` unchanged. */
function jiraConnectionFailure(error: unknown, { siteId }: Config, server: PairedServer | undefined): unknown {
  if (!server || !(error instanceof CliError) || !error.message.includes(NO_CONNECTED_SITE)) return error
  const message =
    siteId === ''
      ? `Jira isn't connected in ${orcaOf(server)}. Connect Jira in ${orcaSettingsOf(server)}, then reload the tasks.`
      : `The Jira site chosen in Project settings isn't connected in ${orcaOf(server)}. Choose another site in Project settings, or connect it in ${orcaSettingsOf(server)}.`
  return new CliError(message, false, error.code)
}

/** The tasks of one `orca jira search`, and whether there may be more than it answered. */
async function search(run: RunCli, config: Config, jql: string): Promise<{ tasks: Task[]; truncated: boolean }> {
  const args = ['jira', 'search', jql, '--limit', String(LIMIT), '--json']
  if (config.siteId !== '') args.push('--site', config.siteId)
  const issues = orcaResult(await run('orca', args))
  if (!Array.isArray(issues)) throw unreadableOutput('orca')
  // Counted before dropping unusable issues: 100 from Orca means there may be more.
  return { tasks: toTasks(issues), truncated: issues.length >= LIMIT }
}

export const JIRA_CONNECTION_ARGS = ['jira', 'connection', '--json']

/** The connected sites from `orca jira connection --json`: id and a name to show, the display
 *  name or else the site URL. Nothing else is read, because the answer holds the user's email. */
export function parseJiraSites(stdout: string): { id: string; name: string }[] {
  const result = orcaResult(stdout)
  const sites = isRecord(result) && Array.isArray(result.sites) ? result.sites : []
  return sites.flatMap((site) => {
    if (!isRecord(site) || !text(site.id)) return []
    return [{ id: text(site.id), name: text(site.displayName) || text(site.siteUrl) || text(site.id) }]
  })
}

function toTasks(issues: unknown[]): Task[] {
  return issues.flatMap((issue): Task[] => {
    if (!isRecord(issue)) return []
    const status = isRecord(issue.status) ? issue.status : {}
    const task = jiraTask({
      key: issue.key,
      url: issue.url,
      title: issue.title,
      description: text(issue.description),
      statusName: status.name,
      categoryKey: status.categoryKey,
      assignee: issue.assignee,
      labels: issue.labels,
      issueType: issue.issueType
    })
    return task ? [task] : []
  })
}

// The provider registry: one line per provider.
import type { RunCli } from '../cli'
import { providerConfig, type ProjectRef, type ProjectSettings, type ProviderConfigs, type ProviderId } from '../protocol'
import { withCutDescription } from '../template'
import { github } from './github'
import { jiraOrca } from './jira-orca'
import { jiraTwg } from './jira-twg'
import { linearOrca } from './linear-orca'
import type { PageRequest, Provider, TaskPage } from './types'

type Registry = { [K in ProviderId]: Provider<Required<ProviderConfigs>[K]> }

const PROVIDERS: Registry = { github, 'jira-orca': jiraOrca, 'jira-twg': jiraTwg, 'linear-orca': linearOrca }

export type ListTasks = (run: RunCli, project: ProjectRef, settings: ProjectSettings, request?: PageRequest) => Promise<TaskPage>

/** Lists tasks with provider `id`, using its stored configuration or its defaults, each with its
 *  description cut (`withCutDescription`), here for every provider. */
export function taskLister<K extends ProviderId>(id: K): ListTasks {
  const provider: Registry[K] = PROVIDERS[id]
  return async (run, project, settings, request) => {
    const page = await provider.list(run, project, providerConfig(settings, id), request)
    return { ...page, tasks: page.tasks.map(withCutDescription) }
  }
}

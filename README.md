# Kickoff

![Kickoff's name and icon, its features in a list, and its panel listing Jira tasks with a template menu, Run here and Start.](assets/cover.png)

An [Orca](https://github.com/stablyai/orca) plugin that lists the open tasks of the active project's tracker (GitHub Issues, Jira or Linear) in a side panel, and starts each one in its own worktree, linked to the task, with an agent and a prompt built from a template you write per project, or once for every project.

- **Your tasks in Orca's sidebar**, with their status, labels and assignees.
- **A linked worktree and an agent**, started for you in one click, or [run here](#run-here), in a worktree you already have.
- **Your own branch names**, apart from the worktree's: an optional [branch template](#branch) with a type per issue type, so branches follow your convention, such as Git Flow's.
- **[Prompt templates](#prompt-templates) that run your skills**, such as `/tdd {{task_key}}`, filled from the task's variables.
- **Agent, model and effort** per template, or changed on a task's card for its next launch.
- **[Filters](#filters)** in JQL, GitHub searches or Linear forms, with recipes such as board order.
- **No credentials**: it runs `gh`, `twg` and Orca's own Jira and Linear connections (see [Requirements](#requirements)).

Inspired by [rr235/orca-task-launcher](https://github.com/rr235/orca-task-launcher), which reads GitHub only.

## Screenshots

The panels are drawn with invented projects and tasks.

![Kickoff's panel listing Jira tasks: one started in its worktree, one starting, and one with a template menu, Run here and Start.](assets/screenshots/1-tasks.png)

![A task card with its agent choice open: Agent Claude, Model Opus 5.5, Effort High, and the launch arguments under them.](assets/screenshots/2-agent-choice.png)

![The Prompt templates view editing a global template that runs the /tdd skill with the task's key, title and description.](assets/screenshots/3-templates.png)

![The filter editor with three JQL queries: the open sprints, the future sprints, then the rest, each in rank order.](assets/screenshots/4-jira-filter.png)

![A new Linear filter whose query is chosen from lists: team, state, assignee, label, project and order.](assets/screenshots/5-linear-query.png)

![Project settings with Jira as the tracker, the default template, and a branch template with its types and preview.](assets/screenshots/6-project-settings.png)

## Requirements

- **Orca 1.4.277 or later.**
- For **GitHub** projects: the [GitHub CLI](https://cli.github.com) (`gh`), logged in with `gh auth login`.
- For **Jira**, one of:
  - Orca's own Jira connection, set up in Orca's settings; or
  - the [Teamwork Graph CLI](https://developer.atlassian.com/cloud/twg-cli/) (`twg`), logged in with `twg login`. `twg` reads Jira Cloud only.
- For **Linear**: Orca's own Linear connection, set up in Orca's settings (Settings › Integrations › Linear).

Kickoff holds no credentials of its own: it runs these tools, which already hold your login ([ADR-0001](docs/adr/0001-credentials-stay-in-external-tools.md)). Windows is the main platform; macOS and Linux are supported but less tried.

## Installation

```sh
orca plugin install samfaina/orca-kickoff
```

Kickoff runs a worker with your account's access, so Orca asks you to approve it: the first command fails with `approval_required` and prints the same command with `--approve <fingerprint>` to run next. Orca installs the plugin as `samfaina.kickoff`.

With no version, Orca installs the newest [release](https://github.com/samfaina/orca-kickoff/releases); `samfaina/orca-kickoff@v0.1.0` installs a given one. `orca plugin update samfaina.kickoff` moves to the newest release.

Kickoff looks each tool up on your `PATH`, then at its usual install folder. If one lives elsewhere, set `ORCA_CLI_COMMAND`, `GH_CLI_COMMAND` or `TWG_CLI_COMMAND` to its full path.

## Usage

Open the **Kickoff** panel from its icon (a lightning bolt) in Orca's right sidebar, and select a worktree in Orca: the panel lists the open tasks of that worktree's project. The worktree can be on this machine or on a [paired server](#projects-on-a-paired-server).

- **A project with a GitHub repository** lists its open issues with no setup, through its first [filter](#filters), **Open**.
- **Any other project** opens **Project settings** by itself. Choose a tracker:
  - **GitHub**, for a project whose repository Orca knows.
  - **Jira (Orca connection)**: the site, when Orca is connected to more than one (Orca's default site otherwise).
  - **Jira (twg)**: optionally `twg`'s site and profile.
  - **Linear (Orca connection)**: the **Workspace**, when Orca is connected to more than one (**Orca's selected workspace** otherwise, the one Orca reads). A chosen workspace that is no longer connected stays chosen, marked *(not connected)*, and the list says so until you choose another.

  On Jira, the **Jira project key** is the key of the Jira project the tasks are in, such as `WEB`. It starts empty, is never guessed from your JQL, and is stored trimmed and upper-cased. [Filters](#filters) and [prompt templates](#prompt-templates) name it as `{{jira_project}}`.

  On Linear, the **Linear team key** is the team the tasks are in, chosen among the workspace's teams, or **None**, the default, for a project that reads several teams. It is stored trimmed and upper-cased, and a stored key the workspace no longer has stays chosen, marked *(not found)*. [Filters](#filters) take it as **This project's team**, and [prompt templates](#prompt-templates) name it as `{{linear_team}}`.

  **Done** shows the project's tasks: those of its first [filter](#filters), **Tasks** on Jira, **Assigned to me** on Linear and **Open** on GitHub. The gear in the panel's header opens Project settings again later, and **Done** goes back to the list, loading it again when a tracker setting changed.

Each task shows as a card with its key and title, then its labels, after its status on Jira and Linear, then its assignees, if any. **Start** (the play button):

1. creates a worktree named after the task's key and up to four words of its title, without bracketed tags such as `[FE]` (see [Branch](#branch)), such as `web-12-add-dark-mode` for Jira's `WEB-12` "[FE] Add dark mode", `eng-12-add-dark-mode-to` for Linear's `ENG-12` "Add dark mode to settings", or `issue-42-add-dark-mode` for GitHub's `#42`; its git branch comes from the [branch template](#branch) of the branch settings the project uses, its own or the [global](#global-branch-settings) ones, or, without one, Orca names it;
2. links it to the task in Orca, so Orca shows the task on the worktree, and an agent in it finds a Linear issue with `orca linear issue --current`;
3. launches the agent chosen for the task in it, with the prompt filled from the chosen template.

Creating the worktree can take a minute. Once it exists, the card also shows the worktree, as a link that opens it, under the labels, and the agent running in it, under the assignees, and the task can't be started again, but it can be [run here](#run-here), in that worktree.

Every card has a launch row with the template `Select` (with two templates or more) and two buttons, or only Run here once the task is started:

- The template `Select` takes the space the rest of the row leaves.
- **Run here** (the terminal button) launches the agent without a new worktree: in the task's worktree once it is started, otherwise in the worktree you selected in Orca (see [Run here](#run-here)). Its tooltip says where: *Run in web-12-add-dark-mode*, or *Run here, in the selected worktree*.
- **Start** (the play button), at the end of the row, as above, until the task is started.

Both buttons look the same, whichever template is chosen. Every card offers Run here, and every card that offers Start offers Run here too: both always launch an agent.

Under the launch row, a closed summary says what the task's next Start or Run here launches: the agent by the name Orca gives it, or *Orca default (Claude)*, named after the agent Orca marks default (*Orca default (not set)* when none is), then the model and the effort when named, such as *Claude · Opus 5.5 · High*. It starts at the chosen template's agent choice (see [The Prompt templates view](#the-prompt-templates-view)). Opened, it shows the same **Agent**, **Model** and **Effort** as the Prompt templates view, with the same rules, and under them the arguments the launch passes Orca, such as `--agent claude --model claude-opus-5-5 --effort high`, or, in red, why it would fail, such as a model that isn't available. A card not started also warns when a Start would fail where a Run here wouldn't, as with OpenCode and a model. The models are those of the place the task launches in: its task worktree's once started, else the selected worktree's.

What you choose there is the agent, model and effort that task's Start and Run here launch. It stays while the panel is open, also after a Run here, so the task can be run here again with it, and it is never saved to the template: when the panel opens again, when its agent is no longer available, when you choose the template's own choice again, or when you choose another template on the card, the card is back on its template's choice. A summary you open stays open while the panel is open, through a reload and **Load more**; every card starts closed. While a Start or a Run here of the task is under way, its spinner takes the place of the launch row and the summary. Where Orca's agents can't be read, or there are none, the card shows no summary, and the task launches its template's choice.

**Project settings** also hold, under **Start**:

- **Default template**: the [prompt template](#prompt-templates) a Start or a Run here uses unless you choose another on a task's card. A change saves itself like the other settings. **Manage templates**, beside it, opens the [Prompt templates](#the-prompt-templates-view) view; **Cancel** and **Save** there come back to Project settings.

Under **Branch**, they hold how a Start names its git branch, or say that the project uses the global branch settings (see [Branch](#branch)).

At the very bottom, Project settings show which Kickoff runs: `Kickoff 0.6.0`, or `Kickoff 0.6.0 · development` for Kickoff loaded with `orca plugin dev load` straight from a folder you are working on, whose version can match a release's. Say it when you report a problem. After it, **★ Star on GitHub** opens Kickoff's repository in your browser, where you can star it; it shows alone while the version isn't known.

**Filters**, above the list and open at first, holds the filter row and the **Search tasks** field; closed, it says the filter listed and the words typed. The field narrows the loaded tasks as you type, by key, title or label. **Enter** (or **Search in GitHub** / **Search in Jira** / **Search in Linear**) asks the tracker instead, for the tasks of the same list that match your words, including those not loaded yet. Linear matches the words as one phrase of the title or description, not the task key: `dark settings` doesn't find "Add dark mode to settings". **Clear search** goes back to the list.

GitHub lists up to 100 tasks per query, and Orca's Jira connection up to 100 per JQL query, and both say so when there are more. With `twg` and Linear, a page holds up to 50 tasks, filled from each query in turn, and **Load more** reads the next one.

### Run here

Some templates run a skill that creates its own linked worktree, such as one that ships tickets with Orca workers and runs `orca worktree create --issue <n>` itself. A Start would create a worktree first, so the task would get two, and the agent would run in the first for nothing. **Run here**, the terminal button before Start on the card, hands the filled prompt to a new agent in a worktree that already exists, as it is: the worktree selected in Orca's sidebar, for a task that has not been started.

Once a task is started, Run here launches in its task worktree instead, whichever worktree is selected, so you can triage a task with one template and then implement it with another in the same worktree. Its card keeps the template `Select`, Run here, without Start, and the summary of its agent choice, with the models of its task worktree's place.

A Run here:

1. checks that the worktree the card showed is still where the task runs: for a started task, that the worktree is still its task worktree; otherwise, that a worktree is selected, that it belongs to the listed project, and that the task has not been started since. A check that fails launches nothing and says why, and when the card no longer matches Orca, asks you to reload the tasks: a Run here never falls back to the other worktree;
2. checks that the agent chosen for the task gives an agent, where that worktree is set up;
3. fills the prompt from the chosen template, with `{{branch}}` that worktree's current branch, only as text;
4. launches the agent chosen for the task there, in a new tab that Orca shows, and that worktree becomes the selected one (not on a [paired server](#projects-on-a-paired-server)). An agent already running there keeps running beside it.

The template and the agent choice start as on any card: the ones you chose on it while the panel is open, else the default template and that template's agent choice. Kickoff doesn't remember which template a Start or a Run here used.

While it runs, the card says *Running … here*. A failure shows on the card, as a failed Start does. It creates no worktree, no branch and no link, and Kickoff keeps no record of it, so the task can be run here again, or, if it was not started, started. When the launched skill creates a worktree linked to the task, the card shows it as started.

### Projects on a paired server

When Orca is connected to a paired server, another machine's Orca, Kickoff also works with the projects on it. Select one of the server's worktrees in Orca's sidebar: the panel lists that project's tasks, with the server's name in a pill beside the project's. You don't need a checkout of the repository on this machine, nor Kickoff on the server.

- **Start** creates the worktree, its branch and its agent on the server, where the worktree you selected there is set up, and links it to the task. The agents, models and efforts offered are the server's. The new worktree appears in Orca's sidebar: select it there to go to it, since Orca can't bring a server's worktree to the front from a panel. So the card shows its name as text, not as a link.
- **Run here** launches the agent on the server: in the task's worktree there once it is started, otherwise in the worktree you selected on the server. Kickoff doesn't go to the new agent, and the selected worktree stays as it was: the agent appears in Orca's sidebar.
- **Logins**: `gh` and `twg` run on this machine, with its login, and the panel says so when one is missing or logged out. Jira and Linear through Orca use the server's connection, so connect them in Orca on the server: the Jira sites and the Linear workspaces, teams, states, labels and projects you can choose in Project settings and in the filter editor are the server's.
- **When the server can't be reached**, because it is off, its Orca is closed or the network doesn't get there, the panel says which server and why. The tasks already loaded stay in view, with Start and Run here off, and the panel goes back to normal by itself once the server answers. If the server's Orca is too old, the panel asks you to update it there.
- **Settings** are kept on each machine: the ones used are this machine's, and the server's own Kickoff, if it has one, doesn't see them. A repository on GitHub that is on both machines uses the same Project settings here for both copies.
- **The same task can be started once on each machine.** The panel shows a task as started only by the worktrees of the machine it lists, so it doesn't say that the task is already started on another.

Projects on an SSH host are a different thing, since their worktrees belong to this machine's Orca. Kickoff may work with them, but nobody has tested it.

### Filters

A filter is a named way to ask the tracker for the project's tasks, made of one or more queries in order: JQL queries on Jira, GitHub issue searches on GitHub, Linear queries on Linear. A project can have several, for example the board's tasks in board order and the tasks assigned to you, its own and the [global](#global-filters) ones, and each tracker keeps its own.

- A Jira project starts with one, **Tasks**, whose query is `assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`.
- A GitHub project starts with one, **Open**, whose query is `is:open`: its open issues, as before filters.
- A Linear project starts with one, **Assigned to me**: the open issues assigned to you, those in triage and backlog included.

The filter row, in **Filters** above **Search tasks**, shows the filter listed, with ✎ to edit it and **+** to add one. It lists the project's own filters first, then the global ones, marked **(Global)**. Choosing another filter loads its tasks from the tracker, keeping the words in **Search tasks**; the panel opens on the filter shown last. Both Jira providers list the same filters.

✎ and **+** open the filter editor in place of the list. On Jira, **+** first asks what the new filter starts from:

- **Custom**: one blank query.
- **Board order**: a Jira project's tasks in board order. It asks for the Jira project key (typed, such as `WEB`; required, starting as the project's own when it has one), whose tasks (**Mine**, **Mine or unassigned**, the default, or **Anyone**) and the statuses to leave out, and writes three queries: the open sprints in rank order, then the future sprints, then the rest. With `WEB`, *Mine or unassigned* and `Done, Closed, To validate`, the first is `project = WEB AND sprint in openSprints() AND (assignee IS EMPTY OR assignee = currentUser()) AND status NOT IN ("Done", "Closed", "To validate") ORDER BY Rank ASC`. While the answer is the project's Jira project key, ignoring case, the queries say `project = {{jira_project}}` instead.
- **My open tasks**: asks for the statuses to leave out and writes one query; with the first answer, `Done`, it is `assignee = currentUser() AND status NOT IN ("Done") ORDER BY updated DESC`.

The statuses to leave out are names separated by commas, starting as `Done`; with none, the queries keep every status. Status names are used rather than status categories, because a workflow's statuses such as *To validate* don't map to one. A wrong Jira project key shows as the query's error when the filter lists its tasks. **Continue** opens the filter editor on the new filter, named after its recipe, with the queries written for you to change before saving; the answers are not kept.

A new filter is named **Filter 2**, **Filter 3**…, or after its recipe, the first name no filter has. In the editor:

- **Name**: not empty, and unique among the project's own filters on the tracker, or among the global ones, ignoring case.
- **Global**: whether the filter is global (see [Global filters](#global-filters)).
- **JQL**, **JQL 2**… on Jira, **Query**, **Query 2**… on GitHub: the list shows the tasks of the first query, then those of the next that the earlier ones didn't list, each in the tracker's order; a blank query is kept and skipped. **Add JQL** (**Add query**) adds a query and the trash can removes one. A query can span several lines.
- **Linear query**, **Linear query 2**… on Linear: Linear has no query language, so each one is a form whose values you choose rather than type, and a typo can't turn into an empty list. **Team** is **Any team**, **This project's team** (the project's Linear team key, stored as `{{linear_team}}`) or one of the workspace's teams; **State** is **Open** (any state but done or canceled) or one of the team's states; **Assignee** is **Me**, **Unassigned** or **Anyone**; **Label** is **Any label** or one of the team's labels; **Project** is **Any project** or one of the workspace's Linear projects, with any team; **Order** is **Recently updated first** or **Recently created first**. Without a team, State stays **Open** and Label **Any label**, and choosing **Any team** puts them back; a state or label stored without a team shows, and can only be put back. The teams and Linear projects are read from Orca's Linear connection when the editor opens, and a team's states and labels then and when you choose the team; the form says while they load or when they can't be read. With no teams listed, it says that Linear may not be connected. A stored team, state, label or project the workspace or team no longer has stays chosen, marked *(not found)*. **Add query** adds a query with every default, and a blank one stored by hand, which never runs, opens as one with every default, which does.
- On GitHub and Linear, a new filter can start from a recipe, which writes the filter's name and queries for you to change before saving. On GitHub: **Open** (`is:open`) or **Assigned to me** (`is:open assignee:@me`). On Linear: **Assigned to me** (the open issues assigned to you), or **Team open** (a team's open issues: **This project's team** when the project has a Linear team key, else with the team left for you to choose).
- **Save** (or **Ctrl+Enter**, **Cmd+Enter** on macOS, in a query, or in the name on Linear, where **Enter** does too) stores the filter, goes back to the list and loads it. **Cancel** goes back without storing anything.
- **Delete filter**, clicked twice, removes the filter; a project keeps at least one on its tracker, own or global.

A JQL query can name the project's Jira project key as `{{jira_project}}`, spaces inside the braces allowed, so two projects with the same workflow can use the same queries: `project = {{jira_project}} ORDER BY Rank` lists each project's own tasks. It becomes the key each time the query runs, for the list, **Load more** and a tracker search; the filter keeps it as written. In a project without a Jira project key, a filter that names it runs none of its queries, and the list says *This filter uses {{jira_project}}. Set the Jira project key in Project settings.* Filters that don't name it list as usual. GitHub searches run as written: they are already limited to the project's repository.

On Linear, a Linear query whose team is **This project's team** runs with the project's Linear team key as its team, in the same way: for the list, **Load more** and a tracker search, while the filter keeps `{{linear_team}}`. Its states and labels are those of the key's team. In a project without a Linear team key, a filter with such a query runs none of its queries, and the list says *This filter uses {{linear_team}}. Set the Linear team key in Project settings.*

A GitHub query is any issue search, such as `label:needs-triage`, `assignee:@me` or `label:bug OR label:ui`. Kickoff runs it as `gh issue list --state open --search "(<query>) is:open"`, so it lists open issues only, even with `is:closed`; `is:pr` fails, since gh lists issues only. A malformed query lists nothing rather than failing: GitHub answers it with no issues.

A query the tracker rejects names its filter and its place in it, such as `Board: JQL query 2 failed: …` on Jira or `Mine: Query 2 failed: …` on GitHub, and the panel opens the filter editor on that filter. A filter whose queries are all blank opens it too. Any other failure, such as a missing `twg` or `gh` login or Jira connection, shows the tool's own message and opens Project settings. Without a Linear connection in Orca, the message says to connect Linear in Orca's settings. Settings stored before filters, with JQL in Project settings, become one filter, **Tasks**, with those queries.

### Global filters

A filter is either the project's own or **global**: kept once, apart from every project's settings, and offered in every project on its tracker. A global Jira filter is offered in every Jira project, through either Jira provider, and in no GitHub or Linear project; a global GitHub filter in every GitHub project, and a global Linear filter in every Linear project. A global filter can be the filter shown.

- **Names**: no two of a project's own filters on a tracker share a name, nor two global ones on that tracker, ignoring case. An own filter and a global one may share one; the mark tells them apart.
- **The Global switch**, in the filter editor, moves a filter between the two groups. Turned on, the filter leaves the project and becomes global at once, and stays the filter shown. Turned off, a bar first asks to confirm, since *Other projects will stop offering it*; **Confirm** moves it to the active project only, and other projects that showed it fall back to their first filter. A move whose name the other group already has is refused with a message, and changes nothing. On a new filter, the switch says where **Save** stores it.
- **Edits and Delete**: editing a global filter changes it in every project on its tracker. Deleting one deletes it in every project, as its Delete bar says. A filter can be deleted while the active project lists at least one other on that tracker, own or global.
- **The initial filter**: a project lists **Tasks** (or **Open**, or **Assigned to me**) only while it has no filter of its own on the tracker and there is no global one there. The first global filter, saved from a project that listed only the initial one, keeps it in that project as one of its own.
- **`{{jira_project}}`**: a global Jira filter is the same in every project, so it should name the Jira project as `{{jira_project}}`. When its queries name the active project's Jira project key literally, as `project = WEB`, the editor says *This filter names WEB. Use {{jira_project}} so each project lists its own tasks.*, and **Use {{jira_project}}** replaces those keys in the queries for you to save. The hint blocks nothing.
- **`{{linear_team}}`**: likewise, a global Linear filter should take **This project's team** as a Linear query's team. When a query's team is the active project's Linear team key, such as `ENG`, the editor says *This filter names ENG. Use {{linear_team}} so each project lists its own tasks.*, and **Use {{linear_team}}** makes those queries' team **This project's team** for you to save.

## Prompt templates

A template is the text the agent gets as its prompt. `{{name}}` is replaced by the variable's value; spaces inside the braces are fine, and an unknown name is left as it is. An empty template gives the task's URL. A new template starts as `Complete {{task_key}}: {{task_url}}`.

| Variable | Value |
| --- | --- |
| `{{task_key}}` | The task key, such as `WEB-12` or `#42`. |
| `{{task_title}}` | The task's title. |
| `{{task_url}}` | The task's link in the tracker. |
| `{{task_description}}` | The task's description as plain text (Markdown on Linear), cut to 4000 characters. |
| `{{task_status}}` | The status as the tracker shows it, such as `In Progress`; `Open` on GitHub. |
| `{{tracker}}` | `github`, `jira` or `linear`. |
| `{{repo}}` | The project's repository (`owner/name`) when Orca knows it, else the project's name. |
| `{{branch}}` | The new worktree's git branch from the [branch template](#branch) the project uses, such as `feature/WEB-12__add-dark-mode`; without one, the worktree's name, such as `web-12-add-dark-mode`. It doesn't include a `-2` Orca may add to a taken branch, since the prompt is filled before the worktree is created. In a [Run here](#run-here), the current branch of the worktree it launches in, the task worktree or the one selected in Orca, or nothing when it has none. |
| `{{jira_project}}` | The project's Jira project key, such as `WEB`, set in Project settings; empty when it has none. |
| `{{linear_team}}` | The project's Linear team key, such as `ENG`, set in Project settings; empty when it has none. |

A filled prompt over 30 000 characters makes Start and Run here fail, since the Windows command line holds about 32 000.

To run a Claude Code skill, start the template with its command, for example:

```text
/tdd {{task_key}}: {{task_title}}

{{task_description}}
```

Only blank lines may come before the command, and the worktree the agent runs in must see the skill: a plugin installed with `local` scope is not seen in a new worktree on Windows, while `user` scope is.

### The Prompt templates view

A project can have several prompt templates, each with a name, its own and the [global](#global-templates) ones. **Prompt templates** (the layers button in the panel's header, between Reload tasks and Project settings) and **Manage templates** in Project settings open the view in place of the panel, on the default template. **Cancel** and **Save** go back where it was opened from: the task list or Project settings.

- **Template**, under the title, chooses the template to edit, among every template of the project, its own first, then the global ones, marked **(Global)**; **+** beside it starts a new one. Choosing another, or **+**, while the form has changes not saved yet, asks first in the bar at the bottom: *Discard your changes to …?* **Keep editing** keeps them; **Discard** opens the other one. Without changes it opens at once.
- **The form**: **Name**, the **Global** switch, the **Default template** switch, **Text**, the **Variables**, the **Agent** with its **Model** and **Effort**, the launch arguments, and how to run a skill.
- **Agent**: the agent a Start or a Run here with this template launches unless you choose another on a task's card. **Orca default**, which shows the name of the agent Orca marks as its default, or "(not set)"; or each agent Orca can start where the worktree selected in Orca is set up (its project host setup), by name. A new template starts on Orca default. There is no "No agent": every Start and Run here launches an agent (to create a linked worktree with no agent, use Orca itself). Kickoff reads the list from `orca agent installed` each time the view opens and each time it loads the tasks, as on Reload, and again when another place's worktree is selected or a task worktree shows up in a place it hasn't read, so an agent turned off in Orca's Settings → Agents leaves the list. A chosen agent that is no longer available stays chosen, marked "(not available)". If Orca's agents can't be read, the choice offers only Orca default and the agent already chosen, and says so. A global template has one agent for every project.
- **Model** and **Effort**, under the Agent: **Default**, which leaves it to Orca's settings for that agent (Settings → Agents) or the agent's own, or one of the models Orca lists for the agent where the worktree selected in Orca is set up (`orca agent models`), by Orca's label, and one of the chosen model's efforts. Model offers only Default while the Agent is Orca default, and Effort only Default while the Model is Default, or when Orca doesn't know the model's efforts. Choosing another agent sets both back to Default, and choosing a model that lacks the chosen effort sets the effort back to Default. Both are hidden for an agent that can't be given a model, or with an Orca older than 1.4.288, unless the template already names a model, which they then let you set back to Default. They are disabled at Default while Kickoff reads the models. A chosen model or effort Orca no longer lists stays chosen, marked "(not available)".
- **Launch arguments**, under them: the flags a Run here with this template passes Orca, such as `--agent claude --model claude-sonnet-5-5 --effort low`, or, in red, why it would fail. Default passes no `--model` or `--effort`. A Start passes the same, except that a Start of OpenCode with a model fails, as a note under the arguments says: Orca can't give OpenCode a model while it creates the worktree, so choose Default, or start the task and then Run here. A Start or a Run here whose model or effort Orca no longer lists fails, asking you to choose another; when the models can't be read, they go to Orca as they are.
- **Save** stores the name, the text, the agent with its model and effort, Global and Default template at once, in one write, and leaves the view; it waits while the bar at the bottom asks a question. **Cancel** drops all of it.
- **Default template**: on, **Save** makes the template the project's default. On the current default it is on and can't be turned off: the default changes by turning it on in another template.
- **Delete template**, in the bar at the bottom, which stays in place while the form scrolls, removes the template after a second click, and the view shows the default template. A project keeps at least one template, own or global. Deleting the default template makes the first one listed the default.

Closing the panel, or changing the active project, drops what wasn't saved.

Where a task launches: a project can be set up in more than one place, such as a Windows checkout and a clone in WSL, each with its own agents. A Start creates its worktree where the selected worktree is set up and checks its agent there; a Run here checks it where the worktree it launches in is set up. A task's card offers the agents of the place its next Start or Run here launches in: its task worktree's once started, else the selected worktree's. If the selected worktree is in another project and the task's project is set up in more than one place, a Start launches nothing and asks you to select a worktree of that project. A Start or a Run here with Orca default fails with a message when Orca has no default agent, and one with an agent that isn't available fails before asking Orca: choose another on the task's card or in the prompt template. Where Orca can start no agent at all, such as a WSL clone with none installed, a Start or a Run here there fails and says so, whatever agent is chosen.

Projects set up with an earlier Kickoff chose one agent in Project settings. Kickoff moves it into each of the project's own templates that names no agent, and into its "Default" template when it stored none and there are no global templates, and drops it from Project settings. Global templates keep Orca default. A project that kept "No agent" or Orca default moves nothing.

### Global templates

A prompt template is either the project's own or **global**: kept once, apart from every project's settings, and offered in every project. The default template and the template on a task's card list the project's own first, then the global ones, each group in its order, the global ones marked **(Global)**. A global template can be a project's default template.

- **Names**: no two of a project's own templates share a name, nor two global ones, ignoring case. An own template and a global one may share one; the mark tells them apart.
- **The Global switch**, in the [Prompt templates](#the-prompt-templates-view) view, says where **Save** stores the template, and **Save** moves it between the two groups; **Cancel** leaves it where it was. Made global, the template leaves the project; the project's default template and the templates chosen on its cards keep pointing at it. Turning it off first asks in the bar at the bottom, since *Other projects will stop offering it*; **Keep global** keeps it on and **Confirm** turns it off, and **Save** then moves it to the active project only, and other projects whose default template it was fall back to their first. A move whose name the other group already has is refused on **Save** with a message, and changes nothing.
- **Edits and Delete**: editing a global template changes it in every project. Deleting one deletes it in every project, as its Delete bar says; a project whose default template it was falls back to its first. A template can be deleted while the active project lists at least one other, own or global.
- **"Default"**: a project lists the template "Default" only while it has no template of its own and there is no global one. A new project starts with the global templates. The first global template, saved from a project that listed only "Default", keeps "Default" in that project as one of its own.

## Branch

The **Branch** section of Project settings holds the project's **branch settings**: the branch template, the branch types with their fallback, and the title exclusion pattern. They name the git branch a Start creates, and the title exclusion pattern the worktree's words. They never change the start of the worktree's name, which is the task's key. A project uses its own branch settings or the [global](#global-branch-settings) ones, never a mix.

- **Branch template**: empty at first, and then Orca names the branch, with its own branch prefix setting. Set, a Start passes the filled-in template to Orca, which uses it as it is. Its variables use the prompt templates' `{{name}}` syntax:

  | Variable | Value |
  | --- | --- |
  | `{{task_key}}` | The task key: `WEB-12` on Jira, the identifier `ENG-12` on Linear, `42` on GitHub (no `#`). |
  | `{{task_slug}}` | Up to four words of the title, without what the title exclusion pattern removes: accents folded, lower-cased, joined by `-`, such as `add-dark-mode`. |
  | `{{branch_type}}` | The task's branch type, from the table below. |

  Anything else is written as it is, such as your initials: `{{branch_type}}/{{task_key}}__{{task_slug}}--AB` gives `bugfix/WEB-12__add-dark-mode--AB` for the Jira bug `WEB-12` "[FE] | [Mobile][Widgets] Add dark mode".
- **Branch types**: a table of Jira issue types, typed as the tracker shows them, such as `Bug` → `bugfix` and `Story` → `feature`, matched ignoring case, with **Add branch type** and the trash can to remove a row, then a **Fallback branch type**. A row with either side empty counts as none. A type not in the table, a task with no type, and every GitHub and Linear task get the fallback.
- **Title exclusion pattern**: a regular expression, `\[[^\]]*\]` at first, which removes bracketed tags such as `[FE]` anywhere in the title. Every match, ignoring case, is removed before `{{task_slug}}` and the worktree's name are made, keeping the words on either side apart. Empty, it removes nothing. When it would leave no words, the whole title is used.
- **Preview**: the branch and the worktree's name a Start of the first loaded task would get, or of an example task, `WEB-12` "[FE] | [Mobile] Add dark mode", a Story, when none is loaded. It sits in the bar under Project settings, so it stays in view while you edit any field of the section.

The section saves itself as you type, like the rest of Project settings, but not while it has one of these problems, keeping what it saved last. It marks the field to fix, says why under it, and names that field in a bar under Project settings that stays in view however far you scroll:

- fixed text in the template that git can't hold in a branch name: a space, one of `~^:?*[\`, `..`, `@{`, a part (between `/`) that starts with `.` or ends with `.lock`, or a leading `-`;
- a title exclusion pattern that isn't a valid regular expression;
- a template that uses `{{branch_type}}` while the fallback is empty, which the fallback fixes.

A Start checks the filled-in branch the same way, for a branch type git can't hold, such as one with a space, and refuses with a message. The preview shows that message under its branch, unless the section already has one of the problems above, which says the same. A branch that is already taken is left to Orca, which tries `<branch>-2`, `-3` and so on.

### Global branch settings

The branch settings can be **global**: kept once, apart from every project's settings, and used *instead of* a project's own by every project that has none of its own, on every tracker alike. A team whose projects all name their branches the same way sets that up once.
 A Start, `{{branch}}` and the preview use the branch settings the project uses.

- **Which ones a project uses**: once the Global switch below has been used in a project, the project says which: its own or the global ones. Until then, a project that stores any branch setting of its own, even an empty template, uses its own; one with none uses the global ones, if there are any. While there are no global branch settings, a project with none of its own names branches as before: Orca names the branch, and the title exclusion pattern is the initial one.
- **The Global switch**, at the top of the Branch section, is on while the project uses the global branch settings. While there are none, it is off, even in a project with none of its own, so typing in the section never makes global ones.
  - **On, with none global yet**: a bar under Project settings first asks, since *Projects without their own branch settings will name branches this way*; **Make global** makes the section, as shown, the global branch settings, and the project uses them. It waits for a section git can hold, and the bar says so.
  - **On, with global ones**: when the project's own are the same, it just switches. Otherwise the bar asks, since *This project's own branch settings are discarded*; **Use global** drops them, and **Keep own** keeps them.
  - **Off**: the project gets a copy of the global branch settings as its own at once, since none of its branches change, and a note says so. Later edits change only that project.
- **Editing them**: while the switch is on, the section shows and edits the global branch settings, and a warning stays in view under Project settings: **Editing the global branch settings.** *Changes how every project that uses them names the branches and worktrees of its next Starts. Task worktrees already started keep their branches.* Orca never renames a branch it didn't name itself (`docs/reference.md`, `orca worktree create`). The warning gives no count of projects, since projects Kickoff has never opened use them too.
- **No deleting**: once stored, the global branch settings are only edited.

Each of Make global, Use global and turning the switch off writes the project's settings and the global branch settings together, in one write, so a project is never left with neither. A write that fails changes nothing and says why.

## Providers

A **provider** is the code that reads one tracker through one tool. Each lives in its own file under `src/providers/`:

| Provider | Tracker | Tool | Pages |
| --- | --- | --- | --- |
| `github` (`github.ts`) | GitHub Issues | `gh issue list --search` | No: the first 100 per query |
| `jira-orca` (`jira-orca.ts`) | Jira | `orca jira search` | No: the first 100 |
| `jira-twg` (`jira-twg.ts`) | Jira | `twg jira workitem query` | Yes, 50 at a time |
| `linear-orca` (`linear-orca.ts`) | Linear | `orca linear list-issues` | Yes, 50 at a time |

Every provider turns its tool's output into the same `Task` shape, so the panel and the templates never know which one a task came from.

### Adding a provider

For a tracker Kickoff already knows (another way to read Jira, say), adding a provider takes four things:

1. **A provider file** in `src/providers/`, exporting a `Provider` (`src/providers/types.ts`): an `id`, a `tracker`, a `label`, and `list(run, project, config, request)`, which answers one page of open tasks. `run` runs a CLI and is passed in, so the provider's tests run nothing. Keep parsing and argument building in pure functions, tested against real-shaped output with invented data.
2. **A line in the registry**, `src/providers/index.ts`.
3. **A configuration entry**: the id in `ProviderId` and `PROVIDER_TRACKERS`, and its settings in `ProviderConfigs`, `readProviderConfigs` and the defaults of `providerConfig`, all in `src/protocol.ts`.
4. **Its panel settings**: an entry in `PROVIDER_OPTIONS` and the fields its configuration needs in `TrackerFields`, in `src/panel.tsx`.

The type check points at most of these once the id is added to `ProviderId`. A provider for a new tracker, such as GitLab, as Linear was, also adds the tracker to `TrackerId` and `PROVIDER_TRACKERS`, with the filter a project starts with in `INITIAL_FILTERS` (`src/protocol.ts`), the recipes its filter editor offers a new filter in `RECIPES` (`src/filter.ts`), says how its worktrees are named and read back (`src/naming.ts`), how a Start links the worktree to the task and how a linked worktree is found (`src/orca.ts`), and how the panel names the tracker and its queries, in `TRACKER_NAMES` and `QUERY_WORDING` (`src/panel.tsx`).

## Known limitations

- **The same task can be started in two projects.** Kickoff looks for a task's worktree in the active project only, so two Orca projects that read the same tracker can each start it.
- **A renamed worktree without an Orca link isn't found.** A worktree counts as started for a task when Orca links it to the task, or, as a fallback, when its name starts with the task's key (`web-12-…`, `issue-42-…`). A worktree that has no link and was renamed is seen by neither.
- GitHub lists at most 100 tasks per query, and Orca's Jira connection at most 100 per JQL query; a tracker search with them gives at most as many results: narrow the filter's queries, or refine the search. Only `twg` and Linear page, 50 tasks at a time, filled from each query in turn.
- **OpenCode can start on its built-in default model.** If OpenCode loads your model's provider at run time, as it does for a custom provider in its config, OpenCode 2.6.0 can send the prompt before that provider is ready. The prompt then goes to OpenCode's built-in default model, and fails if that model isn't allowed. This is a bug in OpenCode, and passing a model doesn't avoid it. In the OpenCode tab, choose your model and send the prompt again. See [OpenCode and a provider that loads late](docs/reference.md#opencode-and-a-provider-that-loads-late).
- On Windows, Kickoff gives the tools the default `APPDATA` folder, which Orca leaves out of the worker's environment. If yours is redirected elsewhere, the tools can't find their login or Orca.

## Development

There is no build step and no dependency: Orca loads the TypeScript as it is. `docs/reference.md` holds the facts about Orca, `gh` and `twg` that the code relies on, and `GLOSSARY.md` the words it uses.

```sh
orca plugin types .                      # writes the API types to .orca/ (git-ignored)
npx -y -p typescript@5.6.3 tsc -p .      # type check
orca plugin validate .
orca plugin test .
orca plugin check .                      # renders the panel once per scenario in src/panel.check.ts
orca plugin dev watch .                  # loads the folder into Orca and reloads on save
```

`orca plugin test` and `orca plugin check` fail when the folder is on a different drive from Orca on Windows; `docs/reference.md` (Tests) shows how to run them from a copy.

## License

[MIT](LICENSE).

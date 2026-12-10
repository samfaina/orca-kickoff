// PROTOTYPE, throwaway: which layout of a task card fits an agent choice with a model and an
// effort, now that the agent choice belongs to the prompt template (ADR-0005)? Four variants,
// switched with the arrows at the top. Invented data only: nothing is read from Orca and nothing
// launches. Each card shows, under it, the arguments its Start would pass to Orca.
import { atom, Badge, Box, Button, Code, CodeView, Collapsible, IconButton, Link, Select, Slider, Text, read, set, update } from 'orca'

type Effort = { value: string; label: string }
type Model = { id: string; label: string; efforts: Effort[] }
/** `models` null: Orca can't give this agent a model at launch. */
type Agent = { id: string; name: string; models: Model[] | null }
/** Each field is DEFAULT or a named value. */
type Choice = { agent: string; model: string; effort: string }
type Template = { id: string; name: string; choice: Choice }
type Task = { key: string; title: string; status: string; worktree: string | null }

const DEFAULT = ':default'
const EFFORT_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
const efforts = (values: string[]): Effort[] => values.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value }))
const ALL = efforts(['low', 'medium', 'high', 'xhigh', 'max'])

const AGENTS: Agent[] = [
  {
    id: 'claude',
    name: 'Claude',
    models: [
      { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ALL },
      { id: 'claude-fable-5-2', label: 'Fable 5.2', efforts: ALL },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: ALL },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: ALL },
      { id: 'claude-fable-5-1', label: 'Fable 5.1', efforts: ALL },
      { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] },
      { id: 'claude-sonnet-5', label: 'Sonnet 5', efforts: ALL },
      { id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: efforts(['low', 'medium', 'high', 'max']) },
      { id: 'opus', label: 'Opus (alias)', efforts: ALL },
      { id: 'sonnet', label: 'Sonnet (alias)', efforts: ALL }
    ]
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    models: [
      { id: 'ollama/llama-local', label: 'Ollama / llama-local', efforts: efforts(['low', 'medium', 'high']) },
      { id: 'opencode/example-free', label: 'OpenCode / Example Free', efforts: [] },
      { id: 'opencode/flash-free', label: 'OpenCode / Flash Free', efforts: efforts(['low', 'high', 'max']) }
    ]
  },
  { id: 'opencode2', name: 'OpenCode 2', models: null }
]
/** The agent Orca marks default. */
const ORCA_DEFAULT_AGENT = 'claude'

const TEMPLATES: Template[] = [
  { id: 'implement', name: 'Implement', choice: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
  { id: 'open-pr', name: 'Open PR', choice: { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'low' } },
  { id: 'triage', name: 'Triage', choice: { agent: DEFAULT, model: DEFAULT, effort: DEFAULT } }
]

const TASKS: Task[] = [
  { key: 'WEB-12', title: 'Fix the login redirect loop on Safari', status: 'To Do', worktree: null },
  { key: 'WEB-15', title: 'Add an export button to the reports page', status: 'In Progress', worktree: 'web-15-reports-export' },
  { key: 'WEB-18', title: 'Investigate slow search on large accounts', status: 'To Do', worktree: null }
]

const VARIANTS = [
  { key: 'A', name: 'Two rows' },
  { key: 'B', name: 'Collapsible' },
  { key: 'C', name: 'Agent + model' },
  { key: 'D', name: 'Effort slider' },
  { key: 'B2', name: 'B, CodeView inside' },
  { key: 'B3', name: 'B, muted box inside' },
  { key: 'B4', name: 'B, accent box inside' }
] as const

const INITIAL_VARIANT = 4
const variant = atom(INITIAL_VARIANT)
/** The template chosen on each card, by task key; absent: the first. */
const cardTemplates = atom<Record<string, string>>({ 'WEB-15': 'open-pr', 'WEB-18': 'triage' })
/** The agent choice made on each card, by task key; absent: the template's. Choosing another
 *  template drops it. */
const cardChoices = atom<Record<string, Choice>>({})
const openSummaries = atom<Record<string, boolean>>({ 'WEB-12': true })

function templateOf(task: Task): Template {
  const id = read(cardTemplates)[task.key]
  return TEMPLATES.find((template) => template.id === id) ?? TEMPLATES[0]
}

function choiceOf(task: Task): Choice {
  return read(cardChoices)[task.key] ?? templateOf(task).choice
}

/** The agent whose models are offered: none while the agent is Default. */
function agentOf(choice: Choice): Agent | null {
  return AGENTS.find((agent) => agent.id === choice.agent) ?? null
}

function modelOf(choice: Choice): Model | null {
  return agentOf(choice)?.models?.find((model) => model.id === choice.model) ?? null
}

function setChoice(task: Task, choice: Choice): void {
  update(cardChoices, (chosen) => ({ ...chosen, [task.key]: choice }))
}

/** Another agent goes back to its default model and effort. */
function chooseAgent(task: Task, agent: string): void {
  setChoice(task, { agent, model: DEFAULT, effort: DEFAULT })
}

/** A model that lacks the chosen effort goes back to the default effort. */
function chooseModel(task: Task, model: string): void {
  const choice = choiceOf(task)
  const next = { ...choice, model }
  const offered = modelOf(next)?.efforts.some((effort) => effort.value === choice.effort) ?? false
  setChoice(task, { ...next, effort: offered ? choice.effort : DEFAULT })
}

function chooseEffort(task: Task, effort: string): void {
  setChoice(task, { ...choiceOf(task), effort })
}

function chooseTemplate(task: Task, id: string): void {
  update(cardTemplates, (chosen) => ({ ...chosen, [task.key]: id }))
  update(cardChoices, (chosen) => {
    const { [task.key]: _dropped, ...rest } = chosen
    return rest
  })
}

function agentOptions(short: boolean): { value: string; label: string }[] {
  const orcaDefault = AGENTS.find((agent) => agent.id === ORCA_DEFAULT_AGENT)
  return [
    { value: DEFAULT, label: short ? 'Default' : `Orca default (${orcaDefault?.name ?? 'not set'})` },
    ...AGENTS.map((agent) => ({ value: agent.id, label: agent.name }))
  ]
}

function modelOptions(choice: Choice): { value: string; label: string }[] {
  return [{ value: DEFAULT, label: 'Default' }, ...(agentOf(choice)?.models ?? []).map((model) => ({ value: model.id, label: model.label }))]
}

/** Only with a named model: `--effort` needs `--model`. */
function effortOptions(choice: Choice): Effort[] {
  return [{ value: DEFAULT, label: 'Default' }, ...(modelOf(choice)?.efforts ?? [])]
}

/** Whether the card has a model to offer at all. */
function hasModels(choice: Choice): boolean {
  return (agentOf(choice)?.models ?? null) !== null
}

function launchArgs(choice: Choice): string {
  const agent = choice.agent === DEFAULT ? ORCA_DEFAULT_AGENT : choice.agent
  const parts = [`--agent ${agent}`]
  if (choice.model !== DEFAULT) parts.push(`--model ${choice.model}`)
  if (choice.effort !== DEFAULT) parts.push(`--effort ${choice.effort}`)
  return parts.join(' ')
}

function summary(choice: Choice): string {
  const agent = choice.agent === DEFAULT ? 'Default agent' : (agentOf(choice)?.name ?? choice.agent)
  const model = choice.model === DEFAULT ? null : (modelOf(choice)?.label ?? choice.model)
  const effort = choice.effort === DEFAULT ? null : (EFFORT_LABELS[choice.effort] ?? choice.effort)
  return [agent, model, effort].filter((part) => part !== null).join(' · ')
}

// Pieces the variants share: the task's header and the template and launch buttons.

function TaskHeader({ task }: { task: Task }) {
  return (
    <>
      <Text>
        <Link href="https://example.atlassian.net/browse/WEB-12">{task.key}</Link> {task.title}
      </Text>
      {task.worktree ? (
        <Text size="sm" truncate>
          <Link onPress={() => undefined}>{task.worktree}</Link>
        </Text>
      ) : (
        <Box direction="row" wrap gap="xs" align="center">
          <Badge tone="accent">{task.status}</Badge>
        </Box>
      )}
    </>
  )
}

function TemplateSelect({ task }: { task: Task }) {
  return (
    <Box grow minWidth={0}>
      <Select
        label={`Template for ${task.key}`}
        labelHidden
        value={templateOf(task).id}
        options={TEMPLATES.map((template) => ({ value: template.id, label: template.name }))}
        onChange={(id) => chooseTemplate(task, id)}
      />
    </Box>
  )
}

function LaunchButtons({ task }: { task: Task }) {
  return (
    <>
      <Box shrink={false}>
        <IconButton icon="terminal" variant="outline" label={`Run ${task.key} here`} tooltip="Run here, in the selected worktree" onPress={() => undefined} />
      </Box>
      {task.worktree ? null : (
        <Box shrink={false}>
          <IconButton icon="play" variant="outline" label={`Start ${task.key}`} tooltip="Start in a new worktree" onPress={() => undefined} />
        </Box>
      )}
    </>
  )
}

function AgentSelect({ task, short, labelHidden }: { task: Task; short: boolean; labelHidden: boolean }) {
  return (
    <Select label="Agent" labelHidden={labelHidden} value={choiceOf(task).agent} options={agentOptions(short)} onChange={(agent) => chooseAgent(task, agent)} />
  )
}

function ModelSelect({ task, labelHidden }: { task: Task; labelHidden: boolean }) {
  const choice = choiceOf(task)
  return <Select label="Model" labelHidden={labelHidden} value={choice.model} options={modelOptions(choice)} onChange={(model) => chooseModel(task, model)} />
}

function EffortSelect({ task, labelHidden }: { task: Task; labelHidden: boolean }) {
  const choice = choiceOf(task)
  const options = effortOptions(choice)
  return (
    <Select
      label="Effort"
      labelHidden={labelHidden}
      value={choice.effort}
      options={options}
      disabled={options.length < 2}
      onChange={(effort) => chooseEffort(task, effort)}
    />
  )
}

function Card({ task, children, args = true }: { task: Task; children: unknown; args?: boolean }) {
  return (
    <Box border radius="md" padding="sm" direction="column" gap="sm" shrink={false}>
      <TaskHeader task={task} />
      {children as never}
      {args ? <Code>{launchArgs(choiceOf(task))}</Code> : null}
    </Box>
  )
}

// A: the launch row as today, without the agent; a second row with the three choices side by side.
function VariantA({ task }: { task: Task }) {
  const choice = choiceOf(task)
  return (
    <Card task={task}>
      <Box direction="row" align="center" justify="end" gap="xs">
        <TemplateSelect task={task} />
        <LaunchButtons task={task} />
      </Box>
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}>
          <AgentSelect task={task} short labelHidden />
        </Box>
        {hasModels(choice) ? (
          <>
            <Box grow minWidth={0}>
              <ModelSelect task={task} labelHidden />
            </Box>
            <Box grow minWidth={0}>
              <EffortSelect task={task} labelHidden />
            </Box>
          </>
        ) : null}
      </Box>
    </Card>
  )
}

// B: the launch row as today, without the agent; a closed summary that opens onto the three choices.
function VariantB({ task }: { task: Task }) {
  const choice = choiceOf(task)
  return (
    <Card task={task}>
      <Box direction="row" align="center" justify="end" gap="xs">
        <TemplateSelect task={task} />
        <LaunchButtons task={task} />
      </Box>
      <Collapsible
        title={summary(choice)}
        open={read(openSummaries)[task.key] === true}
        onChange={(open) => update(openSummaries, (all) => ({ ...all, [task.key]: open }))}
      >
        <Box direction="column" gap="xs">
          <AgentSelect task={task} short={false} labelHidden={false} />
          {hasModels(choice) ? (
            <>
              <ModelSelect task={task} labelHidden={false} />
              <EffortSelect task={task} labelHidden={false} />
            </>
          ) : null}
        </Box>
      </Collapsible>
    </Card>
  )
}

/** Agent and model as one value, like the first two levels of Orca's new-tab menu. */
function agentModelOptions(): { value: string; label: string }[] {
  const options = [{ value: `${DEFAULT}|${DEFAULT}`, label: 'Default' }]
  for (const agent of AGENTS) {
    options.push({ value: `${agent.id}|${DEFAULT}`, label: agent.models ? `${agent.name} · Default` : agent.name })
    for (const model of agent.models ?? []) options.push({ value: `${agent.id}|${model.id}`, label: `${agent.name} · ${model.label}` })
  }
  return options
}

// C: the launch row as today; a second row with agent and model in one Select, and the effort.
function VariantC({ task }: { task: Task }) {
  const choice = choiceOf(task)
  return (
    <Card task={task}>
      <Box direction="row" align="center" justify="end" gap="xs">
        <TemplateSelect task={task} />
        <LaunchButtons task={task} />
      </Box>
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Select
            label="Agent and model"
            labelHidden
            value={`${choice.agent}|${choice.model}`}
            options={agentModelOptions()}
            onChange={(value) => {
              const [agent, model] = value.split('|')
              if (agent !== choice.agent) chooseAgent(task, agent)
              chooseModel(task, model)
            }}
          />
        </Box>
        {hasModels(choice) ? (
          <Box width={104} shrink={false}>
            <EffortSelect task={task} labelHidden />
          </Box>
        ) : null}
      </Box>
    </Card>
  )
}

// D: agent and model in a second row; the effort as a slider under them, like Orca's new-tab menu.
function VariantD({ task }: { task: Task }) {
  const choice = choiceOf(task)
  const options = effortOptions(choice)
  const index = Math.max(0, options.findIndex((option) => option.value === choice.effort))
  return (
    <Card task={task}>
      <Box direction="row" align="center" justify="end" gap="xs">
        <TemplateSelect task={task} />
        <LaunchButtons task={task} />
      </Box>
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}>
          <AgentSelect task={task} short labelHidden />
        </Box>
        {hasModels(choice) ? (
          <Box grow minWidth={0}>
            <ModelSelect task={task} labelHidden />
          </Box>
        ) : null}
      </Box>
      {hasModels(choice) ? (
        <Box direction="row" align="center" gap="sm">
          <Box width={72} shrink={false}>
            <Text size="sm" muted>
              {options[index].label}
            </Text>
          </Box>
          <Box grow minWidth={0}>
            <Slider
              label="Effort"
              labelHidden
              min={0}
              max={options.length - 1}
              step={1}
              value={index}
              disabled={options.length < 2}
              onChange={(value) => chooseEffort(task, options[value]?.value ?? DEFAULT)}
            />
          </Box>
        </Box>
      ) : null}
    </Card>
  )
}

type ArgsStyle = 'codeview' | 'muted' | 'accent'

/** What the card's Start passes, set apart from the controls. */
function ArgsBlock({ task, style }: { task: Task; style: ArgsStyle }) {
  const args = launchArgs(choiceOf(task))
  if (style === 'codeview') return <CodeView code={args} language="shell" wrap label="Launch arguments" />
  return (
    <Box border radius="sm" padding="sm" background={style === 'muted' ? 'muted' : 'accent'}>
      <Text size="xs" tone={style === 'muted' ? 'accent' : 'neutral'}>
        <Code>{args}</Code>
      </Text>
    </Box>
  )
}

// B2 to B4: B, with the launch arguments inside the collapsible part, set apart three ways.
function VariantBArgs({ task, style }: { task: Task; style: ArgsStyle }) {
  const choice = choiceOf(task)
  return (
    <Card task={task} args={false}>
      <Box direction="row" align="center" justify="end" gap="xs">
        <TemplateSelect task={task} />
        <LaunchButtons task={task} />
      </Box>
      <Collapsible
        title={summary(choice)}
        open={read(openSummaries)[task.key] === true}
        onChange={(open) => update(openSummaries, (all) => ({ ...all, [task.key]: open }))}
      >
        <Box direction="column" gap="xs">
          <AgentSelect task={task} short={false} labelHidden={false} />
          {hasModels(choice) ? (
            <>
              <ModelSelect task={task} labelHidden={false} />
              <EffortSelect task={task} labelHidden={false} />
            </>
          ) : null}
          <ArgsBlock task={task} style={style} />
        </Box>
      </Collapsible>
    </Card>
  )
}
const VariantB2 = ({ task }: { task: Task }) => <VariantBArgs task={task} style="codeview" />
const VariantB3 = ({ task }: { task: Task }) => <VariantBArgs task={task} style="muted" />
const VariantB4 = ({ task }: { task: Task }) => <VariantBArgs task={task} style="accent" />

function Switcher() {
  const index = read(variant)
  const current = VARIANTS[index] ?? VARIANTS[0]
  const step = (by: number) => set(variant, (index + by + VARIANTS.length) % VARIANTS.length)
  return (
    <Box direction="row" align="center" gap="xs" border radius="md" padding="xs" background="muted" shrink={false}>
      <Button size="sm" variant="ghost" onPress={() => step(-1)}>
        ◀
      </Button>
      <Box grow minWidth={0}>
        <Text size="sm" weight="semibold" truncate>
          PROTOTYPE {current.key} · {current.name}
        </Text>
      </Box>
      <Button size="sm" variant="ghost" onPress={() => step(1)}>
        ▶
      </Button>
    </Box>
  )
}

export default function Panel() {
  const key = (VARIANTS[read(variant)] ?? VARIANTS[0]).key
  const Variant = { A: VariantA, B: VariantB, C: VariantC, D: VariantD, B2: VariantB2, B3: VariantB3, B4: VariantB4 }[key]
  return (
    <Box direction="column" gap="sm" height="100%">
      <Switcher />
      <Box direction="column" gap="sm" grow minHeight={0} maxHeight="100%" scroll="y">
        {TASKS.map((task) => (
          <Variant key={task.key} task={task} />
        ))}
        <Text size="xs" muted>
          Templates: Implement (Claude · Opus 5.5 · High), Open PR (Claude · Sonnet 5.5 · Low), Triage (Default). Choosing another
          template on a card drops what the card chose. OpenCode 2 can't take a model. Haiku 4.5 and OpenCode / Example Free offer no
          effort.
        </Text>
      </Box>
    </Box>
  )
}

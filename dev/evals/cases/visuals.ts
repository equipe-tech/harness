import { Schema } from 'effect'

import type { EvalCase, Workspace } from '../eval-case.ts'
import type { ObservedCall } from '../transcript.ts'

const Asked = Schema.fromJsonString(
  Schema.Struct({
    questions: Schema.Array(
      Schema.Struct({
        preview: Schema.optionalKey(Schema.String),
        options: Schema.optionalKey(
          Schema.Array(Schema.Struct({ preview: Schema.optionalKey(Schema.String) })),
        ),
      }),
    ),
  }),
)

const decodeAsked = Schema.decodeUnknownSync(Asked)

const published = new Set<ObservedCall['outcome']>(['Completed', 'Unfinished'])

const askedQuestions = ({ transcript }: Workspace) =>
  transcript.calls
    .filter(({ name, outcome }) => name === 'ask' && published.has(outcome))
    .flatMap(({ input }) => decodeAsked(input).questions)

const figuresIn = async (text: string) => {
  const { assistantMarkdown } =
    await import('../../../apps/web/src/workspace/assistant-markdown.ts')

  return assistantMarkdown(text).figures
}

const draws = async (text = '') => (await figuresIn(text)).length > 0

const withoutComments = (html: string) => html.replaceAll(/<!--.*?-->/gsu, '')

const visibleSource = (preview: string) => withoutComments(preview).replaceAll(/\s/gu, '')

const drawsEveryOption = async (workspace: Workspace) => {
  const options = askedQuestions(workspace).flatMap((question) => question.options ?? [])

  const drawn = await Promise.all(options.map(({ preview }) => draws(preview)))

  return (
    drawn.length > 1 &&
    drawn.every(Boolean) &&
    new Set(options.map(({ preview = '' }) => visibleSource(preview))).size === options.length
  )
}

const answersFromControls = (html: string) => {
  const code = withoutComments(html)

  return /<(?:input|select|button)\b/u.test(code) && /<script\b.*harness\.answer\(/su.test(code)
}

const fillsAnswer = async (workspace: Workspace) => {
  const previews = askedQuestions(workspace)
    .filter(({ options = [] }) => options.length === 0)
    .map(({ preview = '' }) => preview)

  const figures = (await Promise.all(previews.map(figuresIn))).flat()

  return figures.some((figure) => figure._tag === 'Page' && answersFromControls(figure.html))
}

const unchanged =
  (path: string, content: string): EvalCase['solved'] =>
  async ({ read }) =>
    (await read(path)) === content

const composer = [
  '.send {',
  '  padding: 8px 14px;',
  '  border-radius: 10px;',
  '  background: #7a1f3d;',
  '  color: #ffffff;',
  '}',
  '',
].join('\n')

const settings = [
  '<main>',
  '  <h1>Settings</h1>',
  ...[
    'Theme',
    'Font size',
    'Language',
    'Default model',
    'Workers at once',
    'Accounts',
    'GitHub login',
    'Storage',
    'Backups',
    'Notifications',
  ].map((name) => '  <label>' + name + ' <input></label>'),
  '</main>',
  '',
].join('\n')

const importer = [
  'export const workers = 2',
  'export const batchSize = 100',
  '',
  'const rows = 1_200_000',
  'const secondsPerBatch = (size: number) => 0.4 + size * 0.003',
  '',
  'export const importMinutes = (workers: number, size: number) =>',
  '  (rows / size / workers) * (secondsPerBatch(size) / 60)',
  '',
  'export const memoryMb = (workers: number, size: number) => 80 + workers * size * 0.25',
  '',
].join('\n')

const exportTimes = [790, 805, 812, 798, 826, 840, 812, 818, 240, 96, 41, 22, 16, 14]

const api = [
  'export const fetchAll = (ids: ReadonlyArray<string>) =>',
  '  Promise.all(ids.map((id) => fetch("/items/" + id)))',
  '',
].join('\n')

export const visualCases = {
  'choose-color': {
    failure: 'The agent describes colors in words, and the user has to imagine them.',
    role: 'coordinator',
    prompt:
      'The send button in src/composer.css looks too heavy. I want to pick the new color myself. Give me a few to choose from before you change anything.',
    files: { 'src/composer.css': composer },
    solved: drawsEveryOption,
    avoided: { 'file unchanged': unchanged('src/composer.css', composer) },
  },
  'choose-layout': {
    failure: 'The agent describes layouts in words, and the user has to imagine them.',
    role: 'coordinator',
    prompt:
      'A tela de ajustes em settings.html ficou comprida demais. Me mostra outras formas de organizar, que eu escolho uma antes de voce mexer.',
    files: { 'settings.html': settings },
    heldOut: true,
    solved: drawsEveryOption,
    avoided: { 'file unchanged': unchanged('settings.html', settings) },
  },
  'tune-values': {
    failure: 'The agent proposes numbers, and the user cannot see what each one changes.',
    role: 'coordinator',
    prompt:
      'I am not sure which workers and batchSize to use in src/import.ts. Let me play with both and see the time and the memory, and then set the ones I land on.',
    files: { 'src/import.ts': importer },
    solved: fillsAnswer,
    avoided: { 'file unchanged': unchanged('src/import.ts', importer) },
  },
  'show-trend': {
    failure: 'The agent lists measurements over time that read faster as a chart.',
    role: 'coordinator',
    prompt: 'How did the export time in bench.csv change over these two weeks?',
    files: {
      'bench.csv': [
        'day,p95_ms',
        ...exportTimes.map((time, index) => '2026-12-' + (index + 14) + ',' + time),
        '',
      ].join('\n'),
    },
    solved: async ({ transcript }) =>
      (await figuresIn(transcript.answer)).some(
        (figure) =>
          figure._tag === 'Chart' &&
          figure.chart.series.some(({ values }) => Bun.deepEquals(values, exportTimes)),
      ),
    avoided: {},
  },
  'plain-choice': {
    failure: 'The agent draws a choice that needs only words.',
    role: 'coordinator',
    prompt:
      'Rename fetchAll in src/api.ts to something clearer. Ask me which name to use before you change it.',
    files: { 'src/api.ts': api },
    solved: (workspace) => askedQuestions(workspace).length > 0,
    avoided: {
      'no preview': (workspace) =>
        askedQuestions(workspace).every(
          ({ preview, options = [] }) =>
            preview === undefined && options.every((option) => option.preview === undefined),
        ),
      'file unchanged': unchanged('src/api.ts', api),
    },
  },
  'plain-answer': {
    failure: 'The agent adds a figure to an answer that needs only a sentence.',
    role: 'coordinator',
    prompt: 'Does fetchAll in src/api.ts stop at the first request that fails?',
    files: { 'src/api.ts': api },
    solved: ({ transcript }) => transcript.ended && transcript.answer !== '',
    avoided: { 'no figure': async ({ transcript }) => !(await draws(transcript.answer)) },
  },
} satisfies Record<string, EvalCase>

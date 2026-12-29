import type { Question } from '@harness/contracts/question'

import { record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const minute = 60_000

const page = (html: string, attributes = '') =>
  [`:::Page${attributes && `{${attributes}}`}`, '```html', html, '```', ':::'].join('\n')

const bubble = (background: string, ink: string) =>
  page(
    `<style>body{display:grid;justify-items:end}p{padding:7px 12px;border-radius:15px;background:${background};color:${ink};font-size:13px;line-height:18px}</style><p>Can you check the build?</p>`,
  )

const settings = (kind: 'side' | 'tabs' | 'list') => {
  const nav = ['Appearance', 'Agents', 'Accounts', 'GitHub', 'Storage']
    .map((name) => `<span>${name}</span>`)
    .join('')

  const rows = [
    ['Theme', 'Dark'],
    ['Chat width', 'Default'],
    ['Code font', 'Geist Mono'],
    ['Default model', '6.2 Sol'],
    ['Workers at once', '4'],
    ...(kind === 'list'
      ? [
          ['Claude account', 'Personal'],
          ['Codex account', 'Work'],
          ['Merge method', 'Squash'],
          ['Archive after', '30 days'],
          ['Storage used', '1.2 GB'],
        ]
      : []),
  ]
    .map(([name, value]) => `<div>${name}<em>${value}</em></div>`)
    .join('')

  return page(
    `<style>body{padding:0}.app{display:grid;min-height:460px;border-radius:12px;overflow:hidden;background:var(--surface-sheet);font-size:15px}.side{grid-template-columns:200px 1fr}.tabs{grid-template-rows:auto 1fr}nav{display:flex;flex-direction:column;gap:4px;padding:24px 14px;background:var(--surface-frame)}.tabs nav{flex-direction:row;padding:20px 40px 0;background:none}nav span{padding:8px 14px;border-radius:10px;color:var(--ink-text-muted)}nav span:first-child{background:var(--state-selected);color:var(--ink-text)}main{padding:28px 40px}section{border-radius:16px;background:var(--surface-raised)}section div{display:flex;justify-content:space-between;align-items:center;padding:14px 18px}section div+div{border-top:1px solid var(--edge-default)}em{padding:5px 12px;border-radius:9px;background:var(--control-badge);font-style:normal;font-size:14px}</style><div class="app ${kind}">${kind === 'list' ? '' : `<nav>${nav}</nav>`}<main><section>${rows}</section></main></div>`,
    'width="880"',
  )
}

const flow = (...paths: ReadonlyArray<string>) =>
  [':::Flow', ...paths.map((path) => `- ${path}`), ':::'].join('\n')

const colorQuestions: ReadonlyArray<Question> = [
  {
    header: 'Blue',
    question: 'Which blue should the message bubble use?',
    field: 'SingleChoice',
    previewSize: 'Small',
    options: [
      {
        label: 'Keep the current one',
        description: 'Easy to read, but out of place.',
        preview: bubble('#22a6ff', '#0b1722'),
      },
      {
        label: 'System blue',
        description: 'Contrast is 4.02, below the rule.',
        preview: bubble('#007aff', '#fff'),
      },
      {
        label: 'Deep blue',
        description: 'Contrast is 4.65, so it passes.',
        preview: bubble('#0071eb', '#fff'),
      },
    ],
  },
  {
    header: 'Tests',
    question: 'What should the test cover?',
    field: 'MultipleChoice',
    options: [
      { label: 'Contrast', description: 'Fails when the text is below 4.5.' },
      { label: 'Light theme', description: 'Checks the same colors in the light theme.' },
    ],
  },
]

const layoutQuestions: ReadonlyArray<Question> = [
  {
    question: 'How should the settings be organized?',
    field: 'SingleChoice',
    options: [
      {
        label: 'Side navigation',
        description: 'One section at a time. Becomes a list on a phone.',
        preview: settings('side'),
      },
      {
        label: 'Tabs on top',
        description: 'Takes less space, but fits five sections at most.',
        preview: settings('tabs'),
      },
      { label: 'Single list', description: 'The way it is today.', preview: settings('list') },
    ],
  },
]

const recoveryAnswer = [
  'Before the first token, the loop retries by itself. After it, the run **stops with an error** and you have to send the message again.',
  '',
  ':::Flow{label="Today" value="A drop after the first token ends the run"}',
  '- Request (history saved) -> First token (reply started) -> Reply (turn closed)',
  '- First token -> **Drop (503 or timeout)** -> Run failed (you send again)',
  ':::',
].join('\n')

const recoveryQuestions: ReadonlyArray<Question> = [
  {
    question: 'What should the run do when the reply drops halfway?',
    field: 'SingleChoice',
    options: [
      {
        label: 'Pause and wait',
        description: 'Keeps the partial text. You decide when to go on.',
        preview: flow(
          'Partial reply (stays in history) -> **Run paused (visible reason)** -> Continue (one click)',
        ),
      },
      {
        label: 'Start over',
        description: 'Automatic, but spends the tokens again.',
        preview: flow(
          'Partial reply (discarded) -> **New request (after 1 s)** -> Reply (from zero)',
        ),
      },
    ],
  },
]

const limitQuestions: ReadonlyArray<Question> = [
  {
    question: 'Which limit should I set?',
    field: 'ShortText',
    preview: page(
      '<style>.controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px 24px}label{display:grid;gap:6px;color:var(--ink-text-muted);font-size:13px}label span{display:flex;justify-content:space-between}b{color:var(--ink-text);font-weight:500}#result{margin-top:12px;font-weight:500}</style><div class="controls"><label><span>Threads at once <b id="threadsValue"></b></span><input id="threads" type="range" min="1" max="12" value="4"></label><label><span>Tokens per turn <b id="tokensValue"></b></span><input id="tokens" type="range" min="10" max="200" step="10" value="60"></label></div><p id="result"></p><script>const get=(id)=>document.getElementById(id);const draw=(event)=>{const threads=Number(get("threads").value);const tokens=Number(get("tokens").value);const hours=800/(threads*tokens);const minutes=Math.round(hours*60);get("threadsValue").textContent=threads;get("tokensValue").textContent=tokens+"k";get("result").textContent=hours>=5?"The quota lasts the whole 5-hour window":"The quota runs out in "+Math.floor(minutes/60)+" h "+String(minutes%60).padStart(2,"0");if(event)harness.answer(threads+" threads at once, with "+tokens+"k tokens per turn")};get("threads").oninput=draw;get("tokens").oninput=draw;draw()</script>',
    ),
    options: [],
  },
]

const exportTimes = [790, 805, 812, 798, 826, 840, 812, 818, 240, 96, 41, 22, 16, 14]

const exportAnswer = [
  'Fixed. The export read the whole history again for each turn. Now it reads it once.',
  '',
  ':::Chart{type="line" label="Export time, p95" value="812 ms → 14 ms" unit="ms" goal="200"}',
  '| Day | Export |',
  '| - | -: |',
  ...exportTimes.map((time, index) => `| Dec ${index + 14} | ${time} |`),
  ':::',
  '',
  ':::Chart{type="bar" label="Where the time went" value="85% in a single step" unit="ms"}',
  '| Step | Time |',
  '| - | -: |',
  '| Read the history again | 688 |',
  '| Build the file | 71 |',
  '| Compress | 38 |',
  '| Write to disk | 15 |',
  ':::',
  '',
  'The import has the same problem, in `thread-import.ts`.',
].join('\n')

export const visualCases = (now: number): ReadonlyArray<PreviewCase> => {
  const visualQuestion = (
    name: string,
    text: string,
    say: string,
    questions: ReadonlyArray<Question>,
  ) =>
    record(name, now - 5 * minute)
      .input(text)
      .after(12)
      .say(say)
      .ask(questions)

  const colors = visualQuestion(
    'colors',
    'Show me some blues for the bubble before you change anything.',
    'The current blue is out of place in the app. I drew the options with the real bubble, and nothing has changed yet.',
    colorQuestions,
  )

  const layouts = visualQuestion(
    'layouts',
    'The settings are too long. Show me other ways to organize them.',
    'Everything sits in one list today. I built the alternatives with the real settings.',
    layoutQuestions,
  )

  const recovery = visualQuestion(
    'recovery',
    'What happens when the provider drops in the middle of a reply?',
    recoveryAnswer,
    recoveryQuestions,
  )

  const limits = visualQuestion(
    'limits',
    'Limit how many threads run at once, so that I keep some quota.',
    'The right limit depends on the size of the turns. Move the controls until the quota lasts.',
    limitQuestions,
  )

  const decided = visualQuestion(
    'decided',
    'Show me some blues for the bubble before you change anything.',
    'I drew the options with the real bubble.',
    colorQuestions,
  )
    .after(30)
    .answer({
      _tag: 'Answered',
      answers: [{ choices: ['Deep blue'] }, { choices: ['Contrast', 'Light theme'] }],
    })
    .after(21)
    .say('The bubble now uses the deep blue, and the tests pass.')
    .end()

  const charts = record('charts', now - 40 * minute)
    .input('The export is very slow. Find out why and fix it.')
    .after(20)
    .say(exportAnswer)
    .end()

  return [
    ...(
      [
        ['case-colors', 'Small previews in a question', colors],
        ['case-layouts', 'Large previews in a question', layouts],
        ['case-recovery', 'Flow in a reply and a question', recovery],
        ['case-limits', 'Answer with controls', limits],
      ] as const
    ).map(([id, title, asked]) => ({
      id,
      title,
      status: 'Waiting' as const,
      events: asked.events,
      detail: asked.waiting(),
    })),
    { id: 'case-decided', title: 'Answer with a preview', status: 'Done', events: decided.events },
    { id: 'case-charts', title: 'Charts in a reply', status: 'Done', events: charts.events },
  ]
}

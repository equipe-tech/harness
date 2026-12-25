import { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { previewImage } from './preview-images.ts'
import { exited, record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const dossierPatch = [
  '*** Begin Patch',
  '*** Update File: features/dossier/dossier-progress.tsx',
  '@@',
  '-  const progress = fromDraft(draft)',
  '+  const progress = saved ?? fromDraft(draft)',
  '*** End Patch',
].join('\n')

const reopenScreen = previewImage('reopen-0.png')

const quoteDraft = 'apps/web/src/dossier/quote-draft.ts'

const testingSkill = {
  _tag: 'Skill' as const,
  name: 'testing',
  source: 'Project' as const,
  path: '~/.harness/worktrees/serra-corretora/fix-dossier-progress/.agents/skills/testing/SKILL.md',
}

const skillMention = (text: string) => {
  const start = text.indexOf(`/${testingSkill.name}`)

  return { start, end: start + testingSkill.name.length + 1, target: testingSkill }
}

const dossierText = `${reopenScreen.name} The bar in @${quoteDraft} goes back to 0% when I reopen a saved quote. Run /${testingSkill.name} and cover the reopen path.`

const quoteDraftStart = dossierText.indexOf(`@${quoteDraft}`)

const dossierWorker = { id: 'dossier-reopen-test', title: 'Quote reopen test' }

const dossierWorkerTask = 'Write a test that reopens a saved quote and checks the progress bar.'

const workerAsk = `Ask @${dossierWorker.title} to run /${testingSkill.name} on @${quoteDraft}`

const workerAskMentions = [
  {
    start: 4,
    end: 5 + dossierWorker.title.length,
    target: { _tag: 'Worker' as const, thread: ThreadId.make(dossierWorker.id) },
  },
  skillMention(workerAsk),
  {
    start: workerAsk.length - quoteDraft.length - 1,
    end: workerAsk.length,
    target: { _tag: 'File' as const, path: quoteDraft },
  },
]

export const previewDossierWorker = (now: number): PreviewCase => ({
  ...dossierWorker,
  status: 'Done',
  coordinator: 'dossier-progress',
  project: 'serra-corretora',
  events: record(dossierWorker.id, now - 100_000)
    .input(dossierWorkerTask)
    .after(3)
    .call('exec_command', { cmd: 'bun test ./dossier-progress.test.ts' })
    .after(6)
    .finish(exited(0))
    .after(1)
    .say('The reopen test passes on the fixed code and fails on the old one.')
    .end().events,
})

const finishedWorkers = [
  'Map every caller that writes the saved progress',
  'Check the draft store for a second write',
  'Review the reopen path for stale props',
  'Compare the saved progress in both quote versions',
  'List the screens that read the progress bar',
  'Measure the render count when a quote reopens',
  'Look for tests that pin the old progress',
  'Trace how the offline draft reaches the dossier',
]

export const previewDossierHistory = (now: number): ReadonlyArray<PreviewCase> =>
  finishedWorkers.map((title, index) => ({
    id: `dossier-history-${index}`,
    title,
    status: 'Done',
    coordinator: 'dossier-progress',
    project: 'serra-corretora',
    events: record(`dossier-history-${index}`, now - (index + 2) * 60 * 60_000)
      .input(title)
      .after(40)
      .say('Nothing else writes the saved progress.')
      .end().events,
  }))

export const previewDossier = (now: number): ReadonlyArray<ThreadEvent> =>
  record('dossier', now - 2 * 60_000)
    .input(
      dossierText,
      [reopenScreen],
      [
        {
          start: 0,
          end: reopenScreen.name.length,
          target: { _tag: 'Image', attachmentId: reopenScreen.id },
        },
        {
          start: quoteDraftStart,
          end: quoteDraftStart + quoteDraft.length + 1,
          target: { _tag: 'File', path: quoteDraft },
        },
        skillMention(dossierText),
      ],
    )
    .after(3)
    .say(
      "The reset comes from the reopen path rebuilding the state from the draft. I'll read the progress feature first, then run its tests.",
    )
    .after(1)
    .call('search', { pattern: 'progress', path: 'apps/web/src/features/dossier' })
    .after(1)
    .finish()
    .call('read', { path: 'features/dossier/dossier-progress.tsx' })
    .after(1)
    .finish()
    .call('apply_patch', { input: dossierPatch })
    .after(2)
    .finish()
    .call('exec_command', { cmd: 'bun test ./dossier-progress.test.ts' })
    .after(8)
    .finish(exited(0))
    .after(2)
    .say(
      'Reopen now reads the saved progress instead of the draft. The new test fails on the old code and passes now.',
    )
    .after(2)
    .delegate(dossierWorkerTask, dossierWorker.id)
    .after(12)
    .reply(dossierWorker.id)
    .after(4)
    .input(workerAsk, [], workerAskMentions)
    .after(30)
    .input(
      'All four saved quotes show the bar at 0%.',
      [1, 2, 3, 4].map((quote) => previewImage(`reopen-${quote}.png`)),
    ).events

import type { SideChat } from '@harness/contracts/side-chat'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { record } from './preview-recorder.ts'
import type { PreviewCase } from './preview-recorder.ts'

const parent = 'case-side-chats'

const sideCase = (
  name: string,
  title: string,
  status: ThreadSummary['status'],
  chat: ReturnType<typeof record>,
  sideChat: SideChat,
  detail?: PreviewCase['detail'],
): PreviewCase => ({
  id: `${parent}-${name}`,
  title,
  status,
  events: chat.events,
  coordinator: parent,
  sideChat,
  ...(detail && { detail }),
})

export const previewSideChats = (now: number): ReadonlyArray<PreviewCase> => {
  const startedAt = now - 6 * 60_000
  const askedAt = now - 40_000

  const main = record('side-chats', startedAt)
    .input('Move the invoice export to a background job and keep the current file format.')
    .after(4)
    .say('I will read the export route first, then move the work into a job.')
    .call('read', { path: 'src/export/route.ts' })
    .after(1)
    .finish()
    .call('read', { path: 'src/jobs/queue.ts' })

  const running = record('side-running', askedAt)
    .input('Which other routes use the same queue?')
    .after(3)
    .call('search', { pattern: 'enqueue', path: 'src' })

  const idle = record('side-idle', now - 4 * 60_000)
    .input('Does the export still work for a customer without invoices?')
    .after(5)
    .say(
      'Yes. The route writes the header row and then ends the file, so the customer gets an empty list.',
    )
    .end()

  const finished = record('side-finished', now - 5 * 60_000)
    .input('What is the largest export so far?')
    .after(6)
    .say('The route has no limit. The largest fixture has 12,000 rows.')
    .end()

  return [
    {
      id: parent,
      title: 'Side chats',
      status: 'Running',
      events: main.events,
      detail: { runId: main.runId, runStartedAt: startedAt },
    },
    sideCase(
      'running',
      'Which other routes use the same queue?',
      'Running',
      running,
      { access: 'ReadOnly' },
      { runId: running.runId, runStartedAt: askedAt },
    ),
    sideCase('idle', 'Does the export still work for a customer without invoices?', 'Idle', idle, {
      access: 'Edits',
    }),
    sideCase('finished', 'What is the largest export so far?', 'Idle', finished, {
      access: 'ReadOnly',
      finishedAt: now - 4.5 * 60_000,
    }),
  ]
}

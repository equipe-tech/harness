import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { parentId, parentThread } from './side-chats.test-utils.ts'
import { CompactThreadContext, compactionProblem } from './workspace/thread-compaction.ts'

const started = () =>
  Story.start(AppNoDeps, { selected: parentId })
    .loaded('workspace', { preview: false, threads: [parentThread] })
    .loaded('thread', parentThread)

const typed = (text: string) =>
  AppMessage.EditedDraft({ id: parentId, message: { text, mentions: [] }, caret: null })

const submitted = AppMessage.SubmittedDraft({ id: parentId, newInputId: InputId.make('sent') })

const request = AppMessage.RequestedCompaction({ id: parentId })

test('a typed /compact compacts the thread and never reaches the model', () => {
  const story = started().send(typed(' /Compact ')).send(submitted)

  expect(story.model.drafts[parentId]?.message.text).toBe('')
  expect(story.model.compactions[parentId]).toEqual({ sending: true, problem: null })

  story.keepPending(CompactThreadContext).send(request).expectExact(CompactThreadContext)
})

test('a /compact with more text stays a message', () => {
  const story = started().send(typed('/compact the parser module')).send(submitted)

  expect(story.model.compactions).toEqual({})

  expect(story.model.drafts[parentId]?.submission?.input.text).toBe('/compact the parser module')
})

test('a refused compaction explains why until the next edit', () => {
  const refused = started()
    .send(request)
    .keepPending(CompactThreadContext)
    .send(AppMessage.SettledCompaction({ id: parentId, receipt: 'WaitingForAnswer' }))

  expect(compactionProblem(refused.model.compactions[parentId])).toBe(
    'Answer the question before you compact the context.',
  )

  const edited = refused.send(typed('Next'))

  expect(compactionProblem(edited.model.compactions[parentId])).toBeUndefined()
})

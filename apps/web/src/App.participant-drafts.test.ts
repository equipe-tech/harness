import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Component } from 'effect/ui'

import { AppMessage } from './app-state.ts'
import { hostId, participantStory } from './participants.fixture.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'

const edit = (text: string) => AppMessage.EditedParticipantText({ conversation: hostId, text })

test('a desktop flush waits for the participant draft and reports a failed save until one succeeds', () => {
  const story = participantStory()
    .send(edit('Keep this'))
    .send(AppMessage.RequestedDraftFlush())
    .expectExact(SaveParticipantDraft)

  expect(story.model.flushingDrafts).toBe(true)
  expect(story.pending.at(-1)?.command.args).toMatchObject({ text: 'Keep this' })

  story
    .fail(SaveParticipantDraft, 'Unsaved')
    .emitted({ _tag: 'FlushedDrafts', saved: false })
    .expectNone()
    .send(AppMessage.RequestedDraftFlush())
    .emitted({ _tag: 'FlushedDrafts', saved: false })
    .send(edit('Keep this too'))
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveParticipantDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectNone()
})

test('a desktop flush waits for text typed while the previous participant save was running', () => {
  const story = participantStory()
    .send(edit('First'))
    .send(AppMessage.RequestedDraftFlush())
    .send(edit('Second'))
    .resolve(SaveParticipantDraft, Component.noop)
    .expectExact(SaveParticipantDraft)

  expect(story.model.flushingDrafts).toBe(true)
  expect(story.pending.at(-1)?.command.args).toMatchObject({ text: 'Second' })

  story
    .resolve(SaveParticipantDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectNone()
})

test('a desktop flush waits for the erasure of a deleted conversation without a local draft', () => {
  const story = participantStory()
    .given((model) => ({ ...model, participants: { ...model.participants, drafts: {} } }))
    .send(AppMessage.DeletedThread({ id: hostId, worktree: { _tag: 'None' } }))
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveDraft, Component.noop)
    .expectExact(SaveParticipantDraft)

  expect(story.model.flushingDrafts).toBe(true)

  story
    .fail(SaveParticipantDraft, 'Unsaved')
    .emitted({ _tag: 'FlushedDrafts', saved: false })
    .expectNone()
})

test('a confirmed side chat deletion erases its participant draft in storage', () => {
  const id = ThreadId.make('side')
  const story = participantStory().send(AppMessage.SettledSideDeletion({ id, error: null }))

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    { conversation: id, text: '', target: null, form: null, outgoing: null, deleted: true },
    { thread: id, message: { text: '', mentions: [] } },
  ])
})

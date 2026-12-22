import { expect, test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'

test('opens New chat on the project of a branch and keeps the typed text', () => {
  const typed = {
    ...blankNewChatDraft,
    project: '/app',
    message: { text: 'Fix the failing check', mentions: [] },
  }

  const story = Story.start(AppNoDeps, { selected: null, initialNewChatDraft: typed })
    .keepPending('workspace')
    .send(AppMessage.OpenedBranchChat({ project: '/atlas', branch: 'contributor/fix' }))

  expect(story.model).toMatchObject({
    composing: true,
    chatProject: '/atlas',
    chatStart: 1,
    newChatSave: 'Dirty',
    newChatDraft: {
      project: '/atlas',
      existingBranch: 'contributor/fix',
      message: { text: 'Fix the failing check' },
    },
  })
})

const branchOnly = {
  ...blankNewChatDraft,
  project: '/atlas',
  existingBranch: 'contributor/fix',
}

const startedNewChat = (draft: typeof branchOnly) =>
  Story.start(AppNoDeps, { selected: null, initialNewChatDraft: draft })
    .keepPending('workspace')
    .send(AppMessage.StartedChat({})).model

test('drops a branch choice without content on an explicit New chat', () => {
  expect(startedNewChat(branchOnly)).toMatchObject({
    chatStart: 1,
    newChatDraft: null,
    newChatSave: 'Dirty',
  })

  expect(
    startedNewChat({ ...branchOnly, message: { text: 'Keep this', mentions: [] } }).newChatDraft,
  ).toMatchObject({ existingBranch: 'contributor/fix', message: { text: 'Keep this' } })
})

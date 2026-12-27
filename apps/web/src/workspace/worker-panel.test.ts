import { expect, test } from 'bun:test'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'

import { closedPreview, closedWorkerPanel, openedPreview, openedWorker } from './worker-panel.ts'

const preview = { toolCallId: ToolCallId.make('ask'), question: 0, option: 'Side' }

test('returns to the open worker when its preview closes', () => {
  const worker = openedWorker(closedWorkerPanel, ThreadId.make('worker'))
  const docked = openedPreview(openedPreview(worker, preview), { ...preview, option: 'Tabs' })

  expect(closedPreview(docked)).toEqual(worker)
})

test('closes a panel that only the preview opened', () => {
  expect(closedPreview(openedPreview(closedWorkerPanel, preview)).open).toBe(false)
})

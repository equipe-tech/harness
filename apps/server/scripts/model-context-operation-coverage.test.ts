import { expect, test } from 'bun:test'

import { makeOperationCoverage } from './model-context-operation-coverage.ts'

test('replay decisions and the idle continuation read zero until a point reaches them', () => {
  const coverage = makeOperationCoverage()

  coverage.recordFlags('stored', ['replayDecisionContinue'])

  const unreached = { replayDecisionEnd: 0, replayDecisionNone: 0, taskContinuationIdle: 0 }

  expect(coverage.summary()).toMatchObject({
    stored: { ...unreached, replayDecisionContinue: 1 },
    planned: { ...unreached, replayDecisionContinue: 0 },
  })
})

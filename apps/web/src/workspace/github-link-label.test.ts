import { expect, test } from 'bun:test'

import { linkFace } from './github-link-label.ts'

const pull = 'https://github.com/team/app/pull/7'

const local = { owner: 'Team', name: 'app' }

const fork = { owner: 'other', name: 'app' }

test('names the owner of a reference unless it belongs to the repository of the thread', () => {
  const label = (text: string, remote: typeof local | null) => linkFace(pull, text, remote).label

  expect([label('#7', local), label('#7', fork), label('#7', null)]).toEqual([
    '#7',
    'team/app#7',
    'team/app#7',
  ])

  expect([label(pull, local), label(pull, fork)]).toEqual(['app#7', 'team/app#7'])
})

test('shows no state beside a name that is not known to match the destination', () => {
  expect(linkFace(pull, '#8', local)).toEqual({ label: undefined, chip: false, verified: false })

  expect(linkFace(pull, 'other/app#7', local).verified).toBe(false)

  expect(linkFace(pull, '#7', undefined)).toEqual({ label: '#7', chip: true, verified: false })
})

test('keeps the text of a labeled link and marks a linked comment', () => {
  const comment = `${pull}#issuecomment-5`

  expect(linkFace(pull, 'the totals fix', local)).toEqual({
    label: undefined,
    chip: false,
    verified: true,
  })

  expect(linkFace(comment, comment, local).label).toBe('app#7 (comment)')
})

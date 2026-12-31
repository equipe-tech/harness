import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { commandRows } from './composer-commands.ts'
import { slashDrawer } from './skill-mentions.ts'
import type { SkillList } from './skill-mentions.ts'

const commands = [
  { name: 'stop' as const, description: 'Stop the current run', run: () => 'stop' },
  { name: 'new' as const, description: 'Start a new chat in this project', run: () => 'new' },
]

const skills: SkillList = AsyncResult.success([
  { name: 'testing', description: 'Choose test layers', source: 'Project' },
  { name: 'fix-ci', description: 'Diagnose and fix failed checks', source: 'Project' },
  { name: 'Unslop', description: 'Cut AI tells from any writing', source: 'Personal' },
])

const drawer = (list: SkillList, query: string) =>
  slashDrawer<unknown>(
    commandRows(commands, undefined, query, (name) => name),
    list,
    true,
    query,
    (chip) => chip,
  )

const shown = (list: SkillList, query: string) =>
  drawer(list, query).groups.flatMap(({ label, rows }) =>
    rows.map(({ label: name }) => `${label} ${name}`),
  )

test('filters Commands and Skills by one query, ignoring case, and lists no skill before they load', () => {
  expect([
    shown(skills, 'ST'),
    shown(skills, 'uns'),
    shown(AsyncResult.initial(true), 'st'),
    shown(AsyncResult.fail(new WorkspaceError({ reason: 'NotFound' })), '').length,
  ]).toEqual([['Commands /stop', 'Skills /testing'], ['Skills /Unslop'], ['Commands /stop'], 2])
})

const state = (list: SkillList, query: string) => {
  const { groups, empty, searching } = drawer(list, query)

  return [groups.flatMap(({ rows }) => rows).length, empty, searching]
}

test('holds Enter while skills load and no command matches, and names a failed skill list', () => {
  expect([
    state(AsyncResult.initial(true), 'tes'),
    state(AsyncResult.initial(true), 'st'),
    state(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' })), 'tes'),
    state(skills, 'zz'),
  ]).toEqual([
    [0, 'Loading skills…', true],
    [1, 'Loading skills…', true],
    [0, 'Could not load the skills', false],
    [0, 'No matching command or skill', false],
  ])
})

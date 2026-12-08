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

const shown = (list: SkillList, query: string) => {
  const { groups, empty } = slashDrawer<unknown>(
    commandRows(commands, undefined, query, (name) => name),
    list,
    query,
    (chip) => chip,
  )

  return {
    rows: groups.flatMap(({ label, rows }) =>
      rows.map(({ icon, label: name, description, aside, picked }) => [
        label,
        icon,
        name,
        description,
        aside,
        picked,
      ]),
    ),
    empty,
  }
}

test('lists Commands, then the skills in the order the server sends, each picked as a chip', () => {
  expect(shown(skills, '')).toEqual({
    rows: [
      ['Commands', undefined, '/stop', 'Stop the current run', undefined, 'stop'],
      ['Commands', undefined, '/new', 'Start a new chat in this project', undefined, 'new'],
      [
        'Skills',
        'package',
        '/testing',
        'Choose test layers',
        'Project',
        { label: '/testing', target: { _tag: 'Skill', name: 'testing', source: 'Project' } },
      ],
      [
        'Skills',
        'package',
        '/fix-ci',
        'Diagnose and fix failed checks',
        'Project',
        { label: '/fix-ci', target: { _tag: 'Skill', name: 'fix-ci', source: 'Project' } },
      ],
      [
        'Skills',
        'package',
        '/Unslop',
        'Cut AI tells from any writing',
        'Personal',
        { label: '/Unslop', target: { _tag: 'Skill', name: 'Unslop', source: 'Personal' } },
      ],
    ],
    empty: 'No matching command or skill',
  })
})

test('filters Commands and Skills by one query, ignoring case, and lists no skill before they load', () => {
  expect([
    shown(skills, 'ST').rows.map(([group, , name]) => `${group} ${name}`),
    shown(skills, 'uns').rows.map(([group, , name]) => `${group} ${name}`),
    shown(AsyncResult.initial(true), 'st').rows.map(([group, , name]) => `${group} ${name}`),
    shown(AsyncResult.fail(new WorkspaceError({ reason: 'NotFound' })), '').rows.length,
  ]).toEqual([['Commands /stop', 'Skills /testing'], ['Skills /Unslop'], ['Commands /stop'], 2])
})

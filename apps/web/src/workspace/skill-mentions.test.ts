import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { commandRows } from './composer-commands.ts'
import { skillDrawer, slashDrawer } from './skill-mentions.ts'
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

const shown = (list: SkillList, query: string, skillsInSlashMenu = true) => {
  const { groups, empty } = slashDrawer<unknown>(
    commandRows(commands, undefined, query, (name) => name),
    list,
    skillsInSlashMenu,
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

const state = (list: SkillList, query: string, skillsInSlashMenu = true) => {
  const { groups, empty, searching } = slashDrawer<unknown>(
    commandRows(commands, undefined, query, (name) => name),
    list,
    skillsInSlashMenu,
    query,
    (chip) => chip,
  )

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

test('lists only Commands when skills are off the slash menu, with command copy whatever the skills state', () => {
  expect([
    shown(skills, 'st', false).rows.map(([group, , name]) => `${group} ${name}`),
    state(skills, 'zz', false),
    state(AsyncResult.initial(true), 'tes', false),
    state(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' })), 'tes', false),
  ]).toEqual([
    ['Commands /stop'],
    [0, 'No matching command', undefined],
    [0, 'No matching command', undefined],
    [0, 'No matching command', undefined],
  ])
})

const skillsOnly = (list: SkillList, query: string) => {
  const { groups, empty, searching } = skillDrawer<unknown>(list, query, (chip) => chip)

  return [
    groups.flatMap(({ label, rows }) => rows.map((row) => `${label} ${row.label}`)),
    empty,
    searching,
  ]
}

test('lists only Skills on $, filtered by name, with skill copy while loading, failed, or unmatched', () => {
  expect([
    skillsOnly(skills, ''),
    skillsOnly(skills, 'TES'),
    skillsOnly(AsyncResult.initial(true), 'tes'),
    skillsOnly(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' })), ''),
    skillsOnly(skills, 'stop'),
  ]).toEqual([
    [['Skills /testing', 'Skills /fix-ci', 'Skills /Unslop'], 'No matching skill', false],
    [['Skills /testing'], 'No matching skill', false],
    [[], 'Loading skills…', true],
    [[], 'Could not load the skills', false],
    [[], 'No matching skill', false],
  ])
})

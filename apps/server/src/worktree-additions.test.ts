import { expect, test } from 'bun:test'

import { worktreeAdditions } from './worktree-additions.ts'

const cases: ReadonlyArray<readonly [string, ReturnType<typeof worktreeAdditions>]> = [
  ['git worktree add /work/a -b feat/a', [{ path: '/work/a', exact: true, branch: 'feat/a' }]],
  ['git worktree add -B fix/b /work/b/ main', [{ path: '/work/b', exact: true, branch: 'fix/b' }]],
  ['git worktree add /work/a main', [{ path: '/work/a', exact: true, branch: undefined }]],
  [
    'git -C /repo -c core.hooksPath=/dev/null --no-pager worktree add -q -bfeat/c /work/c',
    [{ path: '/work/c', exact: true, branch: 'feat/c' }],
  ],
  [
    'git worktree add --lock --reason "used by a job" --no-track -fb x/y -- /work/d',
    [{ path: '/work/d', exact: true, branch: 'x/y' }],
  ],
  [
    ['git worktree add \\', '  "/work/with space" \\', "  -b 'feat/quoted'"].join('\n'),
    [{ path: '/work/with space', exact: true, branch: 'feat/quoted' }],
  ],
  ['git worktree add ../../wt/e -b e', [{ path: 'wt/e', exact: false, branch: 'e' }]],
  ['git worktree add ~/wt/f', [{ path: 'wt/f', exact: false, branch: undefined }]],
  ['git worktree add "$ROOT/wt/g" -b "$NAME"', [{ path: 'wt/g', exact: false, branch: undefined }]],
  [
    'git worktree add "$(git rev-parse --show-toplevel)/../wt/h"',
    [{ path: 'wt/h', exact: false, branch: undefined }],
  ],
  ['git worktree add "$WT" -b feat/i', [{ path: '', exact: false, branch: 'feat/i' }]],
  [
    'git fetch && git worktree add /work/j -b j; cd /work/j\n/usr/bin/git worktree add /work/k | cat',
    [
      { path: '/work/j', exact: true, branch: 'j' },
      { path: '/work/k', exact: true, branch: undefined },
    ],
  ],
  ['git worktree list', []],
  ['git worktree remove /work/a', []],
  ['git worktree add', []],
  ['git commit -m "git worktree add /work/a"', []],
]

test.each(cases)('reads the worktrees that %p adds', (command, additions) => {
  expect(worktreeAdditions(command)).toEqual(additions)
})

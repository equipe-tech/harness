import { expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { GitHubTarget } from '@harness/contracts/github-links'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer } from 'effect'

import { GitHubPreviews } from './github-previews.ts'

const stub = `#!/bin/sh
[ "$5" = --hostname ] && [ "$6" = github.com ] || exit 1
file="$(dirname "$0")/$(printf '%s' "$4" | tr '/' '_').json"
if [ -f "$file" ]; then cat "$file"; else exit 1; fi
`

const preview = async (responses: Readonly<Record<string, string>>, target: GitHubTarget) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harness-previews-')))

  const command = join(directory, 'gh')

  try {
    await writeFile(command, stub)

    await chmod(command, 0o755)

    await Promise.all(
      Object.entries(responses).map(([path, body]) =>
        writeFile(join(directory, `${path.replaceAll('/', '_')}.json`), body),
      ),
    )

    const layer = GitHubPreviews.make(command).pipe(
      Layer.provide([threadCatalogLayer(join(directory, 'threads.sqlite')), BunServices.layer]),
    )

    const previewed = Effect.gen(function* () {
      const previews = yield* GitHubPreviews

      return yield* previews.preview(target)
    })

    return await previewed.pipe(
      Effect.match({
        onFailure: ({ reason }) => reason,
        onSuccess: ({ checkedAt: _, ...rest }) => rest,
      }),
      Effect.provide(layer),
      Effect.runPromise,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const avatar = 'https://avatars.githubusercontent.com/u/1?v=4'

const pullRequest = {
  'repos/team/app/issues/410': JSON.stringify({
    title: 'Fix totals',
    state: 'closed',
    user: { login: 'author', avatar_url: avatar },
    created_at: '2026-12-01T10:00:00Z',
    draft: false,
    pull_request: { merged_at: '2026-12-02T10:00:00Z' },
  }),
}

const item = { _tag: 'Item', owner: 'team', name: 'app', number: 410 } as const

const comment = {
  user: { login: 'akali-bot[bot]', avatar_url: 'https://evil.example/a.png' },
  created_at: '2026-12-03T10:00:00Z',
  body: '<!-- hidden -->**Verification**: [Fixed](https://x.test)\n\n> quoted',
}

test('shows the review comment that a pull request link names', async () => {
  const result = await preview(
    {
      ...pullRequest,
      'repos/team/app/pulls/comments/77': JSON.stringify({
        ...comment,
        pull_request_url: 'https://api.github.com/repos/Team/App/pulls/410',
      }),
    },
    { ...item, subject: { _tag: 'ReviewComment', id: 77 } },
  )

  expect(result).toEqual({
    repository: 'team/app',
    item: { _tag: 'PullRequest', number: 410, state: 'Merged' },
    entry: {
      action: 'Commented',
      author: { login: 'akali-bot', avatarUrl: null },
      at: Date.parse('2026-12-03T10:00:00Z'),
      text: 'Verification: Fixed quoted',
    },
  })
})

test('rejects a review comment on another pull request', async () => {
  const result = await preview(
    {
      ...pullRequest,
      'repos/team/app/pulls/comments/77': JSON.stringify({
        ...comment,
        pull_request_url: 'https://api.github.com/repos/team/app/pulls/411',
      }),
    },
    { ...item, subject: { _tag: 'ReviewComment', id: 77 } },
  )

  expect(result).toBe('Unavailable')
})

const conversation = (number: number) =>
  preview(
    {
      ...pullRequest,
      'repos/team/app/issues/comments/77': JSON.stringify({
        ...comment,
        issue_url: `https://api.github.com/repos/team/app/issues/${number}`,
      }),
    },
    { ...item, subject: { _tag: 'IssueComment', id: 77 } },
  )

test('checks the issue parent of conversation comments on a pull request', async () => {
  expect(await conversation(410)).toMatchObject({ entry: { action: 'Commented' } })

  expect(await conversation(411)).toBe('Unavailable')
})

const sha = 'abcdef1234567890123456789012345678901234'

const repositoryCommit = {
  'repos/team/app/commits/abcdef1': JSON.stringify({
    sha,
    author: null,
    commit: { message: 'Fix rounding', author: { name: 'Alex', date: '2026-12-01T10:00:00Z' } },
  }),
}

const commitSubject = { _tag: 'Commit', sha: 'abcdef1' } as const

const commitsPath = 'repos/team/app/pulls/410/commits?per_page=100'

test('rejects a repository commit outside the linked PR even when a listed SHA shares its prefix', async () => {
  const result = await preview(
    {
      ...pullRequest,
      ...repositoryCommit,
      [`${commitsPath}&page=1`]: JSON.stringify([
        { sha: 'abcdef1000000000000000000000000000000000' },
      ]),
    },
    { ...item, subject: commitSubject },
  )

  expect(result).toBe('Unavailable')
})

test('shows the resolved commit when it belongs to a later page of PR commits', async () => {
  const result = await preview(
    {
      ...pullRequest,
      ...repositoryCommit,
      [`${commitsPath}&page=1`]: JSON.stringify(
        Array.from({ length: 100 }, (_, index) => ({ sha: index.toString(16).padStart(40, '0') })),
      ),
      [`${commitsPath}&page=2`]: JSON.stringify([{ sha }]),
    },
    { ...item, subject: commitSubject },
  )

  expect(result).toMatchObject({
    item: { _tag: 'PullRequest', number: 410 },
    entry: { action: 'Committed', text: 'Fix rounding' },
  })
})

test('shows a standalone repository commit without a pull request', async () => {
  const result = await preview(repositoryCommit, { ...commitSubject, owner: 'team', name: 'app' })

  expect(result).toMatchObject({ item: { _tag: 'Commit', sha }, entry: { text: 'Fix rounding' } })
})

test('shows the title and opener of an issue closed as not planned', async () => {
  const result = await preview(
    {
      'repos/team/app/issues/5': JSON.stringify({
        title: 'Crash on start',
        state: 'closed',
        state_reason: 'not_planned',
        user: { login: 'reporter', avatar_url: avatar },
        created_at: '2026-11-30T08:00:00Z',
      }),
    },
    { _tag: 'Item', owner: 'team', name: 'app', number: 5 },
  )

  expect(result).toEqual({
    repository: 'team/app',
    item: { _tag: 'Issue', number: 5, state: 'NotPlanned' },
    entry: {
      action: 'Opened',
      author: {
        login: 'reporter',
        avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4&s=40',
      },
      at: Date.parse('2026-11-30T08:00:00Z'),
      text: 'Crash on start',
    },
  })
})

test('shows an issue closed as a duplicate as not planned', async () => {
  const result = await preview(
    {
      'repos/team/app/issues/6': JSON.stringify({
        title: 'Crash on start again',
        state: 'closed',
        state_reason: 'duplicate',
        user: { login: 'reporter', avatar_url: avatar },
        created_at: '2026-11-30T08:00:00Z',
      }),
    },
    { ...item, number: 6 },
  )

  expect(result).toMatchObject({ item: { _tag: 'Issue', number: 6, state: 'NotPlanned' } })
})

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AgentReposManifest } from './agent-repos.ts'
import { decodeManifest, syncManifest } from './agent-repos.ts'

const fixtureEnvironment = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.test',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.test',
  GIT_CONFIG_NOSYSTEM: '1',
}

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: fixtureEnvironment,
  }).stdout.trim()

const commit = (cwd: string, content: string) => {
  writeFileSync(join(cwd, 'notes.txt'), content)

  git(cwd, 'add', '.')

  git(cwd, 'commit', '--quiet', '-m', content)

  return git(cwd, 'rev-parse', 'HEAD')
}

const failureOf = (run: () => void) => {
  try {
    run()

    return 'no failure'
  } catch (error) {
    return error instanceof Error ? error.message : 'non-error failure'
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'agent-repos-'))
const source = join(scratch, 'source')
const checkout = join(scratch, 'checkout')
const reference = join(checkout, 'repos', 'reference')

const manifestAt = (commitSha: string): AgentReposManifest => ({
  reposDir: 'repos',
  repos: [{ name: 'reference', url: `file://${source}`, ref: 'main', commit: commitSha }],
})

const observed = {
  first: '',
  second: '',
  cloned: [''],
  clonedHead: '',
  updated: [''],
  updatedHead: '',
  dirtyFailure: '',
  dirtyHead: '',
}

beforeAll(() => {
  git(scratch, 'init', '--quiet', source)

  git(scratch, 'init', '--quiet', checkout)

  git(source, 'config', 'uploadpack.allowReachableSHA1InWant', 'true')

  observed.first = commit(source, 'first')
  observed.second = commit(source, 'second')

  observed.cloned = [...syncManifest(checkout, manifestAt(observed.first))]
  observed.clonedHead = git(reference, 'rev-parse', 'HEAD')

  observed.updated = [...syncManifest(checkout, manifestAt(observed.second))]
  observed.updatedHead = git(reference, 'rev-parse', 'HEAD')

  writeFileSync(join(reference, 'notes.txt'), 'local edit')

  observed.dirtyFailure = failureOf(() => {
    syncManifest(checkout, manifestAt(observed.first))
  })

  observed.dirtyHead = git(reference, 'rev-parse', 'HEAD')
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('agent repos', () => {
  it('rejects a repository name that leaves the repos directory', () => {
    const manifest = JSON.stringify({
      reposDir: 'repos',
      repos: [{ name: '../escape', url: 'file:///x', ref: 'main', commit: 'a'.repeat(40) }],
    })

    expect(() => decodeManifest(manifest)).toThrow('Expected a string matching the RegExp')
  })

  it('rejects a repos directory outside the checkout', () => {
    expect(() => syncManifest(checkout, { ...manifestAt('a'.repeat(40)), reposDir: '..' })).toThrow(
      'agent-repos: reposDir must stay inside the checkout: ..',
    )
  })

  it('clones the reference at the manifest commit', () => {
    expect([observed.cloned, observed.clonedHead]).toEqual([['reference:cloned'], observed.first])
  })

  it('moves the reference when the manifest pin changes', () => {
    expect([observed.updated, observed.updatedHead]).toEqual([
      ['reference:updated'],
      observed.second,
    ])
  })

  it('refuses to move a checkout with local changes', () => {
    expect([observed.dirtyFailure, observed.dirtyHead]).toEqual([
      'agent-repos: refusing to move dirty checkout reference',
      observed.second,
    ])
  })
})

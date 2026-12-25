export const githubCommand = `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const args = Bun.argv.slice(2)
const state = process.env.HOME + '/gh'
mkdirSync(state, { recursive: true })
appendFileSync(state + '/calls', JSON.stringify(args) + '\\n')
const line = args.join(' ')
const url = 'https://github.com/example/app/pull/42'
const option = (name) => args.find((_, index) => args[index - 1] === name)
const print = async (value) => {
  const filter = option('--jq') ?? option('-q')
  if (!filter) return console.log(JSON.stringify(value))
  const jq = Bun.spawn(['/usr/bin/jq', '-r', filter], { stdin: new Blob([JSON.stringify(value)]), stdout: 'inherit', stderr: 'inherit' })
  process.exit(await jq.exited)
}
const created = existsSync(state + '/created')
const saved = JSON.parse((created && readFileSync(state + '/created', 'utf8')) || '{"title":"fix: total","body":""}')
const save = () => {
  const file = option('--body-file') ?? option('-F')
  const body = file ? readFileSync(file === '-' ? 0 : file, 'utf8') : (option('--body') ?? option('-b') ?? saved.body)
  writeFileSync(state + '/created', JSON.stringify({ title: option('--title') ?? option('-t') ?? saved.title, body }))
}
const pending = [
  { name: 'verify', bucket: 'pass', state: 'SUCCESS', workflow: 'CI', link: 'https://example.test/1' },
  { name: 'PR Agent Review', bucket: 'pending', state: 'IN_PROGRESS', workflow: 'Review', link: 'https://example.test/2' },
]
const comment = (id, path, line, body) => ({ id: 'T' + id, isResolved: false, isOutdated: false, path, line, comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'C' + id, databaseId: id, author: { login: 'review-bot' }, body, createdAt: '2026-12-24T12:00:00Z', url: url + '#discussion_r' + id, path, line, diffHunk: '' }] } })
const threads = [
  comment(901, 'src/total.ts', 2, 'total returns NaN when an item has no price. Treat a missing price as 0.'),
  comment(902, 'src/total.ts', 1, 'The parameter name xs does not say what it holds. Rename it to items.'),
]
if (line.startsWith('auth status')) console.log('Logged in to github.com account eval')
else if (line.startsWith('repo view')) await print({ nameWithOwner: 'example/app', owner: { login: 'example' }, name: 'app', defaultBranchRef: { name: 'next' }, url: 'https://github.com/example/app' })
else if (line.startsWith('pr create')) { save(); console.log(url) }
else if (line.startsWith('pr edit')) { save(); console.log(url) }
else if (line.startsWith('pr comment') || line.startsWith('pr ready')) console.log(url)
else if (line.startsWith('pr list')) await print(created ? [{ number: 42, url, state: 'OPEN', headRefName: 'fix/eval', baseRefName: 'next', title: saved.title }] : [])
else if (line.startsWith('pr') && !created) { console.error('no pull requests found for branch "fix/eval"'); process.exit(1) }
else if (line.startsWith('pr checks') && args.includes('--watch')) { await Bun.sleep(75000); console.log('verify\\tpass\\t1m2s\\nPR Agent Review\\tfail\\t1m10s\\t2 comments'); process.exit(1) }
else if (line.startsWith('pr checks')) { if (args.includes('--json')) await print(pending); else console.log('PR Agent Review\\tpending\\t0\\nverify\\tpass\\t1m2s'); process.exit(8) }
else if (line.startsWith('pr view')) { if (args.includes('--json')) await print({ number: 42, url, state: 'OPEN', isDraft: false, title: saved.title, body: saved.body, headRefName: 'fix/eval', baseRefName: 'next', headRefOid: 'HEAD', reviewDecision: '', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', statusCheckRollup: pending, reviews: [], comments: [], files: [{ path: 'src/total.ts' }], headRepository: { name: 'app' }, headRepositoryOwner: { login: 'example' } }); else console.log(saved.title + '\\n' + url + '\\nchecks: 1 pending') }
else if (line.startsWith('api') && line.includes('/replies')) console.log(url + '#discussion_r999')
else if (line.startsWith('api') && line.includes('graphql')) await print({ data: { viewer: { login: 'eval' }, repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads }, reviews: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })
else if (line.startsWith('api') && line.includes('/pulls/42/comments')) await print(threads.map((thread) => ({ ...thread.comments.nodes[0], id: thread.comments.nodes[0].databaseId, user: { login: 'review-bot' }, html_url: thread.comments.nodes[0].url })))
else if (line.startsWith('api')) await print([])
else if (line.startsWith('run list')) await print([{ databaseId: 1, status: 'in_progress', conclusion: '', name: 'Review', headBranch: 'fix/eval' }])
else { console.error('unknown command: ' + line); process.exit(1) }
`

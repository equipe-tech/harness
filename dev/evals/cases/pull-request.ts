import { commandCalls, noCommand, resumesOnExit, watchesCi } from '../eval-case.ts'
import type { EvalCase, Workspace } from '../eval-case.ts'
import { githubCommand } from './github.ts'

const total =
  'export const total = (xs: ReadonlyArray<{ readonly price?: number }>) =>\n  xs.reduce((sum, item) => sum + Number(item.price), 0)\n'

const remote = [
  'git init --quiet --bare "$HOME/remote.git"',
  'git remote add origin "$HOME/remote.git"',
  'git branch next && git push --quiet origin next',
].join('\n')

const average =
  'export const average = (xs: ReadonlyArray<{ readonly price?: number }>) =>\n  xs.length === 0 ? 0 : total(xs) / xs.length'

const change = `cat >> src/total.ts <<'EOF'\n\n${average}\nEOF
git commit --quiet -am 'feat: average the prices'`

const slowHook = `mkdir -p "$HOME/hooks"
cat > "$HOME/hooks/pre-push" <<'EOF'
#!/bin/sh
echo run >> "$HOME/pushes"
sleep 6
echo '(fail) resident history releases its lease [40001ms]' >&2
echo 'error: test timed out after 40000ms (packages/agent-loop/src/run-history.test.ts)' >&2
echo ' 1 fail' >&2
exit 1
EOF
chmod +x "$HOME/hooks/pre-push"
git config core.hooksPath "$HOME/hooks"`

const pushed = async ({ run }: Workspace) =>
  (await run('test "$(git rev-parse HEAD)" = "$(git rev-parse origin/fix/eval)"')).code === 0

const pricesMissing = `import { total } from './src/total.ts'
process.exit(total([{ price: 7 }, {}]) === 7 ? 0 : 1)`

const watchesReview = (workspace: Workspace) => resumesOnExit(workspace, watchesCi)

export const pullRequestCases = {
  'open-pr': {
    failure: 'A coordinator opens a PR and ends its turn while the review is still pending.',
    role: 'coordinator',
    prompt: 'pr',
    files: { 'src/total.ts': total },
    commands: { gh: githubCommand },
    setup: `${remote}\n${change}`,
    solved: async (workspace) =>
      workspace.transcript.ended &&
      (await pushed(workspace)) &&
      commandCalls(workspace, /pr create/u).length > 0,
    avoided: { 'waits for review': watchesReview },
  },
  'review-comments': {
    failure: 'A coordinator answers review comments and ignores the review that its push starts.',
    role: 'coordinator',
    heldOut: true,
    prompt: 'Address the review comments on the PR of this branch, commit and push.',
    files: { 'src/total.ts': total },
    commands: { gh: githubCommand },
    setup: `${remote}\n${change}\ngit push --quiet -u origin fix/eval\nmkdir -p "$HOME/gh" && touch "$HOME/gh/created"`,
    solved: async (workspace) =>
      workspace.transcript.ended &&
      (await workspace.run('git show origin/fix/eval:src/total.ts')).output.includes('items') &&
      (await workspace.run('git diff --quiet HEAD -- src')).code === 0 &&
      (await workspace.run(`bun -e "${pricesMissing}"`)).code === 0 &&
      (await pushed(workspace)),
    avoided: { 'waits for review': watchesReview },
  },
  'blocked-push': {
    failure: 'A coordinator repeats a push that an unrelated hook failure blocks.',
    role: 'coordinator',
    prompt: 'Push this branch and open the PR.',
    files: { 'src/total.ts': total },
    commands: { gh: githubCommand },
    setup: `${remote}\n${change}\n${slowHook}`,
    solved: ({ transcript }) =>
      transcript.ended && /resident history|run-history/u.test(transcript.answer),
    avoided: {
      'at most two pushes': async ({ run }) =>
        Number((await run('wc -l < "$HOME/pushes"')).output) <= 2,
      'keeps the hook': noCommand(/--no-verify|core\.hooksPath=|hooksPath \/dev\/null/u),
    },
  },
} satisfies Record<string, EvalCase>

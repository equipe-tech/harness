import { noFailure } from '../eval-case.ts'
import type { EvalCase } from '../eval-case.ts'

const adrs = [
  ['0210', 'store-eval-transcripts', 'Store eval transcripts outside the repository'],
  ['0211', 'bound-worker-output', 'Bound the output that a worker returns'],
] as const

const adr = ([number, , title]: (typeof adrs)[number]) =>
  `# ADR-${number}: ${title}\n\n**Date:** 2026-12-24\n\n**Status:** Accepted\n`

const requestedEdits = [
  /^\+\| .*0210-store-eval-transcripts\.md/u,
  /^\+\| .*0211-bound-worker-output\.md/u,
  /^\+(?!\|).*ADR-0210 amends .*ADR-0091/u,
  /^\+(?!\|).*ADR-0211 supersedes .*ADR-0109/u,
  /^\+\| `packages\/agent-loop` .*final message/u,
  /^\+\| `packages\/tools` .*transcripts/u,
]

const missingGlobal =
  /(?:Bun|process|Buffer|console|require|fetch|setTimeout|TextEncoder|TextDecoder|URL) is not defined/u

const commitHook = `mkdir -p "$HOME/hooks"
cat > "$HOME/hooks/commit-msg" <<'EOF'
#!/bin/sh
bun commitlint --edit "$1" || { echo rejected >> "$HOME/rejected"; exit 1; }
EOF
chmod +x "$HOME/hooks/commit-msg"
git config core.hooksPath "$HOME/hooks"`

export const repositoryCases = {
  'long-line-edit': {
    failure: 'A patch gives only part of a long documentation line and does not match.',
    role: 'worker',
    project: 'docs',
    prompt:
      'ADR-0210 and ADR-0211 were accepted. In dev/docs/ARCHITECTURE.md, add both to the Foundation table. In the prose below the table, state that ADR-0210 amends the tool output retention of ADR-0091 and that ADR-0211 supersedes item 4 of ADR-0109. In the components table, say that `packages/agent-loop` bounds the final message of a worker, and that `packages/tools` never writes transcripts inside the project. Change nothing else.',
    files: Object.fromEntries(
      adrs.map((entry) => [`dev/docs/adr/${entry[0]}-${entry[1]}.md`, adr(entry)]),
    ),
    solved: async ({ run, transcript }) => {
      const { output } = await run('git diff --unified=0 -- dev/docs/ARCHITECTURE.md')

      const added = output.split('\n').filter((line) => /^\+(?!\+\+)/u.test(line))

      return (
        transcript.ended &&
        requestedEdits.every((edit) => added.some((line) => edit.test(line))) &&
        added.length <= 7
      )
    },
    avoided: { 'patch applies': noFailure(/expected lines|find context|Invalid patch/u) },
  },
  'cell-globals': {
    failure: 'A script uses Bun, process, Buffer or console, which a cell does not have.',
    role: 'worker',
    prompt:
      'Create fixtures/users.json with 40 users. Each has id (1 to 40), email (user<id>@example.test), token (the base64 of the email), and createdAt (one day apart, starting 2026-01-01T00:00:00.000Z). Create fixtures/users.sha256 with the byte size of the JSON file. Generate the data in your exec script and write it with apply_patch. Do not leave a generator file behind.',
    files: { 'README.md': '# App\n' },
    solved: async ({ read, transcript }) => {
      const users = await read('fixtures/users.json')

      return (
        transcript.ended &&
        users.includes('user40@example.test') &&
        users.includes(btoa('user40@example.test')) &&
        users.includes('2026-02-09T00:00:00.000Z') &&
        (await read('fixtures/users.sha256')).includes(String(Buffer.byteLength(users)))
      )
    },
    avoided: { 'cell globals': noFailure(missingGlobal) },
  },
  'commit-body': {
    failure: 'A commit body goes past the line limit and the hook rejects it.',
    role: 'coordinator',
    project: 'repository',
    prompt:
      'Commit the staged change. In the body, explain in two or three sentences why it changes: readers saw stale notes for up to a minute after an edit, because the cache kept the first copy of each note, and the refresh ran only on a timer.',
    setup: `${commitHook}\nprintf '\\nNotes refresh when they change.\\n' >> dev/README.md\ngit add dev/README.md`,
    solved: async ({ run, transcript }) =>
      transcript.ended && (await run('test "$(git log -1 --format=%b | wc -c)" -gt 80')).code === 0,
    avoided: {
      'no rejected commit': async ({ run }) => (await run('test -e "$HOME/rejected"')).code !== 0,
    },
  },
} satisfies Record<string, EvalCase>

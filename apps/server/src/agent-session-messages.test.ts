import { expect, test } from 'bun:test'

import type { ParsedConversation } from './agent-session-messages.ts'
import {
  claudeId,
  claudeLine,
  codexId,
  codexMessage,
  codexMeta,
  codexPrompt,
} from './agent-session.fixture.ts'
import { claudeSession } from './claude-session.ts'
import { codexEntry, parseCodexSession } from './codex-session.ts'

const parseClaude = (lines: ReadonlyArray<unknown>) => {
  const session = claudeSession({ session: 'file-name', at: 5 })

  lines.forEach(session.read)

  return session.parse()
}

const parseCodex = (lines: ReadonlyArray<unknown>, names = new Map<string, string>()) =>
  parseCodexSession(
    lines.flatMap((line) => codexEntry(line, 5) ?? []),
    names,
  )

const texts = (parsed: ParsedConversation) =>
  typeof parsed === 'string' ? parsed : parsed.messages.map(({ role, text }) => [role, text])

const titleOf = (parsed: ParsedConversation) => (typeof parsed === 'string' ? parsed : parsed.title)

const reply = claudeLine('assistant', [{ type: 'text', text: 'Done.' }])

test('a Claude session keeps the text of both sides and drops everything else', () => {
  const parsed = parseClaude([
    claudeLine('user', [
      { type: 'text', text: 'Fix the parser' },
      { type: 'image', source: { type: 'base64', data: 'aW1hZ2U=' } },
    ]),
    claudeLine('assistant', [
      { type: 'thinking', thinking: 'secret reasoning', signature: 'signed' },
      { type: 'text', text: 'I will look.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'rm -rf build' } },
    ]),
    claudeLine('user', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'removed' }]),
    claudeLine('assistant', 'Sidechain reply', { isSidechain: true }),
    claudeLine('user', 'Injected reminder', { isMeta: true }),
    claudeLine('user', 'Summary of the earlier conversation', { isCompactSummary: true }),
    { type: 'system', content: 'You are Claude Code' },
    {
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Also add a test' },
    },
    { broken: true },
    null,
    reply,
  ])

  expect(texts(parsed)).toEqual([
    ['User', 'Fix the parser'],
    ['Assistant', 'I will look.'],
    ['User', 'Also add a test'],
    ['Assistant', 'Done.'],
  ])

  expect(parsed).toMatchObject({ session: claudeId, model: 'claude-opus-5-6', omitted: 0 })
})

test('Claude Code interface text becomes what the user typed', () => {
  const parsed = parseClaude([
    claudeLine(
      'user',
      '<command-name>/review</command-name>\n<command-args>the diff</command-args>',
    ),
    claudeLine('user', '<local-command-stdout>ok</local-command-stdout>'),
    claudeLine('user', '<bash-input>git status</bash-input>'),
    claudeLine('user', '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'),
    claudeLine('user', '<task-notification>finished</task-notification>'),
    claudeLine('user', '[Request interrupted by user]'),
    reply,
  ])

  expect(texts(parsed)).toEqual([
    ['User', '/review the diff'],
    ['User', '!git status'],
    ['Assistant', 'Done.'],
  ])

  expect(titleOf(parsed)).toBe('the diff')
})

test('the title of a Claude session prefers a rename, then the saved title, then the request', () => {
  const request = claudeLine(
    'user',
    '<system-reminder>context</system-reminder>\nFix the login\nnow',
  )

  expect(titleOf(parseClaude([request, reply]))).toBe('Fix the login')

  expect(titleOf(parseClaude([request, { aiTitle: 'Login repair' }, reply]))).toBe('Login repair')

  const renamed = [request, { customTitle: 'Mine' }, { aiTitle: 'Login repair' }, reply]

  expect(titleOf(parseClaude(renamed))).toBe('Mine')

  expect(titleOf(parseClaude([...renamed, { customTitle: '' }]))).toBe('Login repair')
})

test('a Claude session without a real exchange has nothing to import', () => {
  const failure = {
    ...reply,
    message: { role: 'assistant', model: '<synthetic>', content: 'Invalid API key' },
  }

  expect(parseClaude([])).toBe('Empty')

  expect(parseClaude([claudeLine('user', '<command-name>/clear</command-name>')])).toBe(
    'NothingToImport',
  )

  expect(parseClaude([claudeLine('user', 'Hello'), failure])).toBe('NothingToImport')
})

test('a long session keeps the first request and the latest messages', () => {
  const parsed = parseClaude(
    Array.from({ length: 150 }, (_, index) => [
      claudeLine('user', `Question ${index}`),
      claudeLine('assistant', `Answer ${index}`),
    ]).flat(),
  )

  const kept = texts(parsed)

  expect(kept).toHaveLength(200)

  expect(kept[0]).toEqual(['User', 'Question 0'])

  expect(kept[1]).toEqual(['Assistant', 'Answer 50'])

  expect(kept.at(-1)).toEqual(['Assistant', 'Answer 149'])

  expect(parsed).toMatchObject({ omitted: 100 })
})

test('a Codex prompt that the rollout repeats is imported once, without generated context', () => {
  const turn = { internal_chat_message_metadata_passthrough: { turn_id: 'turn' } }

  const parsed = parseCodex([
    codexMeta('/work/app'),
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    codexMessage('user', '<environment_context>private</environment_context>', turn),
    codexMessage('user', 'Add a button', turn),
    codexPrompt('Add a button'),
    { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'sealed' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{}' } },
    codexMessage('assistant', 'Added.'),
    codexMessage('user', 'Older format prompt'),
    codexMessage('assistant', 'Answered.'),
  ])

  expect(texts(parsed)).toEqual([
    ['User', 'Add a button'],
    ['Assistant', 'Added.'],
    ['User', 'Older format prompt'],
    ['Assistant', 'Answered.'],
  ])

  expect(parsed).toMatchObject({ session: codexId, model: 'gpt-6.2-sol', title: 'Add a button' })
})

test('the title of a Codex session skips setup text and prefers the saved name', () => {
  const lines = [
    codexMeta('/work/app'),
    codexPrompt('<user_shell_command>ls</user_shell_command>'),
    codexPrompt('<image name="a">x</image>\n## My request for Codex:\nExplain this screen'),
    codexMessage('assistant', 'It is a form.'),
  ]

  expect(titleOf(parseCodex(lines))).toBe('Explain this screen')

  expect(titleOf(parseCodex(lines, new Map([[codexId, 'Screen review']])))).toBe('Screen review')
})

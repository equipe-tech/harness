import { expect, test } from 'bun:test'

import { replySpeech } from './reply-speech.ts'
import { spokenPlace } from './shown-reply.ts'

const spoken = (reply: string, skipsCode = true) => replySpeech(reply, skipsCode).text

const shownWord = (reply: string, word: string) => {
  const speech = replySpeech(reply, true)
  const start = speech.text.lastIndexOf(word)
  const place = spokenPlace(speech, { start, end: start + word.length }).word

  return place && speech.shown.slice(place.start, place.end)
}

test('reads prose and names, and skips link targets, images and fenced code', () => {
  const reply =
    '# Findings\n\nUse **readAloud** and `message.id`. [Details](https://example.com/private).\n\n```ts\nsecret();\n```\n\nDone.'

  expect(spoken(reply)).toBe('Findings.\nUse readAloud and message.id. Details.\nDone.')

  expect(spoken(reply, false)).toBe(
    'Findings.\nUse readAloud and message.id. Details.\nsecret();\nDone.',
  )

  expect(spoken('![image](https://example.com/image)')).toBe('')

  expect(spoken('Hello  \nworld.\n\n> First.\n>\n> Second.')).toBe(
    'Hello.\nworld.\nFirst.\nSecond.',
  )

  expect(spoken('> [!NOTE]\n> Check the logs.\n\n> [!TIP] Keep this.')).toBe(
    'Check the logs.\n[!TIP] Keep this.',
  )
})

test('never reads the source of a diagram', () => {
  expect(spoken('Flow:\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nDone.', false)).toBe('Flow:\nDone.')
})

test('reads a formula as its TeX and leaves prices alone', () => {
  expect(spoken('Area is $\\pi r^2$ here.\n\n$$\n\\frac{a}{b}\n$$\n\nCosts $5 or $10.')).toBe(
    'Area is \\pi r^2 here.\n\\frac{a}{b}.\nCosts $5 or $10.',
  )
})

test('leaves emoji to the voice', () => {
  expect(spoken('Done 🎉, all pass 👍.')).toBe('Done 🎉, all pass 👍.')
})

test('reads files by name and line, and bare addresses the way a person says them', () => {
  expect(
    spoken(
      'Open `apps/server/src/SpeechAligner.ts:120`, [`a.ts:4`](/repo/a.ts#L4), `src/b.ts:10-20`, and [the reader](src/reader.ts).',
    ),
  ).toBe('Open SpeechAligner.ts line 120, a.ts line 4, b.ts lines 10 to 20, and the reader.')

  expect(
    spoken(
      [
        'https://github.com/pingdotgg/t3code/pull/35910',
        'https://github.com/pingdotgg/t3code/commit/7ff4ccb5231f9e0a8d6c4b2e1f0a9b8c7d6e5f4a',
        'https://github.com/pingdotgg/t3code/blob/main/apps/web/src/index.css#L4',
        'https://gitlab.com/group/sub/proj/-/merge_requests/7',
        '<https://t3.codes/docs>',
        'https://example.com/api/v2/users?filter=active',
        '[labeled](https://example.com/a/b/c)',
      ].join(', '),
    ),
  ).toBe(
    't3code pull request 35910, t3code commit 7ff4ccb, index.css in t3code, proj merge request 7, t3.codes/docs, example.com, labeled.',
  )
})

test('reads the symbols of a shortcut as key names', () => {
  expect(spoken('Press ⌘K or `⌥⇧↓`, then ⎋. A → B.')).toBe(
    'Press Command K or Option Shift Down, then Escape. A → B.',
  )
})

test('ends each heading, list item and table row as a sentence', () => {
  expect(
    spoken(
      [
        '## Next steps',
        '1. Run the tests\n2. Push the branch:\n   - check CI',
        '| File | Change |\n| --- | --- |\n| a.ts | Adds `x` |',
        'See (the docs)',
      ].join('\n\n'),
    ),
  ).toBe(
    'Next steps.\nRun the tests.\nPush the branch:\ncheck CI.\nFile, Change.\na.ts, Adds x.\nSee (the docs).',
  )

  expect(spoken('- هل فشل الاختبار؟\n- ٹیسٹ ناکام ہوا۔')).toBe('هل فشل الاختبار؟\nٹیسٹ ناکام ہوا۔')
  expect(spoken('- 「成功！」\n- （测试通过。）')).toBe('「成功！」\n（测试通过。）')
})

test('maps a spoken word back to the text that the reply shows', () => {
  const reply = 'The cat saw **cat** in `src/app.ts:12` at https://github.com/o/r/pull/7'

  expect(shownWord(reply, 'cat')).toBe('cat')
  expect(shownWord(reply, 'app.ts')).toBe('app.ts')
  expect(shownWord(reply, '12')).toBe('12')
  expect(shownWord(reply, 'r pull request 7')).toBe('https://github.com/o/r/pull/7')
})

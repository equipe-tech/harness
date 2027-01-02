import { expect, test } from 'bun:test'

import { messageMatcher } from './message-match.ts'

const graded = (text: string, query: string) => messageMatcher(query)(text)

const quality = (text: string, query: string) => graded(text, query)?.quality

const offset = (text: string, query: string) => graded(text, query)?.offset

test('needs short words at a word start and ranks words found inside words lower', () => {
  const text = `Saved the drafts. ${'More notes. '.repeat(40)}Then enableFTS and Enable FTS.`
  const fts = graded(text, 'fts')

  expect(fts?.quality).toBe(1)
  expect(text.slice(fts?.offset)).toMatch(/^FTS and/)
  expect(graded('saved two drafts', 'fts')).toBeUndefined()
  expect(graded('मुझे किताब चाहिए', 'ताब')).toBeUndefined()
  expect(graded('⚠️Fix login', 'fix')).toEqual({ quality: 1, offset: 2 })
  expect(graded('कि⚠️Fix', '"⚠️Fix"')).toEqual({ quality: 1, offset: 2 })
  expect(graded('ฉันมีงาน', 'งาน')).toEqual({ quality: 1, offset: 5 })
  expect(graded('আমি বাংলাদেশে থাকি', 'বাংলা')).toEqual({ quality: 0.8, offset: 4 })
  expect(offset('ช่วยค้นหาไฟล์นี้', 'ค้นหา')).toBe(4)
  expect(graded('We trust the build', 'rust')).toEqual({ quality: 0.3, offset: 4 })
  expect(graded('Rust and trust', 'rust')).toEqual({ quality: 1, offset: 0 })
  expect(graded('Use the sidebar', '"sidebar"')).toEqual({ quality: 1, offset: 8 })
  expect(graded('Open Cafe\u0301Tools', 'tools')).toEqual({ quality: 1, offset: 10 })
})

test.each([
  ['model mode mode', 'mode', { quality: 1, offset: 6 }],
  ['xmode model models', 'mode', { quality: 0.8, offset: 6 }],
  ['model models', 'mode', { quality: 0.8, offset: 0 }],
  ['xmode ymode', 'mode', { quality: 0.3, offset: 1 }],
  ['mode mode', 'mode', { quality: 1, offset: 0 }],
  ['fts fts', 'fts', { quality: 1, offset: 0 }],
  ['the theme', 'he', undefined],
  ['he theme', 'he', { quality: 1, offset: 0 }],
  ['notes', '', { quality: 1, offset: 0 }],
  ['', 'notes', undefined],
  ['same same same', 'same same', { quality: 1.25, offset: 0 }],
  ['7cafe52bb8 cafe cafe', 'cafe', { quality: 1, offset: 11 }],
  ['7cafe52bb8 7cafe52bb8', '7cafe52', { quality: 1, offset: 0 }],
  ['明天部署部署到生产环境', '部署', { quality: 1, offset: 2 }],
  ["gannet’s gannet's", "gannet's", { quality: 1, offset: 9 }],
  ["gannet's gannet’s", 'gannet’s', { quality: 1, offset: 0 }],
  ['the missing osprey files', '"missing osprey files"', { quality: 1.25, offset: 4 }],
  ['Missing osprey\n  files', '“missing osprey files”', { quality: 1.25, offset: 0 }],
  ['missing the osprey files', '"missing osprey files"', undefined],
  ['osprey files missing', '"missing osprey files"', undefined],
  [`missing${' '.repeat(17)}osprey files`, '"missing osprey files"', undefined],
  ['Then run **`vp`** _test_ first', '"run vp test"', { quality: 1.25, offset: 5 }],
  [`run${'*'.repeat(8)} ${'*'.repeat(8)}test`, '"run test"', undefined],
  ['Then run foo_bar test', '"run foo bar"', undefined],
  ['**alpha**\n\nbravo', '"alpha bravo"', undefined],
  ['call **kwargs', '"call **kwargs"', { quality: 1.25, offset: 0 }],
  [`needle ${`${'*'.repeat(16)} `.repeat(6)}wrong`, '"* * * * * * needle"', undefined],
  ['quickFix JSONSchema', '"fix JSON"', { quality: 1.25, offset: 5 }],
  ['🚀 launching, then 🚀 launch', '"🚀 launch"', { quality: 1.25, offset: 19 }],
  ['changed file', '"file"', { quality: 1, offset: 8 }],
  ['changed files', '"file"', undefined],
  ['Open किताबें', '"open किताब"', undefined],
  ['Open शक्\u200Dति', '"open शक्"', undefined],
  ['フ\u309aロ テスト', '"プロ テスト"', { quality: 1.25, offset: 0 }],
] as const)('grades %j for %j', (text, query, expected) => {
  expect(graded(text, query)).toEqual(expected)
})

test('prefers words written together, then near each other, and starts the excerpt there', () => {
  const together = 'Run the tests, then vp run dev to check'

  expect(graded(together, 'vp run dev')).toEqual({
    quality: 1.25,
    offset: together.indexOf('vp run dev'),
  })

  expect(quality('The alpha\n\nbravo update', 'alpha bravo')).toBe(1.1)
  expect(quality('The alpha\nbravo update', 'alpha bravo')).toBe(1.25)
  expect(graded('The alpha\n\nbravo update', '"alpha bravo"')).toBeUndefined()
  expect(quality('# Quartz\nDiagnostics on', 'quartz diagnostics')).toBe(1.1)
  expect(quality('~~~\n# install\nnpm i\n~~~', 'install npm')).toBe(1.25)
  expect(quality('dev notes: vp is slow, run it', 'vp run dev')).toBe(1.1)

  const far = `run the tests. ${'More notes. '.repeat(10)}Then dev mode, then vp`

  expect(quality(far, 'vp run dev')).toBe(1)
  expect(quality('I don\u2019t know why', "don't know")).toBe(1.25)
  expect(quality('Le Café open late', 'cafe open')).toBe(1.25)
  expect(quality('The cafe open late', 'café open')).toBe(1.25)

  const phrase = `The plan. ${'More notes. '.repeat(10)}Since the last fix, the sidebar works`

  expect(offset(phrase, 'fix the sidebar')).toBe(phrase.indexOf('fix,'))

  const apart = `The lakebed app. ${'Notes. '.repeat(30)}Lakebed page perf is slow`

  expect(apart.slice(offset(apart, 'lakebed perf'))).toMatch(/^Lakebed page/)

  const prefix = `fix ${'unrelated words '.repeat(40)}prefix has CI`

  expect(offset(prefix, 'fix ci')).toBe(0)

  const padding = 'padding '.repeat(40)
  const distantFilter = `to ${padding}deploy`

  expect(graded(distantFilter, 'to deploy')).toEqual({
    quality: 1,
    offset: distantFilter.indexOf('deploy'),
  })

  const nearbyFilter = `deploy early. ${padding}CI pipeline deploy failed`

  expect(graded(nearbyFilter, 'ci deploy')).toEqual({
    quality: 1,
    offset: nearbyFilter.indexOf('CI pipeline'),
  })

  expect(graded('see commit 7cafe52bb8', 'cafe')).toBeUndefined()

  expect(graded('see commit 7cafe52bb8', '7cafe52')).toEqual({
    quality: 1,
    offset: 11,
  })

  expect(quality('7cafe52bb8, then the cafe', 'cafe')).toBe(1)
  expect(quality('model settings', 'mode')).toBe(0.8)

  expect(graded('The model and the mode switch', 'mode')).toEqual({
    quality: 1,
    offset: 18,
  })

  expect(quality('v12rc build', 'rc')).toBe(1)
  expect(quality('Fix the CLIAdapter state', 'ada')).toBe(0.8)
  expect(graded('Switch off the connection', 'switch on')).toBeUndefined()
  expect(graded('Upgrade pnpm 512 today', 'pnpm 12')).toBeUndefined()
  expect(quality('Upgrade to pnpm12 today', 'pnpm 12')).toBe(1)
  expect(quality('Fix circle rendering', 'fix ci')).toBe(1)
  expect(quality('Fix CI failures', 'fix ci')).toBe(1.25)
  expect(quality('Upgrade pnpm 123 today', 'pnpm 12')).toBe(1)
  expect(quality('Rename the file to index.ts', '.ts')).toBe(1)
})

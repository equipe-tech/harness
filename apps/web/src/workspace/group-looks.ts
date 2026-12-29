import type { GroupLook } from '@harness/contracts/coordination'
import { Schema } from 'effect'

import type { IconName } from '#components/Icon'

import { foldedName } from './mention-catalog.ts'

const catalog = {
  Work: {
    briefcase: 'job business',
    kanban: 'board project roadmap',
    listTodo: 'task checklist',
    clipboardList: 'plan task',
    calendar: 'date event schedule',
    target: 'goal focus',
    flag: 'milestone goal',
    trophy: 'win award',
    presentation: 'slides meeting',
    chartLine: 'analytics metrics growth',
    chartPie: 'analytics report',
    users: 'team people crew',
    message: 'chat comment',
    mail: 'email letter',
    inbox: 'triage',
    megaphone: 'marketing announcement',
    handshake: 'deal partner',
    wallet: 'money finance billing payment',
  },
  Code: {
    branch: 'git',
    pullRequest: 'git review',
    pullRequestMerged: 'git merge',
    commit: 'git',
    folderCode: 'project source',
    code: 'html source development',
    terminal: 'shell console command',
    braces: 'json',
    bug: 'fix error issue',
    server: 'backend host',
    database: 'sql storage data',
    cpu: 'performance processor',
    bot: 'agent ai robot',
    sparkles: 'ai magic',
    workflow: 'automation pipeline',
    blocks: 'components modules',
    puzzle: 'plugin extension integration',
    cloudCog: 'infrastructure deploy',
    webhook: 'api integration',
    network: 'api architecture',
  },
  Files: {
    folder: 'directory',
    folderOpen: 'directory',
    repository: 'git project',
    file: 'document',
    fileText: 'document docs',
    fileCode: 'source script',
    files: 'documents copy',
    package: 'release library box',
    archive: 'box storage',
    bookOpen: 'docs documentation read guide',
    notebookPen: 'notes write',
    bookmark: 'save',
    image: 'picture photo',
    paperclip: 'attachment',
  },
  Status: {
    bolt: 'fast performance energy lightning',
    alert: 'warning incident',
    circleCheck: 'done complete',
    circleDot: 'open issue progress',
    clock: 'time later',
    hourglass: 'waiting time',
    timer: 'time stopwatch',
    eye: 'watch review view',
    shieldCheck: 'security safe',
    lock: 'private security',
    flame: 'fire urgent hot',
    star: 'favorite',
    heart: 'love favorite health',
    pin: 'important',
    bell: 'notification alarm',
  },
  Objects: {
    rocket: 'launch release ship',
    wrench: 'tool fix maintenance',
    hammer: 'tool build',
    cog: 'settings gear configuration',
    lightbulb: 'idea',
    flask: 'experiment test lab',
    key: 'auth password access',
    palette: 'design color theme',
    penTool: 'design vector',
    camera: 'photo video',
    headphones: 'music audio support',
    gamepad: 'game play',
    gift: 'present',
    coffee: 'break drink',
    shoppingBag: 'store commerce',
    brain: 'ai think research',
    gem: 'quality diamond',
    crown: 'premium king',
  },
  Places: {
    globe: 'web world earth internet',
    cloud: 'hosting weather',
    screen: 'desktop monitor display',
    smartphone: 'mobile phone app',
    stack: 'layers',
    house: 'home',
    store: 'shop market',
    map: 'location',
    compass: 'explore navigation',
    plane: 'travel trip',
    car: 'travel vehicle',
    leaf: 'nature environment',
    treePine: 'nature forest',
    mountain: 'nature hike',
    sun: 'light day weather',
    moon: 'dark night',
  },
} as const satisfies Record<string, Partial<Record<IconName, string>>>

type Catalog = typeof catalog

export type GroupGlyph = { [Name in keyof Catalog]: keyof Catalog[Name] }[keyof Catalog]

const glyphs: ReadonlySet<string> = new Set(Object.values(catalog).flatMap(Object.keys))

const isGlyph = (name: string): name is GroupGlyph => glyphs.has(name)

export const GroupGlyph = Schema.String.pipe(Schema.refine(isGlyph))

export const GlyphCategory = Schema.Literals([
  'All',
  'Work',
  'Code',
  'Files',
  'Status',
  'Objects',
  'Places',
])

export type GlyphCategory = typeof GlyphCategory.Type

export const categoryGlyphs = {
  All: 'list',
  Work: 'briefcase',
  Code: 'code',
  Files: 'files',
  Status: 'circleCheck',
  Objects: 'lightbulb',
  Places: 'globe',
} as const satisfies Record<GlyphCategory, IconName>

export const GroupColor = Schema.Literals([
  'red',
  'orange',
  'amber',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'fuchsia',
  'rose',
])

const isColor = Schema.is(GroupColor)

export const lookLabel = (name: string) => {
  const words = name.replaceAll(/[A-Z]/gu, (letter) => ' ' + letter.toLowerCase())

  return words.charAt(0).toUpperCase() + words.slice(1)
}

const searchable = Object.entries(catalog).flatMap(([category, words]) =>
  Object.entries(words).flatMap(([glyph, extra]) =>
    isGlyph(glyph)
      ? [{ glyph, category, text: foldedName([lookLabel(glyph), extra, category].join(' ')) }]
      : [],
  ),
)

export const foundGlyphs = (category: GlyphCategory, query: string) => {
  const terms = foldedName(query).split(/\s+/u).filter(Boolean)

  return searchable
    .filter((entry) =>
      terms.length > 0
        ? terms.every((term) => entry.text.includes(term))
        : category === 'All' || entry.category === category,
    )
    .map(({ glyph }) => glyph)
}

export const shownLook = (look: GroupLook | null) => ({
  glyph: look && isGlyph(look.glyph) ? look.glyph : ('folder' as const),
  color: look?.color !== undefined && isColor(look.color) ? look.color : null,
})

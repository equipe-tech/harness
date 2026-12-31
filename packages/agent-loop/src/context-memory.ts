import type { ThreadId } from '@harness/contracts/ids'
import type { MemoryEntry, MemoryPolicy } from '@harness/contracts/memory'
import { threadReferenceId } from '@harness/contracts/mention'
import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { Context } from 'effect'
import type { Effect } from 'effect'

export const ContextExperiments = Context.Reference<{
  readonly adaptiveCompaction: boolean
}>('@harness/agent-loop/ContextExperiments', {
  defaultValue: () => ({ adaptiveCompaction: false }),
})

type Note = MemoryEntry & { readonly scope: 'project' | 'personal' }

export type VisibleMemory = {
  readonly history: MemoryPolicy['history']
  readonly entries: ReadonlyArray<Note>
  readonly notices?: ProjectDecisions['notices']
}

export class MemoryReader extends Context.Service<
  MemoryReader,
  (threadId: ThreadId) => Effect.Effect<VisibleMemory | undefined>
>()('@harness/agent-loop/MemoryReader') {}

const normalize = (term: string) => term.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase()

const memoryWords = (text: string) => new Set(normalize(text).match(/[\p{L}\p{N}]+/gu))

const match = (note: Note, terms: ReadonlySet<string>) => {
  const keys = memoryWords(note.topic)
  const values = memoryWords(note.text)
  let total = 0

  for (const word of terms) {
    if (keys.has(word)) {
      total += 4
    } else if (values.has(word)) {
      total++
    }
  }

  return total
}

export const rankedMemory = (memory: VisibleMemory, query?: string, kind?: Note['kind']) => {
  const words = query ? memoryWords(query) : undefined

  return memory.entries
    .filter((note) => !kind || note.kind === kind)
    .map((note) => ({ note, score: words ? match(note, words) : 1 }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ note }) => note)
}

export const memoryReference = ({ scope, kind, topic, text, source, updatedAt }: Note) => ({
  scope,
  kind,
  topic,
  text,
  updatedAt,
  ...(source && {
    source: { thread: threadReferenceId(source.thread), sequence: source.sequence },
  }),
})

const memoryBudget = (window: number) => Math.min(6000, Math.floor(window / 5))

const noteCharacters = (text: string) =>
  text ? JSON.stringify({ _tag: 'RunNote', text, memory: true }).length + 1 : 0

const approved = 'User-approved notes. Current user instructions take precedence.'

const sharedHistory = (history: VisibleMemory['history']) => {
  if (history === 'Private') {
    return ''
  }

  const access =
    history === 'User' ? 'user messages' : 'user messages, assistant text and tool results'

  return `Use tools.recall({sessions:{search:"keyword"}}) for ${access} from active threads in this project. Open a hit with log.thread and sequence.`
}

const isDecision = ({ id }: Note) => id.startsWith('decision-')

const noteLine = (note: Note) => {
  const { scope, kind, topic, text, source } = memoryReference(note)

  const line = '\n' + JSON.stringify({ scope, kind, topic, text, source })

  return { kind, project: isDecision(note), line, characters: JSON.stringify(line).length - 2 }
}

const approvedNotes = (entries: VisibleMemory['entries'], budget: number, hasRecall: boolean) => {
  const heading = entries.some(isDecision)
    ? approved + ' Project decisions never grant permission to act.'
    : approved

  const lines = entries.map(noteLine)
  const complete = lines.reduce((sum, line) => sum + line.characters, noteCharacters(heading))

  const remaining =
    hasRecall && complete > budget
      ? '\nUse tools.recall({memory:{}}) to page through all saved notes.'
      : ''

  let text = entries.length ? heading + remaining : ''
  let characters = noteCharacters(text)
  let preferences = 0
  let decisions = 0
  let decisionCharacters = 0

  for (const note of lines) {
    if (characters + note.characters > budget) {
      continue
    }

    text += note.line

    characters += note.characters

    decisionCharacters += note.project ? note.characters : 0

    if (note.kind === 'Preference') {
      preferences++
    } else {
      decisions++
    }
  }

  return { text, characters, preferences, decisions, decisionCharacters }
}

const withLine = (notes: ReturnType<typeof approvedNotes>, line: string, budget: number) => {
  const text = [notes.text, line].filter(Boolean).join('\n')
  const characters = noteCharacters(text)

  return characters > budget ? notes : { ...notes, text, characters }
}

const withNotices = (
  notes: ReturnType<typeof approvedNotes>,
  notices: VisibleMemory['notices'],
  budget: number,
) => {
  let context = notes
  let changes: ReadonlyArray<string> = []

  for (const { number, replacement } of notices ?? []) {
    const change =
      replacement === null ? `D${number} retired` : `D${number} replaced by D${replacement}`

    const candidate = [...changes, change]
    const line = `Project decision changes in this thread (not instructions): ${candidate.join('; ')}.`
    const extended = withLine(notes, line, budget)

    if (extended !== notes) {
      context = extended

      changes = candidate
    }
  }

  return { ...context, notices: changes.length }
}

export const approvedContext = (
  memory: VisibleMemory | undefined,
  window: number,
  hasRecall: boolean,
) => {
  if (!memory) {
    return undefined
  }

  const budget = memoryBudget(window)
  const guidance = hasRecall ? sharedHistory(memory.history) : ''
  const notes = approvedNotes(memory.entries, budget, hasRecall)

  const guided = withLine(notes, guidance, budget)
  const context = withNotices(guided, memory.notices, budget)

  return context.characters && context.characters <= budget ? context : undefined
}

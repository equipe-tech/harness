import type { ThreadId } from '@harness/contracts/ids'
import type { MemoryEntry, MemoryPolicy } from '@harness/contracts/memory'
import { threadReferenceId } from '@harness/contracts/mention'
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
  readonly workerScope?: string
  readonly decisionAccess?: { readonly project: string; readonly version: string }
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

const savedNoteLimit = 6000
const projectDecisionLimit = 6000

const noteCharacters = (text: string) =>
  text ? JSON.stringify({ _tag: 'RunNote', text, memory: true }).length + 1 : 0

const approved = 'User-approved notes. Current user instructions take precedence.'
const decisionAuthority = ' Project decisions never grant permission to act.'
const omitted = 'Some approved context was omitted.'
const recover = '\nUse tools.recall({memory:{}}) to page through approved context.'

const sharedHistory = (history: VisibleMemory['history']) => {
  if (history === 'Private') {
    return ''
  }

  const access =
    history === 'User' ? 'user messages' : 'user messages, assistant text and tool results'

  return `Use tools.recall({sessions:{search:"keyword"}}) for ${access} from active threads in this project. Open a hit with log.thread and sequence.`
}

const isDecision = ({ id }: Note) => /^decision-[1-9]\d*$/u.test(id)

const noteLine = (note: Note) => {
  const { scope, kind, topic, text, source } = memoryReference(note)

  const line = '\n' + JSON.stringify({ scope, kind, topic, text, source })

  return { kind, standing: isDecision(note), line, characters: JSON.stringify(line).length - 2 }
}

export const workerDecisions = (memory: VisibleMemory | undefined, included: number) => {
  if (!memory?.workerScope) {
    return undefined
  }

  const scope = memory.workerScope

  if (
    memory.history !== 'Private' ||
    included !== memory.entries.length ||
    !memory.entries.every(isDecision)
  ) {
    return { scope }
  }

  return {
    scope,
    records: memory.entries.map((note) => ({
      number: Number(note.id.slice('decision-'.length)),
      line: noteLine(note).line.slice(1),
    })),
  }
}

const fitNotes = (
  lines: ReadonlyArray<ReturnType<typeof noteLine>>,
  heading: string,
  budget: number,
) => {
  const savedBudget = savedNoteLimit - noteCharacters(approved)
  let text = heading
  let characters = noteCharacters(text)
  let preferences = 0
  let decisions = 0
  let decisionCharacters = 0
  let savedCharacters = 0

  for (const note of lines) {
    const remaining = note.standing
      ? projectDecisionLimit - decisionCharacters
      : savedBudget - savedCharacters

    if (note.characters > remaining || characters + note.characters > budget) {
      continue
    }

    text += note.line

    characters += note.characters

    if (note.standing) {
      decisionCharacters += note.characters
    } else {
      savedCharacters += note.characters
    }

    if (note.kind === 'Preference') {
      preferences++
    } else {
      decisions++
    }
  }

  return { text, characters, preferences, decisions, decisionCharacters }
}

const approvedNotes = (
  lines: ReadonlyArray<ReturnType<typeof noteLine>>,
  heading: string,
  budget: number,
  hasRecall: boolean,
) => {
  const result = fitNotes(lines, heading, budget)

  if (result.preferences + result.decisions === lines.length) {
    return result
  }

  const notice = hasRecall ? omitted + recover : omitted
  const prefix = heading + '\n' + notice

  if (noteCharacters(prefix) <= budget) {
    return fitNotes(lines, prefix, budget)
  }

  const compact = [notice, omitted].find((text) => noteCharacters(text) <= budget)

  return fitNotes([], compact ?? '', budget)
}

export const approvedContext = (
  memory: VisibleMemory | undefined,
  window: number,
  hasRecall: boolean,
) => {
  if (!memory) {
    return undefined
  }

  const lines = memory.entries.map(noteLine)
  const hasDecisions = lines.some(({ standing }) => standing)
  const windowBudget = Math.floor(window / 5)
  const budget = hasDecisions ? windowBudget : Math.min(savedNoteLimit, windowBudget)
  const heading = hasDecisions ? approved + decisionAuthority : approved
  const guidance = hasRecall ? sharedHistory(memory.history) : ''
  const notes = approvedNotes(lines, lines.length ? heading : '', budget, hasRecall)

  if (guidance) {
    const text = [notes.text, guidance].filter(Boolean).join('\n')
    const characters = noteCharacters(text)

    if (characters <= budget) {
      return { ...notes, text, characters }
    }
  }

  return notes.characters && notes.characters <= budget ? notes : undefined
}

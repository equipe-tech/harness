import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'

import { isMessage, isUserMessage, messagePreview, turnsOf } from './turns.ts'
import type { Message } from './turns.ts'

type Question = { readonly sequence: number; readonly text: string }

type Continued = Extract<TimelineEntry, { _tag: 'RunContinued' }>

export const turnQuestions = (timeline: ThreadDetail['timeline']) => {
  const asked = new Map<string, Question | undefined>()
  let latest: { readonly question: Question; readonly certain: boolean } | undefined
  let current: Question | undefined
  let userAsked = false

  const messageQuestion = (message: Message) => {
    if (message.origin?.kind === 'Outcome') {
      return asked.get(message.origin.request)
    }

    const fromUser = isUserMessage(message)
    const question = { sequence: message.sequence, text: messagePreview(message) }

    latest = { question, certain: fromUser || !userAsked }

    userAsked ||= fromUser

    return question
  }

  const continuedQuestion = ({ background }: Continued) => {
    if (background !== true) {
      return current
    }

    return latest?.certain === true ? latest.question : undefined
  }

  return turnsOf(timeline).turns.flatMap(([start, ...rest]) => {
    if (start === undefined) {
      return []
    }

    if (isMessage(start)) {
      current = messageQuestion(start)
    } else if (start._tag === 'RunContinued') {
      current = continuedQuestion(start)
    }

    for (const entry of rest) {
      if (entry._tag === 'ThreadRequest') {
        asked.set(entry.request, current)
      }
    }

    return current === undefined ? [] : [{ turn: start.sequence, ...current }]
  })
}

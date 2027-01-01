import { reviewBoardName } from '@harness/agent-loop/thread-coordination'
import { BoardReceipt } from '@harness/contracts/board'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

type Message = Extract<TimelineEntry, { _tag: 'Message' }>

type ReportDraft = { -readonly [Key in keyof Message]: Message[Key] }

const parseReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(BoardReceipt))

export const trackBoardReports = () => {
  let submitted: BoardReceipt | undefined
  let answer: ReportDraft | undefined
  let endedCleanly = false

  const settle = () => {
    if (endedCleanly && answer) {
      answer.final = true
    }
  }

  return {
    startRun: () => {
      submitted = undefined

      answer = undefined

      endedCleanly = false
    },
    submit: ({ nested, outcome }: Tagged<'ToolCallFinished'>, name: string | undefined) => {
      if (name === reviewBoardName && !nested && outcome._tag === 'Completed') {
        submitted = Option.getOrUndefined(parseReceipt(outcome.content))
      }
    },
    deliver: ({
      objective,
      revision,
      sequence,
      text,
      recordedAt,
    }: Tagged<'BoardReportDelivered'>) => {
      const entry: ReportDraft = {
        _tag: 'Message',
        sequence,
        role: 'Assistant',
        text,
        report: true,
        sentAt: recordedAt,
      }

      if (submitted?.objective === objective && submitted.revision === revision) {
        answer = entry

        settle()
      }

      return entry
    },
    endRun: ({ failure }: Tagged<'RunEnded'>) => {
      endedCleanly = failure === undefined

      settle()
    },
  }
}

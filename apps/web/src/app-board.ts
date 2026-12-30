import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { threadLinks } from './app-thread-links.ts'
import { Board } from './workspace/components/Board.ts'
import { BoardAccess } from './workspace/components/BoardAccess.ts'
import { direction } from './workspace/components/Direction.ts'
import { coversCoordinator, openedBoard, workersOf } from './workspace/worker-panel.ts'

const boardQuestion = (
  { id, pendingQuestion }: ThreadDetail,
  { answerDrafts }: Pick<AppModel, 'answerDrafts'>,
) => {
  if (!pendingQuestion) {
    return undefined
  }

  const { toolCallId, questions } = pendingQuestion
  const kept = answerDrafts[id]
  const draft = kept?.toolCallId === toolCallId ? kept.draft : undefined
  const active = draft?.active ?? 0

  return { toolCallId, questions, active, choices: draft?.drafts[active]?.choices ?? [] }
}

const workBoard = (h: H, workspace: WorkspaceResult, thread: ThreadDetail, state: AppModel) => {
  const question = boardQuestion(thread, state)

  return Board(h, {
    key: `board-${thread.id}`,
    props: {
      id: thread.id,
      workers: AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, thread) : [],
      profiles: thread.workerProfiles ?? [],
      now: state.sidebarNow,
      ...(question && { question }),
    },
    onEmit: {
      OpenedWorker: ({ id }) => AppMessage.OpenedWorker({ id }),
      PickedOption: ({ toolCallId, question: index, label }) =>
        AppMessage.PickedBoardOption({ id: thread.id, toolCallId, question: index, label }),
    },
  })
}

export const boardTabView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadDetail,
  state: AppModel,
  enabled: boolean,
  decisions: ProjectDecisions | null,
) => {
  if (!enabled && decisions === null) {
    return undefined
  }

  return {
    opened: AppMessage.OpenedBoard(),
    body: () =>
      h.div
        .class('board-view')
        .children(
          enabled && workBoard(h, workspace, thread, state),
          decisions && direction(h, decisions, threadLinks(workspace, state, thread.id)),
        ),
  }
}

export const boardAccess = <R>(
  h: H,
  { workerPanel }: AppModel,
  view: (enabled: boolean) => View.Content<typeof AppMessage.Type, R>,
) =>
  BoardAccess<typeof AppMessage.Type, R>(h, {
    key: 'board-access',
    props: { open: workerPanel.open },
    view: ({ enabled }) => view(enabled),
  })

export const boardUpdates = {
  OpenedBoard: AppDef.update('OpenedBoard', ($) => $.evolve({ workerPanel: openedBoard })),
  PickedBoardOption: AppDef.update('PickedBoardOption', ($, { _tag: _, ...pick }) =>
    $.evolve({
      boardPick: (last) => ({ ...pick, serial: (last?.serial ?? 0) + 1 }),
      workerPanel: (panel) =>
        coversCoordinator(panel, $.model.overlaidPanel)
          ? { ...panel, maximized: false, open: !$.model.overlaidPanel }
          : panel,
    }),
  ),
}

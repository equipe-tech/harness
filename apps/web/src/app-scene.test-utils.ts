import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlScene } from 'effect/ui/html/testing'

import { InsetTimeline } from './app-sheet.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'

export const threadScene = (workspace: Workspace) => (detail: ThreadDetail) =>
  HtmlScene.start(AppNoDeps, { selected: detail.id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .loaded('thread', detail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)

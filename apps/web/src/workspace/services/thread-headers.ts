import { sideChatsHeader } from '@harness/contracts/side-chat'
import { threadStopsHeader } from '@harness/contracts/thread-requests-header'
import {
  boardReviewHeader,
  roomPostsHeader,
  threadFailureReadHeader,
  threadMetadataHeader,
  threadNoticesHeader,
  threadPartsHeader,
  threadPatchHeader,
  threadRequestsHeader,
} from '@harness/contracts/workspace-rpc'

export const threadReadHeaders = {
  [threadRequestsHeader]: '1',
  [threadNoticesHeader]: '1',
  [roomPostsHeader]: '1',
  [threadStopsHeader]: '1',
  [boardReviewHeader]: '1',
  [sideChatsHeader]: '1',
}

export const threadWatchHeaders = {
  ...threadReadHeaders,
  [threadMetadataHeader]: '1',
  [threadFailureReadHeader]: '1',
  [threadPatchHeader]: '1',
  [threadPartsHeader]: '1',
}

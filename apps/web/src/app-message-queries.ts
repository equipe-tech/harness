import { messageTokens } from '@harness/contracts/message-query'
import { searchedText } from '@harness/contracts/message-search'
import type { Query } from 'effect/ui'

import type { AppScope } from './app-sheet.ts'
import { messageSearchDebounce, SearchMessages } from './queries/SearchMessages.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

const searched = ({ model, queries }: AppScope) => {
  const query = model.palette === null ? '' : searchedText(model.palette.query)
  const workspace = connectedWorkspace(queries.workspace)

  return workspace?.value.preview === false && messageTokens(query).long.length > 0
    ? { query }
    : undefined
}

export const messageSearchQueries = {
  messages: {
    query: SearchMessages,
    restore: false as const,
    debounce: messageSearchDebounce,
    args: searched,
  },
}

export type FoundMessagesResult = Query.Result<typeof SearchMessages>

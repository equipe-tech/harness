import { Effect } from 'effect'

import { makeFiles } from './files.ts'
import { makeRipgrep } from './ripgrep.ts'
import { makeSearch } from './search.ts'

export const makeSearchTools = Effect.map(makeRipgrep, (ripgrep) => [
  makeSearch(ripgrep),
  makeFiles(ripgrep),
])

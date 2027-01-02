import { AsyncResult } from 'effect/reactivity'

import type { FileSearch } from './file-mentions.ts'
import type { PullRequestSources } from './pull-request-mentions.ts'
import type { SkillList } from './skill-mentions.ts'

export type ComposerSources = PullRequestSources & {
  readonly files: FileSearch
  readonly skills: SkillList
}

export const composerSources = (
  { files, skills, recentPullRequests, foundPullRequests }: ComposerSources,
  ahead = false,
): ComposerSources => ({
  files: ahead ? AsyncResult.initial(true) : files,
  skills,
  recentPullRequests,
  foundPullRequests: ahead ? AsyncResult.initial(true) : foundPullRequests,
})

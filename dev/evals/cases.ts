import { pullRequestCases } from './cases/pull-request.ts'
import { repositoryCases } from './cases/repository.ts'
import { visualCases } from './cases/visuals.ts'
import { waitingCases } from './cases/waiting.ts'
import type { EvalCase } from './eval-case.ts'

const cases = new Map<string, EvalCase>(
  Object.entries({ ...waitingCases, ...pullRequestCases, ...repositoryCases, ...visualCases }),
)

export const caseNames = Array.from(cases.keys())

export const findCase = (name: string) => {
  const found = cases.get(name)

  if (!found) {
    throw new Error(`Unknown case ${name}. Use: ${caseNames.join(', ')}.`)
  }

  return found
}

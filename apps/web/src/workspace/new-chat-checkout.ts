import type { Checkout, ProjectCheckout, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { CheckoutDefaults } from '../settings/checkout-defaults.ts'
import { withoutFileChips } from './file-mentions.ts'
import { WorktreeName } from './new-chat-draft.ts'
import type { NewChatModel } from './new-chat-state.ts'

export const isWorktreeName = Schema.is(WorktreeName)

export const baseBranch = (checkout: ProjectCheckout, model: Pick<NewChatModel, 'base'>) => {
  if (model.base !== null) {
    return checkout.branches.find((branch) => branch === model.base) ?? null
  }

  return checkout.current !== null && checkout.branches.includes(checkout.current)
    ? checkout.current
    : (checkout.branches[0] ?? null)
}

export const startsNewWorktree = (
  model: Pick<NewChatModel, 'newWorktree'>,
  defaults: CheckoutDefaults,
) => model.newWorktree ?? defaults.newWorktree

export const hasRemoteBase = ({ remoteBases }: ProjectCheckout, base: string | null) =>
  base !== null && remoteBases?.includes(base) === true

const newWorktree = (
  checkout: ProjectCheckout,
  model: Pick<NewChatModel, 'fromRemote'>,
  defaults: CheckoutDefaults,
  base: string,
): Checkout => {
  const fromRemote = model.fromRemote ?? (defaults.fromRemote && hasRemoteBase(checkout, base))

  return { _tag: 'NewWorktree', base, ...(fromRemote && { fromRemote }) }
}

export const checkoutChoice = (
  checkout: ProjectCheckout | undefined,
  model: Pick<NewChatModel, 'base' | 'newWorktree' | 'fromRemote' | 'worktree' | 'existingBranch'>,
  defaults: CheckoutDefaults,
): Checkout | undefined => {
  if (checkout === undefined) {
    return undefined
  }

  if (model.existingBranch !== null) {
    return { _tag: 'BranchWorktree', ...model.existingBranch }
  }

  if (model.worktree !== null) {
    return checkout.worktrees.some(({ path }) => path === model.worktree)
      ? { _tag: 'Worktree', path: model.worktree }
      : undefined
  }

  const base = baseBranch(checkout, model)

  if (base === null) {
    return model.base === null ? { _tag: 'Current' } : undefined
  }

  if (startsNewWorktree(model, defaults)) {
    return newWorktree(checkout, model, defaults, base)
  }

  return base === checkout.current ? { _tag: 'Current' } : { _tag: 'Branch', branch: base }
}

export const requestedCheckout = (
  checkout: ProjectCheckout | undefined,
  model: NewChatModel,
  defaults: CheckoutDefaults,
) => {
  const choice = checkoutChoice(checkout, model, defaults)

  return choice?._tag === 'NewWorktree' && model.branchName !== null
    ? { ...choice, name: model.branchName }
    : choice
}

export const currentCheckout = (
  checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>,
  project: string | undefined,
) =>
  AsyncResult.isSuccess(checkout) && !checkout.waiting && checkout.value.project === project
    ? checkout.value
    : undefined

const unchipped = (model: NewChatModel, moved: boolean) =>
  moved || model.existingBranch !== null ? { message: withoutFileChips(model.message) } : {}

export const projectPick = (
  model: NewChatModel,
  shown: string | null | undefined,
  project: string,
  initial: string | null,
) => ({
  ...unchipped(model, project !== shown),
  error: null,
  ...(project !== shown && { branchName: null }),
  project,
  pickedFor: initial,
  base: null,
  worktree: null,
  existingBranch: null,
})

export const canNameWorktree = (model: NewChatModel, defaults: CheckoutDefaults) =>
  startsNewWorktree(model, defaults) &&
  model.worktree === null &&
  model.existingBranch === null &&
  !model.sending

const departure = (picked: boolean, initial: boolean) => (picked === initial ? null : picked)

const pickedMode = (model: NewChatModel, value: string, defaults: CheckoutDefaults) => {
  if (value === 'current') {
    return {
      ...unchipped(model, true),
      base: null,
      branchName: null,
      newWorktree: departure(false, defaults.newWorktree),
      worktree: null,
    }
  }

  if (value === 'worktree:remote') {
    const fromRemote =
      !canNameWorktree(model, defaults) || !(model.fromRemote ?? defaults.fromRemote)

    return {
      ...unchipped(model, true),
      newWorktree: departure(true, defaults.newWorktree),
      fromRemote: departure(fromRemote, defaults.fromRemote),
      worktree: null,
    }
  }

  return value === 'worktree:new'
    ? {
        ...unchipped(model, true),
        branchName: null,
        newWorktree: departure(
          model.existingBranch !== null ||
            !startsNewWorktree(model, defaults) ||
            model.worktree !== null,
          defaults.newWorktree,
        ),
        worktree: null,
      }
    : undefined
}

const pickedTarget = (model: NewChatModel, value: string) => {
  if (value.startsWith('branch:')) {
    const base = value.slice('branch:'.length)

    return {
      ...unchipped(model, base !== model.base || model.worktree !== null),
      base,
      worktree: null,
    }
  }

  return undefined
}

export const checkoutPick = (
  model: NewChatModel,
  value: string | null,
  defaults: CheckoutDefaults,
) => {
  const picked =
    value === null ? undefined : (pickedMode(model, value, defaults) ?? pickedTarget(model, value))

  return picked === undefined ? {} : { ...picked, existingBranch: null }
}

export const orderedBranches = (checkout: ProjectCheckout, base: string | null) =>
  base === null
    ? checkout.branches
    : [base, ...checkout.branches.filter((branch) => branch !== base)]

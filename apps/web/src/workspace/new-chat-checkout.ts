import type { Checkout, ProjectCheckout, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'

import type { CheckoutDefaults } from '../settings/checkout-defaults.ts'
import { fanoutTarget } from './fanout-checkout.ts'
import { withoutFileChips } from './message-draft.ts'
import { movedMessage, WorktreeName } from './new-chat-draft.ts'
import type { NewChatModel } from './new-chat-state.ts'

export const isWorktreeName = Schema.is(WorktreeName)

export const baseBranch = (checkout: ProjectCheckout, model: Pick<NewChatModel, 'base'>) => {
  if (model.base !== null) {
    return checkout.branches.find((branch) => branch === model.base) ?? null
  }

  return (
    [checkout.defaultBranch, checkout.current].find(
      (branch) => branch && checkout.branches.includes(branch),
    ) ??
    checkout.branches[0] ??
    null
  )
}

type CheckoutTarget = Pick<
  NewChatModel,
  'base' | 'newWorktree' | 'fromRemote' | 'prefersRemote' | 'worktree' | 'existingBranch' | 'fanout'
>

export const editScope = (project: string | undefined, model: CheckoutTarget) =>
  JSON.stringify([
    project,
    model.base,
    model.worktree,
    model.newWorktree,
    model.fromRemote,
    model.prefersRemote,
    model.existingBranch,
    model.fanout !== null,
  ])

export const hasRemoteBase = ({ remoteBases }: ProjectCheckout, base: string | null) =>
  base !== null && remoteBases?.includes(base) === true

const newWorktree = (checkout: ProjectCheckout, model: CheckoutTarget, base: string): Checkout => {
  const fromRemote = model.fromRemote || (model.prefersRemote && hasRemoteBase(checkout, base))

  return { _tag: 'NewWorktree', base, ...(fromRemote && { fromRemote }) }
}

export const checkoutChoice = (
  checkout: ProjectCheckout | undefined,
  draft: CheckoutTarget,
): Checkout | undefined => {
  if (checkout === undefined) {
    return undefined
  }

  const model = fanoutTarget(checkout, draft)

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

  if (model.newWorktree) {
    return newWorktree(checkout, model, base)
  }

  return model.base === null || base === checkout.current
    ? { _tag: 'Current' }
    : { _tag: 'Branch', branch: base }
}

export const requestedCheckout = (checkout: ProjectCheckout | undefined, model: NewChatModel) => {
  const choice = checkoutChoice(checkout, model)

  return choice?._tag === 'NewWorktree' && model.branchName !== null && model.fanout === null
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
  ...((project !== shown || model.existingBranch !== null) && {
    message: movedMessage(model.message, project !== shown),
  }),
  error: null,
  ...(project !== shown && { branchName: null }),
  project,
  pickedFor: initial,
  base: null,
  worktree: null,
  existingBranch: null,
})

const startsWorktree = (model: NewChatModel) =>
  model.newWorktree && model.worktree === null && model.existingBranch === null && !model.sending

export const canNameWorktree = (model: NewChatModel) =>
  startsWorktree(model) && model.fanout === null

const pickedMode = (model: NewChatModel, value: string) => {
  if (value === 'current') {
    return {
      ...unchipped(model, true),
      base: null,
      branchName: null,
      newWorktree: false,
      worktree: null,
    }
  }

  if (value === 'worktree:remote') {
    return {
      ...unchipped(model, true),
      newWorktree: true,
      fromRemote: !startsWorktree(model) || !(model.fromRemote || model.prefersRemote),
      prefersRemote: false,
      worktree: null,
    }
  }

  return value === 'worktree:new'
    ? {
        ...unchipped(model, true),
        branchName: null,
        newWorktree:
          model.fanout !== null ||
          model.existingBranch !== null ||
          !model.newWorktree ||
          model.worktree !== null,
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
    value === null ? undefined : (pickedMode(model, value) ?? pickedTarget(model, value))

  if (picked === undefined) {
    return {}
  }

  const { newWorktree, fromRemote, prefersRemote } = { ...model, ...picked }

  return {
    ...picked,
    existingBranch: null,
    checkoutPicked:
      newWorktree !== defaults.newWorktree || fromRemote || prefersRemote !== defaults.fromRemote,
  }
}

export const orderedBranches = (checkout: ProjectCheckout, base: string | null) =>
  base === null || !checkout.branches.includes(base)
    ? checkout.branches
    : [base, ...checkout.branches.filter((branch) => branch !== base)]

export const checkedBranch = (
  checkout: ProjectCheckout,
  choice: Checkout | undefined,
  base: string | null,
) => (choice?._tag === 'Current' ? checkout.current : base)

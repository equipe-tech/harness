import type { ProjectCheckout } from '@harness/contracts/workspace-rpc'

import type { NewChatDraft } from './new-chat-draft.ts'

type Target = Pick<
  NewChatDraft,
  'base' | 'newWorktree' | 'fromRemote' | 'prefersRemote' | 'worktree' | 'existingBranch' | 'fanout'
>

const chosenBranch = (checkout: ProjectCheckout, model: Target) => {
  if (model.existingBranch !== null) {
    return model.existingBranch.branch
  }

  if (model.worktree !== null) {
    const worktree = checkout.worktrees.find(({ path }) => path === model.worktree)

    return worktree?.branch ?? model.worktree
  }

  return model.newWorktree || model.base !== null
    ? undefined
    : checkout.branches.find((branch) => branch === checkout.current)
}

export const fanoutTarget = <M extends Target>(checkout: ProjectCheckout, model: M): M => {
  if (model.fanout === null) {
    return model
  }

  const branch = chosenBranch(checkout, model)

  return {
    ...model,
    newWorktree: true,
    worktree: null,
    existingBranch: null,
    branchName: null,
    ...(branch !== undefined && { base: branch, fromRemote: false, prefersRemote: false }),
  }
}

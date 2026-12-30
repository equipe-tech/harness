import { AppDef } from './app-definition.ts'

export const roomLogUpdates = {
  RequestedOlderPosts: AppDef.update('RequestedOlderPosts', ($) => $.model),
  LoadedOlderPosts: AppDef.update('LoadedOlderPosts', ($) => $.model),
  FailedOlderPosts: AppDef.update('FailedOlderPosts', ($) => $.model),
}

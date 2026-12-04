import type { Extensions, ThreadExtras } from "./extensionTypes"

const none: ThreadExtras = {
  namePill: null,
  headerAction: null,
  panel: null,
  replacesComposer: null,
  aboveComposer: null,
  bubbleLabel: () => null
}

/** Nothing to add: every page and part of the dashboard is built in. */
export const extensions: Extensions = {
  routes: [],
  workspaceFreePaths: [],
  NavAfterApprovals: () => null,
  NavEnd: () => null,
  Banners: () => null,
  errorNotice: () => null,
  useThreadExtras: () => none
}

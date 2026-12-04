import type { ReactNode } from "react"
import type { RouteObject } from "react-router"
import type { Message } from "./api/messages"

/** What the conversation view adds around the thread (`useThreadExtras`). */
export interface ThreadExtras {
  /** Next to the contact's name. */
  readonly namePill: ReactNode
  /** At the end of the thread header. */
  readonly headerAction: ReactNode
  /** Under the header. */
  readonly panel: ReactNode
  /** Shown instead of the composer (null = the composer). */
  readonly replacesComposer: ReactNode | null
  /** Above the composer. */
  readonly aboveComposer: ReactNode
  /** A label under a message bubble. */
  readonly bubbleLabel: (message: Message) => ReactNode
}

export interface ThreadExtrasInput {
  readonly workspaceId: string
  readonly contact: string
  readonly replyable: boolean
  readonly messages: ReadonlyArray<Message>
  /** Errors of sends the server refused, newest first. */
  readonly refusedSends: ReadonlyArray<unknown>
  /** Puts text into the composer. */
  readonly setDraft: (text: string) => void
}

/** Pages and parts the dashboard can be extended with. `src/extensions.tsx` provides them. */
export interface Extensions {
  /** More pages inside the signed-in frame. */
  readonly routes: ReadonlyArray<RouteObject>
  /** Paths outside a workspace that still render (no "Create a workspace" screen). */
  readonly workspaceFreePaths: ReadonlyArray<string>
  /** Navigation links after Approvals, and at the end. */
  readonly NavAfterApprovals: () => ReactNode
  readonly NavEnd: () => ReactNode
  /** Banners at the top of every page of a workspace. */
  readonly Banners: (props: { readonly workspaceId: string }) => ReactNode
  /** A notice for an API error it knows (else null, and the caller shows its own). */
  readonly errorNotice: (error: unknown, options?: { readonly compact?: boolean }) => ReactNode | null
  readonly useThreadExtras: (input: ThreadExtrasInput) => ThreadExtras
}

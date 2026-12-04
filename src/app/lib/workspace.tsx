import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react"
import type { User, Workspace } from "../api/schemas"

const STORAGE_KEY = "simline.workspace"

const readStored = (): string | null => {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

/** `?workspaceId=` in the address (links in emails) picks the workspace, once. */
const fromUrl = (): string | null => {
  try {
    return new URLSearchParams(window.location.search).get("workspaceId")
  } catch {
    return null
  }
}

const writeStored = (id: string) => {
  try {
    localStorage.setItem(STORAGE_KEY, id)
  } catch {
    // Private mode or blocked storage: the choice just won't survive a reload.
  }
}

interface WorkspaceContextValue {
  readonly user: User
  readonly workspaces: ReadonlyArray<Workspace>
  /** null only when the account has no workspace at all (left every one). */
  readonly workspace: Workspace | null
  readonly selectWorkspace: (id: string) => void
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export const WorkspaceProvider = ({
  user,
  workspaces,
  children
}: {
  readonly user: User
  readonly workspaces: ReadonlyArray<Workspace>
  readonly children: ReactNode
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const linked = fromUrl()
    if (linked !== null && workspaces.some((w) => w.id === linked)) {
      writeStored(linked)
      return linked
    }
    return readStored()
  })
  const workspace = workspaces.find((w) => w.id === selectedId) ?? workspaces[0] ?? null
  const selectWorkspace = useCallback((id: string) => {
    writeStored(id)
    setSelectedId(id)
  }, [])
  const value = useMemo(() => ({ user, workspaces, workspace, selectWorkspace }), [user, workspaces, workspace, selectWorkspace])
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export const useWorkspaceContext = (): WorkspaceContextValue => {
  const value = useContext(WorkspaceContext)
  if (!value) throw new Error("useWorkspaceContext outside WorkspaceProvider")
  return value
}

import { Check, ChevronsUpDown, Plus } from "lucide-react"
import { type FormEvent, useEffect, useId, useRef, useState } from "react"
import { useCreateWorkspace } from "../api/queries"
import { useWorkspaceContext } from "../lib/workspace"
import { ErrorAlert } from "./ErrorAlert"

export const WorkspaceSwitcher = () => {
  const { workspaces, workspace, selectWorkspace } = useWorkspaceContext()
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (root.current && e.target instanceof Node && !root.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", onPointer)
    return () => document.removeEventListener("pointerdown", onPointer)
  }, [open])

  useEffect(() => {
    if (!open) setCreating(false)
  }, [open])

  const close = () => {
    setOpen(false)
    button.current?.focus()
  }

  return (
    <div
      className="switcher"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="switcher-button"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="visually-hidden">Workspace: </span>
        <span className="switcher-name">{workspace?.name ?? "No workspace"}</span>
        <ChevronsUpDown size={16} aria-hidden />
      </button>
      {open ? (
        <div className="menu" id={menuId}>
          <div className="menu-label">Workspaces</div>
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              className="menu-item"
              aria-current={w.id === workspace?.id ? "true" : undefined}
              onClick={() => {
                selectWorkspace(w.id)
                close()
              }}
            >
              <span className="check">{w.id === workspace?.id ? <Check size={16} aria-hidden /> : null}</span>
              <span className="menu-item-name">{w.name}</span>
              <span className="faint" style={{ fontSize: "var(--text-xs)" }}>
                {w.role === "owner" ? "Owner" : "Member"}
              </span>
            </button>
          ))}
          <div className="menu-sep" />
          {creating ? (
            <div className="menu-form">
              <CreateWorkspaceForm
                autoFocus
                onCreated={(id) => {
                  selectWorkspace(id)
                  close()
                }}
              />
            </div>
          ) : (
            <button type="button" className="menu-item" onClick={() => setCreating(true)}>
              <span className="check">
                <Plus size={16} aria-hidden />
              </span>
              <span className="menu-item-name">New workspace</span>
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}

export const CreateWorkspaceForm = ({
  onCreated,
  autoFocus = false
}: {
  readonly onCreated?: (workspaceId: string) => void
  readonly autoFocus?: boolean
}) => {
  const [name, setName] = useState("")
  const create = useCreateWorkspace()
  const inputId = useId()
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    create.mutate(trimmed, { onSuccess: (ws) => onCreated?.(ws.id) })
  }
  return (
    <form className="stack" onSubmit={submit}>
      <label className="label" htmlFor={inputId}>
        Workspace name
      </label>
      <input
        id={inputId}
        className="input"
        value={name}
        maxLength={100}
        placeholder="e.g. Front desk"
        autoFocus={autoFocus}
        onChange={(e) => setName(e.target.value)}
      />
      {create.isError ? <ErrorAlert error={create.error} /> : null}
      <button type="submit" className="btn btn-primary" disabled={create.isPending || !name.trim()}>
        {create.isPending ? "Creating…" : "Create workspace"}
      </button>
    </form>
  )
}

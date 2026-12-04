import { useQuery } from "@tanstack/react-query"
import { KeyRound, Plus, RefreshCw } from "lucide-react"
import { type FormEvent, useState } from "react"
import { ALL_KEY_SCOPES, type ApiKey, type KeyScope, keysQuery, useCreateKey, useRevokeKey } from "../../api/keys"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import { Dialog } from "../../components/Dialog"
import { ErrorAlert } from "../../components/ErrorAlert"
import { formatAgo, formatDate } from "../../lib/format"
import { GettingStartedLink } from "../onboarding/GettingStartedLink"
import { SecretDialog } from "./bits"

export const scopeLabel = (scopes: ReadonlyArray<KeyScope>) =>
  scopes.includes("send") && scopes.includes("read") ? "Send + read" : scopes.includes("send") ? "Send only" : "Read only"

const SCOPE_TEXT: Record<KeyScope, { readonly title: string; readonly text: string }> = {
  send: { title: "Send", text: "Send texts (POST /v1/messages)." },
  read: { title: "Read", text: "Read messages, statuses and conversations." }
}

/** The created key, held only while its reveal dialog is open. */
interface Revealed {
  readonly name: string
  readonly key: string
}

export const ApiKeys = ({ workspaceId }: { readonly workspaceId: string }) => {
  const keys = useQuery(keysQuery(workspaceId))
  const [creating, setCreating] = useState(false)
  const [revealed, setRevealed] = useState<Revealed | null>(null)
  const [revoking, setRevoking] = useState<ApiKey | null>(null)

  return (
    <section className="card" aria-labelledby="keys-title">
      <div className="card-head">
        <div>
          <h2 className="card-title" id="keys-title">
            API keys
          </h2>
          <p className="card-sub">
            Send with <code className="mono">Authorization: Bearer sl_live_…</code>. Anyone with a key can use this workspace's phones.
          </p>
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
          <Plus size={16} aria-hidden />
          Create key
        </button>
      </div>

      {keys.isPending ? (
        <div className="card-body" aria-busy="true" aria-label="Loading API keys">
          <span className="skeleton" style={{ width: "60%" }} />
        </div>
      ) : keys.isError ? (
        <div className="card-body stack">
          <ErrorAlert error={keys.error} />
          <div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void keys.refetch()}>
              <RefreshCw size={14} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : keys.data.length === 0 ? (
        <div className="card-empty">
          <span className="empty-icon" aria-hidden>
            <KeyRound size={18} />
          </span>
          <div>
            <p className="empty-title">No API keys yet</p>
            <p className="muted">Create one for each app or agent that sends texts, so you can revoke them one at a time.</p>
            <GettingStartedLink>New here? Start with the getting-started checklist</GettingStartedLink>
          </div>
        </div>
      ) : (
        <div className="dev-table key-table" role="table" aria-label="API keys">
          <div className="dev-thead" role="row">
            <span role="columnheader">Name</span>
            <span role="columnheader">Key</span>
            <span role="columnheader">Scopes</span>
            <span role="columnheader">Last used</span>
            <span role="columnheader">
              <span className="visually-hidden">Actions</span>
            </span>
          </div>
          {keys.data.map((key) => (
            <div key={key.id} className="dev-row" role="row">
              <span role="cell" className="key-name">
                <span className="row-title">{key.name}</span>
                <span className="row-sub">Created {formatDate(Date.parse(key.createdAt))}</span>
              </span>
              <span role="cell" className="mono key-prefix" title="Only the start of the key is stored in clear">
                {key.prefix}…
              </span>
              <span role="cell" className="key-scopes">
                <span className="dev-pill">{scopeLabel(key.scopes)}</span>
              </span>
              <span role="cell" className="key-used row-cell">
                <span className="mobile-only">Last used </span>
                {key.lastUsedAt ? formatAgo(Date.parse(key.lastUsedAt)) : "Never"}
              </span>
              <span role="cell" className="row-actions">
                <button type="button" className="btn btn-ghost btn-sm" aria-label={`Revoke ${key.name}`} onClick={() => setRevoking(key)}>
                  Revoke
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      {creating ? (
        <CreateKeyDialog
          workspaceId={workspaceId}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false)
            setRevealed(created)
          }}
        />
      ) : null}
      {revealed ? (
        <SecretDialog
          title="Your new API key"
          description={
            <>
              <strong>{revealed.name}</strong> is ready. Store it in your app's secrets, for example as{" "}
              <code className="mono">SIMLINE_API_KEY</code>.
            </>
          }
          secretLabel="API key"
          secret={revealed.key}
          warning="Simline only keeps a hash of it. Copy it now; if you lose it, revoke it and create a new one."
          onClose={() => setRevealed(null)}
        />
      ) : null}
      {revoking ? <RevokeKeyDialog workspaceId={workspaceId} apiKey={revoking} onClose={() => setRevoking(null)} /> : null}
    </section>
  )
}

const CreateKeyDialog = ({
  workspaceId,
  onClose,
  onCreated
}: {
  readonly workspaceId: string
  readonly onClose: () => void
  readonly onCreated: (revealed: Revealed) => void
}) => {
  const [name, setName] = useState("")
  const [scopes, setScopes] = useState<ReadonlyArray<KeyScope>>(ALL_KEY_SCOPES)
  const [touched, setTouched] = useState(false)
  const create = useCreateKey(workspaceId)
  const nameProblem = name.trim() ? null : "Give the key a name, like the app that will use it."
  const scopeProblem = scopes.length > 0 ? null : "Pick at least one scope."

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (nameProblem || scopeProblem) return
    create.mutate(
      { name: name.trim(), scopes },
      {
        // Hand the secret to the reveal dialog and drop the mutation's copy right away.
        onSuccess: (created) => {
          onCreated({ name: created.name, key: created.key })
          create.reset()
        }
      }
    )
  }

  return (
    <Dialog
      title="Create an API key"
      description="Keys belong to this workspace. Create one per app or agent."
      size="sm"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="create-key" className="btn btn-primary" disabled={create.isPending}>
            {create.isPending ? "Creating…" : "Create key"}
          </button>
        </>
      }
    >
      <form id="create-key" className="stack-lg" onSubmit={submit} noValidate>
        <div className="field">
          <label className="label" htmlFor="key-name">
            Name
          </label>
          <input
            id="key-name"
            className="input"
            autoComplete="off"
            maxLength={100}
            placeholder="Production backend"
            value={name}
            aria-invalid={touched && nameProblem !== null}
            aria-describedby={touched && nameProblem ? "key-name-error" : undefined}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          {touched && nameProblem ? (
            <p className="field-error" id="key-name-error">
              {nameProblem}
            </p>
          ) : null}
        </div>
        <fieldset className="fieldset">
          <legend className="label">Scopes</legend>
          {ALL_KEY_SCOPES.map((scope) => (
            <label key={scope} className="dev-check">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(e) => setScopes((s) => (e.target.checked ? ALL_KEY_SCOPES.filter((x) => x === scope || s.includes(x)) : s.filter((x) => x !== scope)))}
              />
              <span>
                <span className="check-title">{SCOPE_TEXT[scope].title}</span>
                <span className="hint check-text">{SCOPE_TEXT[scope].text}</span>
              </span>
            </label>
          ))}
          {touched && scopeProblem ? <p className="field-error">{scopeProblem}</p> : null}
          <p className="hint">Managing webhooks with a key needs both scopes.</p>
        </fieldset>
        {create.isError ? <ErrorAlert error={create.error} /> : null}
      </form>
    </Dialog>
  )
}

const RevokeKeyDialog = ({ workspaceId, apiKey, onClose }: { readonly workspaceId: string; readonly apiKey: ApiKey; readonly onClose: () => void }) => {
  const revoke = useRevokeKey(workspaceId)
  return (
    <ConfirmDialog
      title={`Revoke ${apiKey.name}?`}
      confirmLabel="Revoke key"
      pendingLabel="Revoking…"
      pending={revoke.isPending}
      error={revoke.error}
      errorOverrides={{ not_found: "This key was already revoked." }}
      onConfirm={() => revoke.mutate(apiKey.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      <p className="muted">
        Requests with <span className="mono">{apiKey.prefix}…</span> start failing with 401 right away. This can't be undone.
      </p>
    </ConfirmDialog>
  )
}

import { ArrowLeft, KeyRound } from "lucide-react"
import { useState } from "react"
import { Link, useNavigate } from "react-router"
import type { Device } from "../../api/schemas"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import { ErrorAlert } from "../../components/ErrorAlert"
import { formatDate } from "../../lib/format"
import { type Agent, type AgentWithKey, useDeleteAgent, useRotateAgentKey, useUpdateAgent } from "./api"
import { ConnectDialog } from "./CreateAgentDialog"
import { ConnectSnippets, fromNow } from "./parts"
import { fromForm, PolicyEditor, type PolicyErrors, type PolicyForm, toForm } from "./PolicyEditor"
import { KEY_PLACEHOLDER } from "./snippets"

export const AgentDetail = ({
  workspaceId,
  agent,
  devices
}: {
  readonly workspaceId: string
  readonly agent: Agent
  readonly devices: ReadonlyArray<Device>
}) => {
  const update = useUpdateAgent(workspaceId)
  const [form, setForm] = useState<PolicyForm>(() => toForm(agent.policy))
  const [errors, setErrors] = useState<PolicyErrors>({})
  const [saved, setSaved] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [rotated, setRotated] = useState<AgentWithKey | null>(null)
  const [deleting, setDeleting] = useState(false)

  const dirty = JSON.stringify(form) !== JSON.stringify(toForm(agent.policy))

  const save = () => {
    const result = fromForm(form)
    if ("errors" in result) {
      setErrors(result.errors)
      return
    }
    setErrors({})
    update.mutate(
      { id: agent.id, policy: result.policy },
      {
        onSuccess: (next) => {
          setForm(toForm(next.policy))
          setSaved(true)
        }
      }
    )
  }

  return (
    <section className="agent-detail" aria-labelledby="agent-title">
      <Link to="/agents" className="agent-back">
        <ArrowLeft size={16} aria-hidden />
        All agents
      </Link>
      <header className="agent-head">
        <div style={{ minWidth: 0 }}>
          <h2 id="agent-title" className="agent-title">
            {agent.name}
          </h2>
          <p className="agent-meta">
            {agent.lastUsedAt ? `Last used ${fromNow(agent.lastUsedAt)}` : "Not connected yet"} · created {formatDate(Date.parse(agent.createdAt))}
            {" · "}
            {agent.sentLast24h} {agent.sentLast24h === 1 ? "text" : "texts"} in 24 h
          </p>
        </div>
        <label className="agent-live">
          <span>{agent.enabled ? "Live" : "Paused"}</span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={agent.enabled}
            aria-label={agent.enabled ? `Pause ${agent.name}` : `Resume ${agent.name}`}
            disabled={update.isPending}
            onChange={(e) => update.mutate({ id: agent.id, enabled: e.target.checked })}
          />
        </label>
      </header>
      {!agent.enabled ? (
        <div className="alert alert-note" role="status">
          Paused: every tool call from this agent is refused until you resume it.
        </div>
      ) : null}

      <PolicyEditor
        form={form}
        onChange={(next) => {
          setForm(next)
          setSaved(false)
        }}
        devices={devices}
        errors={errors}
      />

      <div className="save-bar">
        {update.isError ? <ErrorAlert error={update.error} /> : null}
        {saved && !dirty ? (
          <span className="hint" role="status">
            Saved. Applies to the agent's next text.
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        {dirty ? (
          <button type="button" className="btn btn-ghost" onClick={() => setForm(toForm(agent.policy))}>
            Discard
          </button>
        ) : null}
        <button type="button" className="btn btn-primary" disabled={!dirty || update.isPending} onClick={save}>
          {update.isPending ? "Saving…" : "Save rules"}
        </button>
      </div>

      <section className="agent-section" aria-labelledby="connect-agent">
        <h3 id="connect-agent" className="section-title">
          Connect
        </h3>
        <p className="section-text">
          Uses key <code className="mono">{agent.keyPrefix}…</code>. Replace <code className="mono">{KEY_PLACEHOLDER}</code> with
          the key you saved when you created this agent, or rotate it to get a new one.
        </p>
        <ConnectSnippets agentKey={KEY_PLACEHOLDER} />
        <div className="row-buttons">
          <button type="button" className="btn btn-secondary" onClick={() => setRotating(true)}>
            <KeyRound size={16} aria-hidden />
            Rotate key
          </button>
          <button type="button" className="btn btn-danger-quiet" onClick={() => setDeleting(true)}>
            Delete agent
          </button>
        </div>
      </section>

      {rotating ? <RotateDialog workspaceId={workspaceId} agent={agent} onClose={() => setRotating(false)} onRotated={setRotated} /> : null}
      {rotated ? (
        <ConnectDialog
          title={`New key for ${rotated.name}`}
          description="The old key stopped working. Update your client with this one."
          agentKey={rotated.key}
          onClose={() => setRotated(null)}
        />
      ) : null}
      {deleting ? <DeleteDialog workspaceId={workspaceId} agent={agent} onClose={() => setDeleting(false)} /> : null}
    </section>
  )
}

const RotateDialog = ({
  workspaceId,
  agent,
  onClose,
  onRotated
}: {
  readonly workspaceId: string
  readonly agent: Agent
  readonly onClose: () => void
  readonly onRotated: (agent: AgentWithKey) => void
}) => {
  const rotate = useRotateAgentKey(workspaceId)
  return (
    <ConfirmDialog
      title={`Rotate ${agent.name}'s key?`}
      confirmLabel="Rotate key"
      pendingLabel="Rotating…"
      pending={rotate.isPending}
      error={rotate.error}
      onConfirm={() =>
        rotate.mutate(agent.id, {
          onSuccess: (next) => {
            onClose()
            onRotated(next)
          }
        })
      }
      onClose={onClose}
    >
      <p className="muted">The current key stops working right away. You'll get a new one to paste into your client.</p>
    </ConfirmDialog>
  )
}

const DeleteDialog = ({ workspaceId, agent, onClose }: { readonly workspaceId: string; readonly agent: Agent; readonly onClose: () => void }) => {
  const remove = useDeleteAgent(workspaceId)
  const navigate = useNavigate()
  return (
    <ConfirmDialog
      title={`Delete ${agent.name}?`}
      confirmLabel="Delete agent"
      pendingLabel="Deleting…"
      pending={remove.isPending}
      error={remove.error}
      errorOverrides={{ not_found: "This agent is already deleted." }}
      onConfirm={() =>
        remove.mutate(agent.id, {
          onSuccess: () => {
            onClose()
            void navigate("/agents", { replace: true })
          }
        })
      }
      onClose={onClose}
    >
      <p className="muted">
        Its key stops working and its pending approvals are dropped. Texts it already sent stay in your history.
      </p>
    </ConfirmDialog>
  )
}

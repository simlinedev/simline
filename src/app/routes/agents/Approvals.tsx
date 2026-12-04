import "./agents.css"
import { useQuery } from "@tanstack/react-query"
import { CircleCheck, RefreshCw, Sparkles } from "lucide-react"
import { useId, useState } from "react"
import { Link } from "react-router"
import { ErrorAlert } from "../../components/ErrorAlert"
import { useWorkspaceContext } from "../../lib/workspace"
import { type Approval, pendingApprovalsQuery, recentApprovalsQuery, useDecideApproval } from "./api"
import { fromNow } from "./parts"

const MAX_BODY = 1600

export const Approvals = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <ApprovalsPage key={workspace.id} workspaceId={workspace.id} />
}

const ApprovalsPage = ({ workspaceId }: { readonly workspaceId: string }) => {
  const pending = useQuery({ ...pendingApprovalsQuery(workspaceId), refetchInterval: 5_000 })
  const recent = useQuery(recentApprovalsQuery(workspaceId))
  const decided = (recent.data?.approvals ?? []).filter((a) => a.status !== "pending").slice(0, 20)

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Approvals</h1>
          <p className="page-subtitle">Texts your agents want to send. Approve, edit or deny them; requests expire after an hour.</p>
        </div>
      </div>

      {pending.isPending ? (
        <div className="approval-card loading-row" aria-busy="true" aria-label="Loading approvals">
          <span className="skeleton" style={{ width: "45%" }} />
          <span className="skeleton" style={{ width: "80%", height: 40 }} />
        </div>
      ) : pending.isError ? (
        <div className="stack">
          <ErrorAlert error={pending.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void pending.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : pending.data.approvals.length === 0 ? (
        <div className="empty">
          <span className="empty-icon" aria-hidden>
            <CircleCheck size={20} />
          </span>
          <h2 className="empty-title">Nothing waiting</h2>
          <p className="empty-text">
            When an agent's text needs your OK, it shows up here. You decide which texts need it on each <Link to="/agents">agent</Link>.
          </p>
        </div>
      ) : (
        <div className="approval-list" aria-label="Waiting for approval">
          {pending.data.approvals.map((a) => (
            <ApprovalCard key={a.id} workspaceId={workspaceId} approval={a} />
          ))}
        </div>
      )}

      {decided.length > 0 ? (
        <section className="section" aria-labelledby="recent-title" style={{ marginTop: 32 }}>
          <h2 id="recent-title" className="section-title" style={{ marginBottom: 12 }}>
            Recent decisions
          </h2>
          <div className="list recent-decisions">
            {decided.map((a) => (
              <div key={a.id} className="row decision-grid">
                <DecisionPill approval={a} />
                <span style={{ minWidth: 0 }}>
                  <span className="row-title" style={{ display: "block" }}>
                    <span className="mono">{a.contact}</span>
                    <span className="faint" style={{ fontWeight: 400 }}>
                      {" "}
                      · {a.agentName}
                    </span>
                  </span>
                  <span className="row-sub" style={{ display: "block" }}>
                    {a.status === "failed" && a.error ? a.error : a.body}
                  </span>
                </span>
                <span className="row-cell col-when num">{fromNow(a.decidedAt ?? a.expiresAt)}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}

const DecisionPill = ({ approval }: { readonly approval: Approval }) => {
  const label =
    approval.status === "approved"
      ? approval.originalBody !== null
        ? "Edited & sent"
        : "Sent"
      : approval.status === "denied"
        ? "Denied"
        : approval.status === "expired"
          ? "Expired"
          : "Failed"
  return (
    <span className="pill" data-status={approval.status}>
      {label}
    </span>
  )
}

export const ApprovalCard = ({ workspaceId, approval }: { readonly workspaceId: string; readonly approval: Approval }) => {
  const decide = useDecideApproval(workspaceId)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(approval.body)
  const id = useId()
  const pendingDecision = decide.isPending ? (decide.variables?.decision ?? null) : null

  const approve = () =>
    decide.mutate({ id: approval.id, decision: "approve", body: editing && draft.trim() !== approval.body ? draft.trim() : undefined })

  return (
    <article className="approval-card" aria-labelledby={`${id}-title`}>
      <header className="approval-head">
        <span className="ai-mark ai-mark-sm" aria-hidden>
          <Sparkles size={14} />
        </span>
        <p id={`${id}-title`} className="approval-title">
          <strong>{approval.agentName}</strong> wants to text
        </p>
        <span className="approval-when" title={`Expires ${new Date(approval.expiresAt).toLocaleString()}`}>
          {fromNow(approval.createdAt)} · expires {fromNow(approval.expiresAt)}
        </span>
      </header>
      <p className="approval-contact mono">{approval.contact}</p>
      {approval.reasons.length > 0 ? (
        <ul className="approval-reasons" aria-label="Outside its rules">
          {approval.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}
      {editing ? (
        <div className="field">
          <label className="visually-hidden" htmlFor={`${id}-body`}>
            Text to send
          </label>
          <textarea
            id={`${id}-body`}
            className="input textarea"
            rows={4}
            maxLength={MAX_BODY}
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
          />
          <span className="hint">
            {draft.length} / {MAX_BODY} characters{draft.length > 160 ? ` · ${Math.ceil(draft.length / 153)} SMS parts` : ""}
          </span>
        </div>
      ) : (
        <p className="bubble">{approval.body}</p>
      )}
      {decide.isError ? (
        <ErrorAlert error={decide.error} overrides={{ approval_closed: "Someone already decided this, or it expired." }} />
      ) : null}
      <div className="approval-actions">
        <button
          type="button"
          className="btn btn-primary approval-approve"
          disabled={decide.isPending || (editing && draft.trim() === "")}
          onClick={approve}
        >
          {pendingDecision === "approve" ? "Sending…" : editing ? "Send edited text" : "Approve & send"}
        </button>
        {editing ? (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={decide.isPending}
            onClick={() => {
              setEditing(false)
              setDraft(approval.body)
            }}
          >
            Cancel edit
          </button>
        ) : (
          <button type="button" className="btn btn-secondary" disabled={decide.isPending} onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost"
          disabled={decide.isPending}
          onClick={() => decide.mutate({ id: approval.id, decision: "deny" })}
        >
          {pendingDecision === "deny" ? "Denying…" : "Deny"}
        </button>
      </div>
    </article>
  )
}

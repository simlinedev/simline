import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ListChecks, LogOut, Mail } from "lucide-react"
import { useId, useState } from "react"
import { Link, useNavigate } from "react-router"
import { useDeleteAccount, useSignOut } from "../api/queries"
import { ConfirmDialog } from "../components/ConfirmDialog"
import { ErrorAlert } from "../components/ErrorAlert"
import { useWorkspaceContext } from "../lib/workspace"
import { onboardingQuery, useReopenOnboarding } from "./onboarding/api"

export const Account = () => {
  const { user, workspace, workspaces } = useWorkspaceContext()
  const signOut = useSignOut()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [deleting, setDeleting] = useState(false)
  const owned = workspaces.filter((w) => w.role === "owner")

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Account</h1>
          <p className="page-subtitle">Your sign-in details.</p>
        </div>
      </div>

      <section className="section" style={{ maxWidth: 640 }}>
        <dl className="kv">
          <dt>Email</dt>
          <dd>{user.email}</dd>
          <dt>Name</dt>
          <dd>{user.name ?? <span className="faint">Not set</span>}</dd>
          <dt>Workspaces</dt>
          <dd>
            {workspaces.length === 0
              ? "None"
              : workspaces.map((w) => (
                  <span key={w.id} style={{ display: "block" }}>
                    {w.name} <span className="faint">· {w.role === "owner" ? "Owner" : "Member"}</span>
                  </span>
                ))}
          </dd>
        </dl>
      </section>

      <section className="section" style={{ maxWidth: 640 }}>
        <h2 className="section-title">Emails</h2>
        <p className="section-text">Choose which updates Simline emails you: phone alerts, usage warnings, a weekly summary.</p>
        <Link to="/account/notifications" className="btn btn-secondary">
          <Mail size={16} aria-hidden />
          Email preferences
        </Link>
      </section>

      {workspace ? <ChecklistSection workspaceId={workspace.id} /> : null}

      <section className="section" style={{ maxWidth: 640 }}>
        <h2 className="section-title">Sign out</h2>
        <p className="section-text">Ends this session in this browser. Paired phones keep working.</p>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={signOut.isPending}
          onClick={() =>
            signOut.mutate(undefined, {
              onSuccess: async () => {
                await navigate("/sign-in?signedOut=1", { replace: true })
                queryClient.clear()
              }
            })
          }
        >
          <LogOut size={16} aria-hidden />
          {signOut.isPending ? "Signing out…" : "Sign out"}
        </button>
        {signOut.isError ? (
          <div style={{ marginTop: "var(--space-2)" }}>
            <ErrorAlert error={signOut.error} />
          </div>
        ) : null}
      </section>

      <section className="section" style={{ maxWidth: 640 }}>
        <h2 className="section-title">Delete account</h2>
        <div className="danger-zone">
          <p className="muted">
            Deletes your account and every workspace you're the only owner of
            {owned.length > 0 ? ` (${owned.map((w) => w.name).join(", ")})` : ""}, with their phones and pairing codes. Paired
            phones in those workspaces disconnect. This can't be undone.
          </p>
          <button type="button" className="btn btn-danger-quiet" style={{ flexShrink: 0 }} onClick={() => setDeleting(true)}>
            Delete account…
          </button>
        </div>
      </section>

      {deleting ? <DeleteAccountDialog email={user.email} onClose={() => setDeleting(false)} /> : null}
    </div>
  )
}

/** The "Get started" checklist can be hidden from the dashboard; this brings it back. */
const ChecklistSection = ({ workspaceId }: { readonly workspaceId: string }) => {
  const state = useQuery(onboardingQuery(workspaceId))
  const reopen = useReopenOnboarding()
  const navigate = useNavigate()
  const hidden = state.data?.dismissedAt != null
  return (
    <section className="section" style={{ maxWidth: 640 }}>
      <h2 className="section-title">Getting started checklist</h2>
      <p className="section-text">
        {hidden
          ? "You hid the checklist from your dashboard. Bring it back to pair a phone, send a test text and see next steps."
          : "Install the app, pair a phone, send a test text, and the optional next steps."}
      </p>
      {hidden ? (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={reopen.isPending}
          onClick={() => reopen.mutate(undefined, { onSuccess: () => void navigate("/onboarding") })}
        >
          <ListChecks size={16} aria-hidden />
          {reopen.isPending ? "Showing…" : "Show the checklist"}
        </button>
      ) : (
        <Link to="/onboarding" className="btn btn-secondary">
          <ListChecks size={16} aria-hidden />
          Open the checklist
        </Link>
      )}
      {reopen.isError ? (
        <div style={{ marginTop: "var(--space-2)" }}>
          <ErrorAlert error={reopen.error} />
        </div>
      ) : null}
    </section>
  )
}

const DeleteAccountDialog =({ email, onClose }: { readonly email: string; readonly onClose: () => void }) => {
  const [typed, setTyped] = useState("")
  const remove = useDeleteAccount()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const inputId = useId()
  const matches = typed.trim().toLowerCase() === email.toLowerCase()
  return (
    <ConfirmDialog
      title="Delete your account?"
      confirmLabel="Delete account"
      pendingLabel="Deleting…"
      pending={remove.isPending}
      confirmDisabled={!matches}
      error={remove.error}
      onConfirm={() =>
        remove.mutate(undefined, {
          onSuccess: async () => {
            await navigate("/sign-in?deleted=1", { replace: true })
            queryClient.clear()
          }
        })
      }
      onClose={onClose}
    >
      <p className="muted">
        Workspaces you solely own are deleted with their phones. You're removed from the others. This can't be undone.
      </p>
      <div className="field">
        <label className="label" htmlFor={inputId}>
          Type <span className="mono">{email}</span> to confirm
        </label>
        <input
          id={inputId}
          className="input"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </div>
    </ConfirmDialog>
  )
}

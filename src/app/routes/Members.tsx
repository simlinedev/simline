import { useQuery } from "@tanstack/react-query"
import { Check, RefreshCw } from "lucide-react"
import { type FormEvent, useState } from "react"
import { useNavigate } from "react-router"
import { membersQuery, useAddMember, useRemoveMember } from "../api/queries"
import type { Member, Role, Workspace } from "../api/schemas"
import { ConfirmDialog } from "../components/ConfirmDialog"
import { ErrorAlert } from "../components/ErrorAlert"
import { initials } from "../lib/format"
import { useWorkspaceContext } from "../lib/workspace"
import { extensions } from "../extensions"

export const Members = () => {
  const { workspace, user } = useWorkspaceContext()
  if (!workspace) return null
  return <MembersPage key={workspace.id} workspace={workspace} currentUserId={user.id} />
}

const MembersPage = ({ workspace, currentUserId }: { readonly workspace: Workspace; readonly currentUserId: string }) => {
  const members = useQuery(membersQuery(workspace.id))
  const [removing, setRemoving] = useState<Member | null>(null)
  const isOwner = workspace.role === "owner"
  const ownerCount = members.data?.filter((m) => m.role === "owner").length ?? 0

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Members</h1>
          <p className="page-subtitle">People who can manage {workspace.name}'s phones.</p>
        </div>
      </div>

      {isOwner ? <AddMember workspaceId={workspace.id} /> : null}

      <section className="section" aria-label="Current members">
        {members.isPending ? (
          <div className="list" aria-busy="true" aria-label="Loading members">
            <div className="row member-grid loading-row">
              <span className="avatar" />
              <span className="skeleton" style={{ width: "50%" }} />
            </div>
          </div>
        ) : members.isError ? (
          <div className="stack">
            <ErrorAlert error={members.error} />
            <div>
              <button type="button" className="btn btn-secondary" onClick={() => void members.refetch()}>
                <RefreshCw size={16} aria-hidden />
                Retry
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="list" role="table" aria-label="Members">
              <div className="list-head member-grid" role="row">
                <span role="columnheader">
              <span className="visually-hidden">Avatar</span>
            </span>
                <span role="columnheader">Person</span>
                <span role="columnheader" className="col-role">
                  Role
                </span>
                <span role="columnheader">
              <span className="visually-hidden">Actions</span>
            </span>
              </div>
              {members.data.map((member) => {
                const self = member.userId === currentUserId
                const canRemove = self || isOwner
                return (
                  <div key={member.userId} className="row member-grid" role="row">
                    <span className="avatar" role="cell" aria-hidden>
                      {initials(member.name, member.email)}
                    </span>
                    <span role="cell" style={{ minWidth: 0 }}>
                      <span className="row-title" style={{ display: "block" }}>
                        {member.name ?? member.email} {self ? <span className="you">(you)</span> : null}
                      </span>
                      {member.name ? (
                        <span className="row-sub" style={{ display: "block" }}>
                          {member.email}
                        </span>
                      ) : null}
                    </span>
                    <span className="row-cell col-role" role="cell">
                      {member.role === "owner" ? "Owner" : "Member"}
                    </span>
                    <span className="row-actions" role="cell">
                      {canRemove ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={self ? `Leave ${workspace.name}` : `Remove ${member.name ?? member.email}`}
                          onClick={() => setRemoving(member)}
                        >
                          {self ? "Leave" : "Remove"}
                        </button>
                      ) : null}
                    </span>
                  </div>
                )
              })}
            </div>
            {members.data.length === 1 && isOwner ? (
              <p className="hint" style={{ marginTop: "var(--space-3)" }}>
                It's just you so far. Add a teammate above once they've signed in to Simline.
              </p>
            ) : null}
          </>
        )}
      </section>

      {removing ? (
        <RemoveMemberDialog
          workspace={workspace}
          member={removing}
          self={removing.userId === currentUserId}
          lastOwner={removing.role === "owner" && ownerCount <= 1}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </div>
  )
}

const AddMember = ({ workspaceId }: { readonly workspaceId: string }) => {
  const [email, setEmail] = useState("")
  const [role, setRole] = useState<Role>("member")
  const add = useAddMember(workspaceId)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const address = email.trim()
    if (!address) return
    add.mutate({ email: address, role }, { onSuccess: () => setEmail("") })
  }
  return (
    <section className="section">
      <h2 className="section-title">Add a member</h2>
      <p className="section-text">They need a Simline account first: ask them to sign in once with this email.</p>
      <form className="add-member" onSubmit={submit}>
        <div className="field">
          <label className="label" htmlFor="member-email">
            Email
          </label>
          <input
            id="member-email"
            className="input"
            type="email"
            autoComplete="off"
            placeholder="teammate@company.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value)
              if (add.isSuccess || add.isError) add.reset()
            }}
          />
        </div>
        <div className="field">
          <label className="label" htmlFor="member-role">
            Role
          </label>
          <select id="member-role" className="select" value={role} onChange={(e) => setRole(e.target.value === "owner" ? "owner" : "member")}>
            <option value="member">Member</option>
            <option value="owner">Owner</option>
          </select>
        </div>
        <button type="submit" className="btn btn-primary" style={{ height: 40 }} disabled={add.isPending || !email.trim()}>
          {add.isPending ? "Adding…" : "Add"}
        </button>
      </form>
      {add.isError && extensions.errorNotice(add.error) ? (
        extensions.errorNotice(add.error)
      ) : add.isError ? (
        <ErrorAlert
          error={add.error}
          overrides={{
            not_found: `No Simline account uses ${add.variables.email}. Ask them to sign in once, then add them here.`,
            bad_request: "Enter a valid email address."
          }}
        />
      ) : null}
      {add.isSuccess ? (
        <p className="hint" role="status" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <Check size={14} aria-hidden /> Added {add.variables.email} as {add.variables.role === "owner" ? "an owner" : "a member"}.
        </p>
      ) : null}
    </section>
  )
}

const RemoveMemberDialog = ({
  workspace,
  member,
  self,
  lastOwner,
  onClose
}: {
  readonly workspace: Workspace
  readonly member: Member
  readonly self: boolean
  readonly lastOwner: boolean
  readonly onClose: () => void
}) => {
  const remove = useRemoveMember(workspace.id)
  const navigate = useNavigate()
  const who = member.name ?? member.email
  return (
    <ConfirmDialog
      title={self ? `Leave ${workspace.name}?` : `Remove ${who}?`}
      confirmLabel={self ? "Leave workspace" : "Remove"}
      pendingLabel={self ? "Leaving…" : "Removing…"}
      pending={remove.isPending}
      confirmDisabled={lastOwner}
      error={remove.error}
      onConfirm={() =>
        remove.mutate(
          { userId: member.userId, self },
          {
            onSuccess: () => {
              onClose()
              if (self) void navigate("/devices")
            }
          }
        )
      }
      onClose={onClose}
    >
      {lastOwner ? (
        <p className="alert alert-note">
          {self ? "You're" : `${who} is`} the only owner. Add another owner first: a workspace needs at least one.
        </p>
      ) : (
        <p className="muted">
          {self
            ? "You lose access to its phones and members. An owner can add you back."
            : `${who} loses access to ${workspace.name}'s phones and members. You can add them back later.`}
        </p>
      )}
    </ConfirmDialog>
  )
}

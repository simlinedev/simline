import { type FormEvent, useId, useState } from "react"
import { Dialog } from "../../components/Dialog"
import { ErrorAlert } from "../../components/ErrorAlert"
import { type AgentWithKey, type ApprovalMode, DEFAULT_POLICY, useCreateAgent } from "./api"
import { ConnectSnippets, KeyReveal } from "./parts"
import { ApprovalChoice } from "./PolicyEditor"

/**
 * New agent: a name and when to ask, then the key (shown once) with ready-to-paste config.
 * Fine-grained rules are edited on the agent afterwards.
 */
export const CreateAgentDialog = ({
  workspaceId,
  onClose,
  onCreated
}: {
  readonly workspaceId: string
  readonly onClose: () => void
  readonly onCreated: (agentId: string) => void
}) => {
  const create = useCreateAgent(workspaceId)
  const [name, setName] = useState("")
  const [approval, setApproval] = useState<ApprovalMode>("always")
  const [created, setCreated] = useState<AgentWithKey | null>(null)
  const id = useId()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    create.mutate(
      { name: name.trim(), policy: { ...DEFAULT_POLICY, approval } },
      {
        onSuccess: (agent) => {
          setCreated(agent)
          onCreated(agent.id)
        }
      }
    )
  }

  if (created) {
    return (
      <ConnectDialog
        title={`Connect ${created.name}`}
        description="Paste this into your AI client. It's the only time you'll see the key."
        agentKey={created.key}
        onClose={onClose}
      />
    )
  }

  return (
    <Dialog
      title="New agent"
      description="An agent is one AI client with its own key and rules, like Claude on your laptop."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={`${id}-form`} className="btn btn-primary" disabled={create.isPending || !name.trim()}>
            {create.isPending ? "Creating…" : "Create agent"}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} className="stack-lg" onSubmit={submit}>
        <div className="field">
          <label className="label" htmlFor={`${id}-name`}>
            Name
          </label>
          <input
            id={`${id}-name`}
            className="input"
            placeholder="Claude on Maya's laptop"
            maxLength={100}
            value={name}
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <fieldset className="policy-section">
          <legend className="label" style={{ marginBottom: 6 }}>
            When to ask you
          </legend>
          <ApprovalChoice value={approval} onChange={setApproval} name={`${id}-approval`} />
          <span className="hint" style={{ marginTop: 6, display: "block" }}>
            New agents send at most 20 texts an hour. Change contacts, pace, quiet hours and SIMs on the agent.
          </span>
        </fieldset>
        {create.isError ? <ErrorAlert error={create.error} /> : null}
      </form>
    </Dialog>
  )
}

/** The key reveal plus client snippets. Also used after rotating a key. */
export const ConnectDialog = ({
  title,
  description,
  agentKey,
  onClose
}: {
  readonly title: string
  readonly description: string
  readonly agentKey: string
  readonly onClose: () => void
}) => (
  <Dialog
    title={title}
    description={description}
    onClose={onClose}
    footer={
      <button type="button" className="btn btn-primary" onClick={onClose}>
        I saved the key
      </button>
    }
  >
    <div className="stack-lg">
      <div className="field">
        <span className="label">Agent key</span>
        <KeyReveal agentKey={agentKey} />
      </div>
      <div className="field">
        <span className="label">Add Simline to your client</span>
        <ConnectSnippets agentKey={agentKey} />
      </div>
    </div>
  </Dialog>
)

import "./agents.css"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Plus, RefreshCw, Sparkles } from "lucide-react"
import { useState } from "react"
import { Link, useNavigate, useParams } from "react-router"
import { devicesQuery } from "../../api/queries"
import { ErrorAlert } from "../../components/ErrorAlert"
import { useWorkspaceContext } from "../../lib/workspace"
import { AgentDetail } from "./AgentDetail"
import { type Agent, agentsQuery } from "./api"
import { CreateAgentDialog } from "./CreateAgentDialog"
import { McpUrl } from "./parts"
import { approvalLabel } from "./PolicyEditor"
import { SNIPPETS } from "./snippets"

export const Agents = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <AgentsPage key={workspace.id} workspaceId={workspace.id} />
}

const AgentsPage = ({ workspaceId }: { readonly workspaceId: string }) => {
  const agents = useQuery(agentsQuery(workspaceId))
  const devices = useQuery(devicesQuery(workspaceId))
  const { agentId } = useParams()
  const navigate = useNavigate()
  const [creating, setCreating] = useState(false)

  const list = agents.data ?? []
  // Desktop shows the first agent when none is picked; phones show the list until one is.
  const selected = list.find((a) => a.id === agentId) ?? (agentId === undefined ? list[0] : undefined)

  return (
    <div className="page page-wide">
      <div className="page-header">
        <div>
          <h1 className="page-title">Agents</h1>
          <p className="page-subtitle">AI that texts from your phone, with your rules and your approval.</p>
        </div>
        {list.length > 0 ? (
          <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus size={16} aria-hidden />
            New agent
          </button>
        ) : null}
      </div>

      <ConnectPanel hasAgents={list.length > 0} onCreate={() => setCreating(true)} hidden={agentId !== undefined} />

      {agents.isPending ? (
        <div className="list" aria-busy="true" aria-label="Loading agents">
          <div className="row loading-row">
            <span className="skeleton" style={{ width: "40%" }} />
          </div>
        </div>
      ) : agents.isError ? (
        <div className="stack">
          <ErrorAlert error={agents.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void agents.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : list.length === 0 ? (
        <HowItWorks />
      ) : agentId !== undefined && selected === undefined ? (
        <div className="alert alert-note" role="status">
          <span>
            This agent doesn't exist anymore. <Link to="/agents">See all agents</Link>
          </span>
        </div>
      ) : (
        <div className="agents" data-selected={agentId !== undefined}>
          <nav className="agent-list" aria-label="Agents">
            {list.map((agent) => (
              <AgentCard key={agent.id} agent={agent} active={agent.id === selected?.id} />
            ))}
          </nav>
          {selected ? (
            <AgentDetail key={selected.id} workspaceId={workspaceId} agent={selected} devices={devices.data ?? []} />
          ) : null}
        </div>
      )}

      {creating ? (
        <CreateAgentDialog
          workspaceId={workspaceId}
          onClose={() => setCreating(false)}
          onCreated={(id) => void navigate(`/agents/${id}`, { replace: agentId !== undefined })}
        />
      ) : null}
    </div>
  )
}

const AgentCard = ({ agent, active }: { readonly agent: Agent; readonly active: boolean }) => (
  <Link to={`/agents/${agent.id}`} className="agent-card" aria-current={active ? "page" : undefined}>
    <span className="agent-card-top">
      <span className="agent-card-name">{agent.name}</span>
      <span className="agent-status" data-state={agent.enabled ? "live" : "paused"}>
        <span className="agent-status-dot" aria-hidden />
        {agent.enabled ? "Live" : "Paused"}
      </span>
    </span>
    <span className="agent-card-sub">{approvalLabel(agent.policy.approval)}</span>
    <span className="agent-card-sub">
      {agent.sentLast24h} {agent.sentLast24h === 1 ? "text" : "texts"} in 24 h
      {agent.pendingApprovals > 0 ? (
        <>
          {" · "}
          <span className="ai-text">{agent.pendingApprovals} waiting</span>
        </>
      ) : null}
    </span>
    <ChevronRight size={16} aria-hidden className="agent-card-chevron" />
  </Link>
)

/** Paper 13: the MCP URL and the clients it works with. Full panel until there's an agent. */
const ConnectPanel = ({
  hasAgents,
  onCreate,
  hidden
}: {
  readonly hasAgents: boolean
  readonly onCreate: () => void
  readonly hidden: boolean
}) =>
  hasAgents ? (
    <section className="connect connect-compact" data-hide-mobile={hidden} aria-label="MCP server">
      <span className="ai-mark ai-mark-sm" aria-hidden>
        <Sparkles size={14} />
      </span>
      <span className="connect-label">MCP server</span>
      <McpUrl />
      <span className="connect-works">Claude Desktop, Claude Code, Cursor and any MCP client</span>
    </section>
  ) : (
    <section className="connect" aria-labelledby="connect-title">
      <div className="connect-head">
        <span className="ai-mark" aria-hidden>
          <Sparkles size={16} />
        </span>
        <h2 id="connect-title" className="connect-title">
          Connect your AI to Simline
        </h2>
      </div>
      <p className="connect-text">
        Any MCP client can send texts, read threads and check delivery from your phone. Each agent gets its own key and
        rules, and you approve what it sends.
      </p>
      <McpUrl />
      <div className="connect-row">
        <button type="button" className="btn btn-on-ink-primary" onClick={onCreate}>
          <Plus size={16} aria-hidden />
          Create your first agent
        </button>
        <span className="connect-works">
          Works with <strong>{SNIPPETS.map((s) => s.label).join(", ")}</strong> and any MCP client.
        </span>
      </div>
    </section>
  )

/** Below the Connect panel while there are no agents. */
const HowItWorks = () => (
  <section className="agents-intro" aria-labelledby="how-title">
    <h2 id="how-title" className="section-title">
      How it works
    </h2>
    <ol className="steps">
      <li>
        <span>
          <strong>Create an agent</strong> for each AI client. It gets its own key, so you can pause or revoke one without the others.
        </span>
      </li>
      <li>
        <span>
          <strong>Paste its config</strong> into Claude Desktop, Claude Code or Cursor. The agent can send texts, read threads and check
          delivery.
        </span>
      </li>
      <li>
        <span>
          <strong>Stay in control.</strong> Texts wait for you in Approvals, or go out on their own inside rules you set: who it may text,
          how often, when, and from which SIM.
        </span>
      </li>
    </ol>
  </section>
)

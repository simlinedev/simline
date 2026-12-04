import "./developers.css"
import { ArrowUpRight } from "lucide-react"
import { useWorkspaceContext } from "../../lib/workspace"
import { ApiKeys } from "./ApiKeys"
import { Quickstart } from "./Quickstart"
import { DOCS_URL } from "./snippets"
import { Webhooks } from "./Webhooks"

/** `/developers`: API keys, quickstart and webhooks for the selected workspace (Paper "03 Developers"). */
export const Developers = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <DevelopersPage key={workspace.id} workspaceId={workspace.id} />
}

const DevelopersPage = ({ workspaceId }: { readonly workspaceId: string }) => (
  <div className="page dev-page">
    <div className="page-header">
      <div>
        <h1 className="page-title">Developers</h1>
        <p className="page-subtitle">Send SMS from your code and get events pushed to your endpoints.</p>
      </div>
      <a className="btn btn-secondary" href={DOCS_URL} target="_blank" rel="noreferrer">
        Docs & API reference
        <ArrowUpRight size={16} aria-hidden />
      </a>
    </div>
    <div className="dev-grid">
      <div className="dev-col">
        <ApiKeys workspaceId={workspaceId} />
        <Webhooks workspaceId={workspaceId} />
      </div>
      <div className="dev-col">
        <Quickstart workspaceId={workspaceId} />
      </div>
    </div>
  </div>
)

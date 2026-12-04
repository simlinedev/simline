import "./messages.css"
import { useUnreadTotal } from "../../api/messages"

/** Unread inbound texts in the workspace, for the Messages nav entry. Hidden at zero. */
export const UnreadBadge = ({ workspaceId }: { readonly workspaceId: string | null }) => {
  const total = useUnreadTotal(workspaceId)
  if (!total) return null
  return (
    <span className="nav-badge" aria-label={`${total} unread`}>
      {total > 99 ? "99+" : total}
    </span>
  )
}

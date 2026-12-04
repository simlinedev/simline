import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { CodeXml, Inbox, ListChecks, Menu, MessageSquare, Plug, Smartphone, Sparkles, UserRound, Users } from "lucide-react"
import { useEffect, useState } from "react"
import { NavLink, Outlet, useLocation } from "react-router"
import { devicesQuery, meQuery } from "../api/queries"
import { Brand } from "../components/Logo"
import { CreateWorkspaceForm, WorkspaceSwitcher } from "../components/WorkspaceSwitcher"
import { initials } from "../lib/format"
import { useWorkspaceContext, WorkspaceProvider } from "../lib/workspace"
import { extensions } from "../extensions"
import { pendingApprovalsQuery } from "./agents/api"
import { UnreadBadge } from "./messages/UnreadBadge"
import { GetStartedNavLink } from "./onboarding/GetStartedNavLink"

/** Signed-in frame: sidebar (top bar + drawer on phones) and the page surface. */
export const AppLayout = () => {
  const { data: me } = useSuspenseQuery(meQuery)
  return (
    <WorkspaceProvider user={me.user} workspaces={me.workspaces}>
      <Frame />
    </WorkspaceProvider>
  )
}

const Frame = () => {
  const { user, workspace } = useWorkspaceContext()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const location = useLocation()
  useEffect(() => setDrawerOpen(false), [location.pathname])

  const devices = useQuery({ ...devicesQuery(workspace?.id ?? ""), enabled: workspace !== null })
  const approvals = useQuery({ ...pendingApprovalsQuery(workspace?.id ?? ""), enabled: workspace !== null })
  const pendingCount = approvals.data?.pendingCount ?? 0

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Brand />
        <button
          type="button"
          className="icon-btn"
          aria-label="Open navigation"
          aria-expanded={drawerOpen}
          aria-controls="sidebar"
          onClick={() => setDrawerOpen(true)}
        >
          <Menu size={20} aria-hidden />
        </button>
      </header>
      {drawerOpen ? <button type="button" className="scrim" aria-label="Close navigation" onClick={() => setDrawerOpen(false)} /> : null}
      <nav
        className="sidebar"
        id="sidebar"
        aria-label="Main"
        data-open={drawerOpen}
        onKeyDown={(e) => {
          if (e.key === "Escape") setDrawerOpen(false)
        }}
      >
        <Brand />
        <WorkspaceSwitcher />
        <div className="nav">
          {workspace ? <GetStartedNavLink workspaceId={workspace.id} icon={<ListChecks size={18} aria-hidden />} /> : null}
          <NavLink to="/messages" className="nav-link">
            <MessageSquare size={18} aria-hidden />
            Messages
            <UnreadBadge workspaceId={workspace?.id ?? null} />
          </NavLink>
          <NavLink to="/devices" className="nav-link">
            <Smartphone size={18} aria-hidden />
            Devices
            {devices.data ? (
              <span className="nav-count" aria-label={`${devices.data.length} paired`}>
                {devices.data.length}
              </span>
            ) : null}
          </NavLink>
          <NavLink to="/agents" className="nav-link">
            <Sparkles size={18} aria-hidden />
            Agents
          </NavLink>
          <NavLink to="/approvals" className="nav-link">
            <Inbox size={18} aria-hidden />
            Approvals
            {pendingCount > 0 ? (
              <span className="nav-badge-ai" aria-label={`${pendingCount} waiting`}>
                {pendingCount}
              </span>
            ) : null}
          </NavLink>
          <extensions.NavAfterApprovals />
          <NavLink to="/integrations/telegram" className="nav-link">
            <Plug size={18} aria-hidden />
            Integrations
          </NavLink>
          <NavLink to="/members" className="nav-link">
            <Users size={18} aria-hidden />
            Members
          </NavLink>
          <NavLink to="/developers" className="nav-link">
            <CodeXml size={18} aria-hidden />
            Developers
          </NavLink>
          <NavLink to="/account" className="nav-link">
            <UserRound size={18} aria-hidden />
            Account
          </NavLink>
          <extensions.NavEnd />
        </div>
        <div className="sidebar-footer">
          <span className="avatar" aria-hidden>
            {initials(user.name, user.email)}
          </span>
          <span className="who">
            <span className="who-name">{user.name ?? user.email.split("@")[0]}</span>
            <span className="who-email">{user.email}</span>
          </span>
        </div>
      </nav>
      <div className="main">
        <main className="surface" id="main" tabIndex={-1}>
          {workspace ? <extensions.Banners workspaceId={workspace.id} /> : null}
          {workspace || ["/account", ...extensions.workspaceFreePaths].some((p) => location.pathname.startsWith(p)) ? <Outlet /> : <NoWorkspace />}
        </main>
      </div>
    </div>
  )
}

const NoWorkspace = () => (
  <div className="page">
    <div className="page-header">
      <div>
        <h1 className="page-title">Create a workspace</h1>
        <p className="page-subtitle">You're not in any workspace yet. Phones and members belong to one.</p>
      </div>
    </div>
    <div style={{ maxWidth: 400 }}>
      <CreateWorkspaceForm />
    </div>
  </div>
)

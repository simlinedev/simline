import { useQuery } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { NavLink } from "react-router"
import { onboardingQuery, REQUIRED_STEPS, requiredDone } from "./api"

/** Sidebar entry while the checklist is unfinished and not hidden, with its progress. */
export const GetStartedNavLink = ({ workspaceId, icon }: { readonly workspaceId: string; readonly icon: ReactNode }) => {
  const state = useQuery(onboardingQuery(workspaceId))
  if (!state.data || state.data.complete || state.data.dismissedAt !== null) return null
  const done = requiredDone(state.data.steps)
  return (
    <NavLink to="/onboarding" className="nav-link">
      {icon}
      Get started
      <span className="nav-progress" aria-label={`${done} of ${REQUIRED_STEPS.length} done`}>
        {done}/{REQUIRED_STEPS.length}
      </span>
    </NavLink>
  )
}

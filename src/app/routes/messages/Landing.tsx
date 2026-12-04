import { useQuery } from "@tanstack/react-query"
import { Navigate } from "react-router"
import { devicesQuery } from "../../api/queries"
import { useWorkspaceContext } from "../../lib/workspace"
import { onboardingQuery } from "../onboarding/api"

/**
 * `/` after sign-in: the "Get started" checklist until its three steps are done (or it was
 * hidden), then the inbox once a phone is paired, else Devices to pair one. If the checklist
 * can't load, it falls back to the phone check rather than blocking the dashboard.
 */
export const Landing = () => {
  const { workspace } = useWorkspaceContext()
  const enabled = workspace !== null
  const onboarding = useQuery({ ...onboardingQuery(workspace?.id ?? ""), enabled })
  const devices = useQuery({ ...devicesQuery(workspace?.id ?? ""), enabled })
  if (!workspace) return <Navigate to="/devices" replace />
  if (onboarding.data && !onboarding.data.complete && onboarding.data.dismissedAt === null) return <Navigate to="/onboarding" replace />
  if (devices.isError) return <Navigate to="/devices" replace />
  if (onboarding.isPending || devices.isPending) return <div className="center-state" aria-busy="true" aria-label="Loading" />
  return <Navigate to={devices.data.length > 0 ? "/messages" : "/devices"} replace />
}

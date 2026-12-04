/**
 * Onboarding checklist and email preferences (src/api/notifications).
 * The checklist's steps come from the server, derived from real data (phones, texts, keys…).
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { Schema } from "effect"
import { requestJson, requestVoid, run } from "../../api/client"
import { queryKeys } from "../../api/queries"

export const OnboardingSteps = Schema.Struct({
  app: Schema.Boolean,
  phone: Schema.Boolean,
  testText: Schema.Boolean,
  apiKey: Schema.Boolean,
  agent: Schema.Boolean,
  telegram: Schema.Boolean,
  teammate: Schema.Boolean
})
export type OnboardingSteps = typeof OnboardingSteps.Type

export const OnboardingState = Schema.Struct({
  workspaceId: Schema.String,
  steps: OnboardingSteps,
  /** The three required steps are done. */
  complete: Schema.Boolean,
  dismissedAt: Schema.NullOr(Schema.String)
})
export type OnboardingState = typeof OnboardingState.Type

export const Preferences = Schema.Struct({
  onboarding: Schema.Boolean,
  phoneAlerts: Schema.Boolean,
  usage: Schema.Boolean,
  weeklySummary: Schema.Boolean
})
export type Preferences = typeof Preferences.Type

const PreferencesResponse = Schema.Struct({ email: Schema.String, preferences: Preferences })
export type PreferencesResponse = typeof PreferencesResponse.Type

/** The required steps, in order. */
export const REQUIRED_STEPS = ["app", "phone", "testText"] as const satisfies ReadonlyArray<keyof OnboardingSteps>

export const requiredDone = (steps: OnboardingSteps) => REQUIRED_STEPS.filter((s) => steps[s]).length

export const onboardingApi = {
  state: (workspaceId: string, signal?: AbortSignal) =>
    run(requestJson(`/v1/onboarding?workspaceId=${encodeURIComponent(workspaceId)}`, OnboardingState, { signal })),
  dismiss: () => run(requestVoid("/v1/onboarding/dismiss", { method: "POST", body: {} })),
  reopen: () => run(requestVoid("/v1/onboarding/reopen", { method: "POST", body: {} })),
  preferences: (signal?: AbortSignal) => run(requestJson("/v1/notifications/preferences", PreferencesResponse, { signal })),
  updatePreferences: (patch: Partial<Preferences>) =>
    run(requestJson("/v1/notifications/preferences", PreferencesResponse, { method: "PATCH", body: patch }))
}

export const onboardingKeys = {
  /** Workspace-scoped: steps depend on the workspace's data. */
  state: (workspaceId: string) => [...queryKeys.workspace(workspaceId), "onboarding"] as const,
  /** User-scoped. */
  preferences: ["notification-preferences"] as const
}

export const onboardingQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: onboardingKeys.state(workspaceId),
    queryFn: ({ signal }) => onboardingApi.state(workspaceId, signal),
    staleTime: 15_000
  })

export const preferencesQuery = queryOptions({
  queryKey: onboardingKeys.preferences,
  queryFn: ({ signal }) => onboardingApi.preferences(signal)
})

/** Dismissal is per user, so every workspace's cached checklist is refreshed. */
const useDismissal = (fn: () => Promise<void>, dismissed: boolean) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      const at = dismissed ? new Date().toISOString() : null
      qc.setQueriesData<OnboardingState>({ predicate: (q) => q.queryKey[2] === "onboarding" }, (old) => (old ? { ...old, dismissedAt: at } : old))
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[2] === "onboarding" })
    }
  })
}

export const useDismissOnboarding = () => useDismissal(onboardingApi.dismiss, true)
export const useReopenOnboarding = () => useDismissal(onboardingApi.reopen, false)

/** Saves one switch; the cache takes the server's answer. */
export const useUpdatePreferences = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: Partial<Preferences>) => onboardingApi.updatePreferences(patch),
    onSuccess: (data) => qc.setQueryData(onboardingKeys.preferences, data)
  })
}

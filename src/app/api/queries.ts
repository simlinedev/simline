import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query"
import { api, type InboundFiltersInput, type SimPatch } from "./client"
import type { Device, Role } from "./schemas"

/** Query keys. Workspace-scoped data sits under `["workspace", id]` so one prefix clears it. */
export const queryKeys = {
  me: ["me"] as const,
  workspace: (workspaceId: string) => ["workspace", workspaceId] as const,
  members: (workspaceId: string) => ["workspace", workspaceId, "members"] as const,
  devices: (workspaceId: string) => ["workspace", workspaceId, "devices"] as const,
  inboundFilters: (workspaceId: string, deviceId: string) => ["workspace", workspaceId, "inbound-filters", deviceId] as const
}

export const meQuery = queryOptions({
  queryKey: queryKeys.me,
  queryFn: ({ signal }) => api.me(signal),
  staleTime: 60_000
})

export const membersQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: queryKeys.members(workspaceId),
    queryFn: ({ signal }) => api.members(workspaceId, signal)
  })

export const devicesQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: queryKeys.devices(workspaceId),
    queryFn: ({ signal }) => api.devices(workspaceId, signal)
  })

/** A phone's inbound filters. */
export const inboundFiltersQuery = (workspaceId: string, deviceId: string) =>
  queryOptions({
    queryKey: queryKeys.inboundFilters(workspaceId, deviceId),
    queryFn: ({ signal }) => api.inboundFilters(deviceId, signal)
  })

// ── Mutations ────────────────────────────────────────────────────────────────

export const useCreateWorkspace = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => api.createWorkspace(name),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.me })
  })
}

export const useAddMember = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly email: string; readonly role: Role }) => api.addMember(workspaceId, input.email, input.role),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.members(workspaceId) })
  })
}

/** Removing someone else refreshes the member list; leaving also refreshes `me` (workspace list). */
export const useRemoveMember = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly userId: string; readonly self: boolean }) => api.removeMember(workspaceId, input.userId),
    onSuccess: async (_, input) => {
      if (input.self) {
        qc.removeQueries({ queryKey: queryKeys.workspace(workspaceId) })
        await qc.invalidateQueries({ queryKey: queryKeys.me })
      } else {
        await qc.invalidateQueries({ queryKey: queryKeys.members(workspaceId) })
      }
    }
  })
}

export const useCreatePairingCode = (workspaceId: string) =>
  useMutation({ mutationFn: () => api.createPairingCode(workspaceId) })

export const useUnpairDevice = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (deviceId: string) => api.unpairDevice(deviceId),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.devices(workspaceId) })
  })
}

/**
 * Edits one SIM. The answer replaces that SIM in the cached device list right away (and the
 * old default loses its flag), then the list is refetched for the server's view.
 */
export const useUpdateSim = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { readonly deviceId: string; readonly simId: string; readonly patch: SimPatch }) =>
      api.updateSim(input.deviceId, input.simId, input.patch),
    onSuccess: async (sim) => {
      qc.setQueryData<ReadonlyArray<Device>>(queryKeys.devices(workspaceId), (devices) =>
        devices?.map((d) =>
          d.id !== sim.deviceId
            ? d
            : {
                ...d,
                sims: d.sims.map((s) => (s.id === sim.id ? sim : sim.isDefaultSender ? { ...s, isDefaultSender: false } : s))
              }
        )
      )
      await qc.invalidateQueries({ queryKey: queryKeys.devices(workspaceId) })
    }
  })
}

/** Replaces a phone's inbound filters; the server pushes them to the phone. */
export const useSaveInboundFilters = (workspaceId: string, deviceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: InboundFiltersInput) => api.saveInboundFilters(deviceId, input),
    onSuccess: (filters) => qc.setQueryData(queryKeys.inboundFilters(workspaceId, deviceId), filters)
  })
}

/**
 * Sign-out and account deletion leave cached data in place: the caller navigates to
 * /sign-in first (its loader re-checks the session), then clears the cache, so mounted
 * signed-in screens never refetch into a 401.
 */
export const useSignOut = () => useMutation({ mutationFn: () => api.signOut() })

export const useDeleteAccount = () => useMutation({ mutationFn: () => api.deleteAccount() })

import { useQuery } from "@tanstack/react-query"
import { Plus, RefreshCw, Smartphone } from "lucide-react"
import { useState } from "react"
import { Link } from "react-router"
import { devicesQuery, useUnpairDevice } from "../api/queries"
import type { Device } from "../api/schemas"
import { ConfirmDialog } from "../components/ConfirmDialog"
import { DeviceIcon, deviceKindLabel, DeviceStatus, IPHONE_DELIVERY_NOTE, isIphoneViaMac, SimChip } from "../components/DeviceBits"
import { ErrorAlert } from "../components/ErrorAlert"
import { ANDROID_APP_URL } from "../lib/config"
import { formatDate, formatDateTime } from "../lib/format"
import { GettingStartedLink } from "./onboarding/GettingStartedLink"
import { useWorkspaceContext } from "../lib/workspace"
import { PairDialog } from "./PairDialog"

export const Devices = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <DevicesPage key={workspace.id} workspaceId={workspace.id} workspaceName={workspace.name} />
}

const DevicesPage = ({ workspaceId, workspaceName }: { readonly workspaceId: string; readonly workspaceName: string }) => {
  const devices = useQuery(devicesQuery(workspaceId))
  const [pairing, setPairing] = useState<ReadonlySet<string> | null>(null)
  const [unpairing, setUnpairing] = useState<Device | null>(null)

  const startPairing = () => setPairing(new Set((devices.data ?? []).map((d) => d.id)))
  const hasDevices = (devices.data?.length ?? 0) > 0

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Devices</h1>
          <p className="page-subtitle">Phones that send and receive texts for {workspaceName}: Android phones, and iPhones through Simline for Mac.</p>
        </div>
        {hasDevices ? (
          <button type="button" className="btn btn-primary" onClick={startPairing}>
            <Plus size={16} aria-hidden />
            Pair a phone
          </button>
        ) : null}
      </div>

      {devices.isPending ? (
        <LoadingList />
      ) : devices.isError ? (
        <div className="stack">
          <ErrorAlert error={devices.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void devices.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : hasDevices ? (
        <div className="list" role="table" aria-label="Paired phones">
          <div className="list-head device-grid" role="row">
            <span role="columnheader">
              <span className="visually-hidden">Type</span>
            </span>
            <span role="columnheader">Phone</span>
            <span role="columnheader" className="col-status">
              Status
            </span>
            <span role="columnheader" className="col-paired">
              Paired
            </span>
            <span role="columnheader">
              <span className="visually-hidden">Actions</span>
            </span>
          </div>
          {devices.data.map((device) => (
            <div key={device.id} className="row device-grid" role="row">
              <span className="row-icon" role="cell" aria-hidden>
                <DeviceIcon device={device} />
              </span>
              <span role="cell" style={{ minWidth: 0 }}>
                <Link to={`/devices/${encodeURIComponent(device.id)}`} className="row-title row-link">
                  {device.name}
                </Link>
                <span className="row-sub" style={{ display: "block" }}>
                  {deviceKindLabel(device)}
                </span>
                {device.sims.some((s) => s.present) ? (
                  <span
                    className="sim-chips"
                    aria-label={isIphoneViaMac(device) ? `Number of the iPhone connected to ${device.name}` : `SIMs in ${device.name}`}
                  >
                    {device.sims
                      .filter((s) => s.present)
                      .map((sim) => (
                        <SimChip key={sim.id} sim={sim} iphone={isIphoneViaMac(device)} />
                      ))}
                  </span>
                ) : null}
                {isIphoneViaMac(device) ? <span className="row-note">{IPHONE_DELIVERY_NOTE}</span> : null}
              </span>
              <span className="row-cell col-status" role="cell">
                <DeviceStatus device={device} />
              </span>
              <span className="row-cell col-paired num" role="cell" title={formatDateTime(device.createdAt)}>
                <span className="mobile-only">Paired </span>
                {formatDate(device.createdAt)}
              </span>
              <span className="row-actions" role="cell">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={`Unpair ${device.name}`}
                  onClick={() => setUnpairing(device)}
                >
                  Unpair
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <EmptyDevices onPair={startPairing} />
      )}

      {pairing ? <PairDialog workspaceId={workspaceId} knownDeviceIds={pairing} onClose={() => setPairing(null)} /> : null}
      {unpairing ? <UnpairDialog workspaceId={workspaceId} device={unpairing} onClose={() => setUnpairing(null)} /> : null}
    </div>
  )
}

const EmptyDevices = ({ onPair }: { readonly onPair: () => void }) => (
  <div className="empty">
    <span className="empty-icon" aria-hidden>
      <Smartphone size={20} />
    </span>
    <h2 className="empty-title">Pair your first phone</h2>
    <p className="empty-text">
      Simline sends and receives texts through a phone you own, on its SIM and plan: any Android phone running Android 8 or
      later, or your iPhone through Simline for Mac.
    </p>
    <ol className="steps">
      <li>
        <span>
          <strong>Install the app:</strong> Simline for Android on the phone with the SIM, or Simline for Mac on the Mac that
          gets your iPhone's texts.
        </span>
      </li>
      <li>
        <span>
          <strong>Create a pairing code</strong> here and enter it in the app.
        </span>
      </li>
    </ol>
    <div className="empty-actions">
      <button type="button" className="btn btn-primary" onClick={onPair}>
        <Plus size={16} aria-hidden />
        Pair a phone
      </button>
      <a className="btn btn-secondary" href={ANDROID_APP_URL}>
        Get the Android app
      </a>
    </div>
    <GettingStartedLink />
  </div>
)

const LoadingList = () => (
  <div className="list" aria-busy="true" aria-label="Loading phones">
    {[0, 1].map((i) => (
      <div key={i} className="row device-grid loading-row">
        <span className="row-icon" />
        <span className="stack">
          <span className="skeleton" style={{ width: "40%" }} />
          <span className="skeleton" style={{ width: "65%", height: 10 }} />
        </span>
      </div>
    ))}
  </div>
)

const UnpairDialog = ({
  workspaceId,
  device,
  onClose
}: {
  readonly workspaceId: string
  readonly device: Device
  readonly onClose: () => void
}) => {
  const unpair = useUnpairDevice(workspaceId)
  return (
    <ConfirmDialog
      title={`Unpair ${device.name}?`}
      confirmLabel="Unpair"
      pendingLabel="Unpairing…"
      pending={unpair.isPending}
      error={unpair.error}
      errorOverrides={{ not_found: "This phone is already unpaired." }}
      onConfirm={() => unpair.mutate(device.id, { onSuccess: onClose })}
      onClose={onClose}
    >
      <p className="muted">
        The phone disconnects right away and stops sending and receiving for this workspace. To use it again, pair it with a
        new code.
      </p>
    </ConfirmDialog>
  )
}

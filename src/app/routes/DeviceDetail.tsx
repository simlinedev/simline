import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, RefreshCw, Smartphone } from "lucide-react"
import { type FormEvent, useId, useState } from "react"
import { Link, useParams } from "react-router"
import { devicesQuery, useUpdateSim } from "../api/queries"
import type { Device, Sim } from "../api/schemas"
import {
  BatteryLabel,
  deviceKindLabel,
  DeviceStatus,
  IPHONE_DELIVERY_NOTE,
  isIphoneViaMac,
  presenceOf,
  simSlotName,
  UNREACHABLE_HELP,
  UpdateNote,
  updateHelp
} from "../components/DeviceBits"
import { ErrorAlert } from "../components/ErrorAlert"
import { formatAgo, formatDate, formatDateTime, formatPhoneNumber, isE164, normalizePhoneNumber } from "../lib/format"
import { useWorkspaceContext } from "../lib/workspace"
import { InboundFiltersSection } from "./DeviceDetailFilters"

/**
 * `/devices/:deviceId`: one phone, its presence, its SIMs (label, number, default, sending) and,
 * for Android phones, which incoming texts it forwards.
 */
export const DeviceDetail = () => {
  const { workspace } = useWorkspaceContext()
  const { deviceId = "" } = useParams()
  if (!workspace) return null
  return <DeviceDetailPage key={`${workspace.id}/${deviceId}`} workspaceId={workspace.id} deviceId={deviceId} />
}

const BackLink = () => (
  <Link to="/devices" className="back-link">
    <ArrowLeft size={16} aria-hidden />
    Devices
  </Link>
)

const DeviceDetailPage = ({ workspaceId, deviceId }: { readonly workspaceId: string; readonly deviceId: string }) => {
  const devices = useQuery(devicesQuery(workspaceId))
  const device = devices.data?.find((d) => d.id === deviceId)

  if (devices.isPending) {
    return (
      <div className="page" aria-busy="true" aria-label="Loading phone">
        <BackLink />
        <span className="skeleton" style={{ width: 220, height: 24 }} />
      </div>
    )
  }
  if (devices.isError) {
    return (
      <div className="page stack">
        <BackLink />
        <ErrorAlert error={devices.error} />
        <div>
          <button type="button" className="btn btn-secondary" onClick={() => void devices.refetch()}>
            <RefreshCw size={16} aria-hidden />
            Retry
          </button>
        </div>
      </div>
    )
  }
  if (!device) {
    return (
      <div className="page">
        <BackLink />
        <div className="empty">
          <h1 className="empty-title">Phone not found</h1>
          <p className="empty-text">It may have been unpaired, or it belongs to another workspace.</p>
        </div>
      </div>
    )
  }
  return <DeviceView workspaceId={workspaceId} device={device} />
}

const DeviceView = ({ workspaceId, device }: { readonly workspaceId: string; readonly device: Device }) => {
  const present = device.sims.filter((s) => s.present)
  const absent = device.sims.filter((s) => !s.present)
  const iphone = isIphoneViaMac(device)
  const legacyAndroid = !iphone && device.androidVersion !== null && Number.parseInt(device.androidVersion, 10) < 10
  const presence = presenceOf(device)

  return (
    <div className="page">
      <BackLink />
      <div className="page-header">
        <div>
          <h1 className="page-title">{device.name}</h1>
          <p className="page-subtitle">
            {deviceKindLabel(device)}
            {iphone && device.osVersion ? ` · macOS ${device.osVersion}` : ""}
          </p>
        </div>
      </div>

      <dl className="facts">
        <div className="fact">
          <dt>Status</dt>
          <dd>
            <DeviceStatus device={{ ...device, battery: null }} help={false} />
          </dd>
        </div>
        <div className="fact">
          <dt>Battery</dt>
          <dd>{device.connected ? <BatteryLabel battery={device.battery} /> : <span className="faint">While connected</span>}</dd>
        </div>
        <div className="fact">
          <dt>App</dt>
          <dd>
            <span className="mono">{device.appVersion}</span>
            <UpdateNote device={device} />
          </dd>
        </div>
        <div className="fact">
          <dt>Paired</dt>
          <dd title={formatDateTime(device.createdAt)}>{formatDate(device.createdAt)}</dd>
        </div>
      </dl>

      {presence === "update_required" ? (
        <div className="alert" role="alert" style={{ margin: "var(--space-4) 0 var(--space-5)" }}>
          <span>
            {iphone ? "This Mac runs" : "This phone runs"} Simline {device.appVersion}, which is no longer supported, so it
            doesn't send or receive texts. Texts for it wait until it is updated (or expire). {updateHelp(device)}
            {device.updateUrl ? (
              <>
                {" "}
                <a href={device.updateUrl} target="_blank" rel="noreferrer">
                  Get the update
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}

      {presence === "unreachable" ? (
        <div className="alert alert-note" role="note" style={{ margin: "var(--space-4) 0 var(--space-5)" }}>
          <span>
            {iphone
              ? "This Mac didn't reconnect, so texts wait until it's back. Check that the Mac is awake and Simline for Mac is running."
              : `This phone didn't answer when Simline tried to wake it, so texts wait until it's back. ${UNREACHABLE_HELP}`}
          </span>
        </div>
      ) : null}

      {iphone ? (
        <div className="alert alert-note" role="note" style={{ margin: "var(--space-4) 0 var(--space-5)" }}>
          <span>
            {IPHONE_DELIVERY_NOTE} This Mac sends and receives your iPhone's texts through Messages, so keep it awake and signed in
            to Messages.
          </span>
        </div>
      ) : null}

      <section className="section sims-section" aria-labelledby="sims-title">
        <h2 className="section-title" id="sims-title">
          {iphone ? "iPhone number" : "SIMs"}
        </h2>
        <p className="section-text">
          {iphone
            ? "Add your iPhone's number so you can send from it by number. The Mac can't read it, so type it here."
            : "Name each SIM and add its number, so you can tell them apart and send from a number. The app can't read a SIM's number, so type it here."}
        </p>
        {legacyAndroid ? (
          <div className="alert alert-note" style={{ marginBottom: "var(--space-3)" }}>
            <span>
              On Android {device.androidVersion}, the phone can only send from its default SMS SIM. Change the default in the
              phone's SIM settings to use another one.
            </span>
          </div>
        ) : null}
        {present.length === 0 ? (
          <div className="empty">
            <p className="empty-text">
              {device.sims.length === 0
                ? "This phone hasn't reported its SIMs yet. They appear here the next time it connects."
                : "No SIM is in this phone right now."}
            </p>
          </div>
        ) : (
          <div className="sim-list">
            {present.map((sim) => (
              <SimCard key={sim.id} workspaceId={workspaceId} sim={sim} iphone={iphone} />
            ))}
          </div>
        )}
        {absent.length > 0 ? (
          <>
            <h3 className="subsection-title">Not in the phone</h3>
            <p className="section-text">Settings are kept, so they come back when the SIM does.</p>
            <div className="sim-list">
              {absent.map((sim) => (
                <SimCard key={sim.id} workspaceId={workspaceId} sim={sim} iphone={iphone} />
              ))}
            </div>
          </>
        ) : null}
      </section>

      {iphone ? null : <InboundFiltersSection workspaceId={workspaceId} device={device} />}
    </div>
  )
}

/** One SIM; for an iPhone through Simline for Mac, the iPhone itself (its one SIM row holds its number). */
const SimCard = ({ workspaceId, sim, iphone = false }: { readonly workspaceId: string; readonly sim: Sim; readonly iphone?: boolean }) => {
  const update = useUpdateSim(workspaceId)
  const id = useId()
  const [label, setLabel] = useState(sim.label ?? "")
  const [number, setNumber] = useState(sim.phoneNumber ? formatPhoneNumber(sim.phoneNumber) : "")
  const [touched, setTouched] = useState(false)

  const normalized = normalizePhoneNumber(number)
  const numberInvalid = normalized !== "" && !isE164(normalized)
  const dirty = label.trim() !== (sim.label ?? "") || (normalized || null) !== sim.phoneNumber
  const title = sim.label ?? (iphone ? "iPhone" : simSlotName(sim))
  const thing = iphone ? "iPhone" : "SIM"

  const save = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (numberInvalid || !dirty) return
    update.mutate({ deviceId: sim.deviceId, simId: sim.id, patch: { label: label.trim() || null, phoneNumber: normalized || null } })
  }

  return (
    <section className="sim-card" aria-labelledby={`${id}-title`} data-absent={!sim.present}>
      <div className="sim-card-head">
        <span className="sim-badge" aria-hidden>
          {iphone ? <Smartphone size={14} /> : sim.slot + 1}
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h3 className="sim-card-title" id={`${id}-title`}>
            {title}
          </h3>
          <p className="row-sub">
            {iphone ? (
              "Texts through Simline for Mac"
            ) : (
              <>
                {simSlotName(sim)} · {sim.carrier || "Unknown carrier"}
                {sim.isSystemDefault ? " · phone's default SMS SIM" : ""}
                {sim.present ? "" : ` · last seen ${formatAgo(sim.lastSeenAt)}`}
              </>
            )}
          </p>
        </div>
        {iphone ? null : sim.isDefaultSender ? (
          <span className="tag tag-accent">Default sender</span>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={update.isPending || !sim.present || !sim.sendingEnabled}
            title={!sim.sendingEnabled ? "Turn sending on first" : undefined}
            onClick={() => update.mutate({ deviceId: sim.deviceId, simId: sim.id, patch: { isDefaultSender: true } })}
          >
            Make default
          </button>
        )}
      </div>

      <form className="sim-form" onSubmit={save} noValidate>
        <div className="field">
          <label className="label" htmlFor={`${id}-label`}>
            Label
          </label>
          <input
            id={`${id}-label`}
            className="input"
            value={label}
            maxLength={64}
            placeholder={iphone ? "e.g. My iPhone" : "e.g. Support line"}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="label" htmlFor={`${id}-number`}>
            Phone number
          </label>
          <input
            id={`${id}-number`}
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="off"
            value={number}
            placeholder="e.g. +1 212 555 0142"
            aria-invalid={touched && numberInvalid}
            aria-describedby={`${id}-number-hint`}
            onChange={(e) => setNumber(e.target.value)}
            onBlur={() => setTouched(true)}
          />
          <span className="hint" id={`${id}-number-hint`}>
            {touched && numberInvalid ? "Use international format with the country code, like +1 212 555 0142." : "With country code."}
          </span>
        </div>
        <div className="sim-form-actions">
          <button type="submit" className="btn btn-primary" disabled={!dirty || update.isPending}>
            {update.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>

      <label className="switch-row">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={sim.sendingEnabled}
          disabled={update.isPending}
          onChange={(e) => update.mutate({ deviceId: sim.deviceId, simId: sim.id, patch: { sendingEnabled: e.target.checked } })}
        />
        <span>
          <span className="switch-label">Send from this {thing}</span>
          <span className="hint" style={{ display: "block" }}>
            {sim.sendingEnabled ? `Messages can go out on this ${thing}.` : `Off: no message goes out on this ${thing}. Receiving still works.`}
          </span>
        </span>
      </label>

      {update.isError ? (
        <ErrorAlert
          error={update.error}
          overrides={{ phone_number_taken: "Another SIM in this workspace already has this number.", not_found: "This SIM is gone. Reload the page." }}
        />
      ) : null}
    </section>
  )
}

import { useId } from "react"
import type { Device } from "../../api/schemas"
import type { AllowedSender, ApprovalMode, ContactsMode, Policy } from "./api"

/** The policy as form fields (strings while typing), and back. */
export interface PolicyForm {
  readonly approval: ApprovalMode
  readonly contacts: ContactsMode
  readonly contactList: string
  readonly maxPerHour: string
  readonly senders: ReadonlyArray<AllowedSender>
  readonly quiet: boolean
  readonly quietStart: string
  readonly quietEnd: string
  readonly timezone: string
}

const localTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return "UTC"
  }
}

export const toForm = (policy: Policy): PolicyForm => ({
  approval: policy.approval,
  contacts: policy.rules.contacts,
  contactList: policy.rules.allowedContacts.join("\n"),
  maxPerHour: policy.rules.maxPerHour === null ? "" : String(policy.rules.maxPerHour),
  senders: policy.rules.senders,
  quiet: policy.rules.quietHours !== null,
  quietStart: policy.rules.quietHours?.start ?? "21:00",
  quietEnd: policy.rules.quietHours?.end ?? "08:00",
  timezone: policy.rules.quietHours?.timezone ?? localTimeZone()
})

const E164 = /^\+[1-9]\d{6,14}$/

export type PolicyErrors = Partial<Record<"contactList" | "maxPerHour" | "quiet", string>>

/** The policy, or what's wrong with the form. */
export const fromForm = (form: PolicyForm): { readonly policy: Policy } | { readonly errors: PolicyErrors } => {
  const errors: { -readonly [K in keyof PolicyErrors]: PolicyErrors[K] } = {}
  const numbers = form.contactList
    .split(/[\n,;]+/)
    .map((n) => n.replace(/[\s()\-.]/g, ""))
    .filter(Boolean)
  if (form.contacts === "list") {
    const bad = numbers.filter((n) => !E164.test(n))
    if (numbers.length === 0) errors.contactList = "Add at least one number."
    else if (bad.length > 0) errors.contactList = `Use international format with a + and country code: ${bad.slice(0, 3).join(", ")}`
  }
  const max = form.maxPerHour.trim()
  const maxPerHour = max === "" ? null : Number(max)
  if (maxPerHour !== null && (!Number.isInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > 10_000)) {
    errors.maxPerHour = "A whole number from 1 to 10,000, or empty for no limit."
  }
  if (form.quiet && form.quietStart === form.quietEnd) errors.quiet = "Start and end can't be the same time."
  if (Object.keys(errors).length > 0) return { errors }
  return {
    policy: {
      approval: form.approval,
      rules: {
        contacts: form.contacts,
        allowedContacts: form.contacts === "list" ? [...new Set(numbers)] : [],
        maxPerHour,
        senders: form.senders,
        quietHours: form.quiet ? { start: form.quietStart, end: form.quietEnd, timezone: form.timezone } : null
      }
    }
  }
}

export const APPROVAL_OPTIONS: ReadonlyArray<{ readonly value: ApprovalMode; readonly title: string; readonly text: string }> = [
  { value: "always", title: "Always ask", text: "Every text waits for you in Approvals." },
  { value: "rules", title: "Ask outside the rules", text: "Texts inside the rules go out. Anything else waits for you." },
  { value: "never", title: "Never ask", text: "Texts inside the rules go out. Anything else is refused." }
]

export const approvalLabel = (mode: ApprovalMode) => APPROVAL_OPTIONS.find((o) => o.value === mode)?.title ?? mode

const CONTACT_OPTIONS: ReadonlyArray<{ readonly value: ContactsMode; readonly label: string }> = [
  { value: "anyone", label: "Anyone" },
  { value: "texted_first", label: "Only people who texted first" },
  { value: "list", label: "Only these numbers" }
]

const timeZones = (() => {
  try {
    return Intl.supportedValuesOf("timeZone")
  } catch {
    return ["UTC"]
  }
})()

/** The phone's SIMs by slot ("Support · Safaricom"), or plain slots until it reported them. */
const simOptions = (device: Device, selected: number | null): ReadonlyArray<{ readonly slot: number; readonly label: string }> => {
  const sims = device.sims.filter((s) => s.present || s.slot === selected)
  const options =
    sims.length > 0
      ? [...sims].sort((a, b) => a.slot - b.slot).map((s) => ({ slot: s.slot, label: s.label ? `${s.label} · ${s.carrier}` : `SIM ${s.slot + 1} · ${s.carrier}` }))
      : [
          { slot: 0, label: "SIM 1" },
          { slot: 1, label: "SIM 2" }
        ]
  return selected === null || options.some((o) => o.slot === selected) ? options : [...options, { slot: selected, label: `SIM ${selected + 1}` }]
}

/** The approval choice as three cards. Used by the editor and the create dialog. */
export const ApprovalChoice = ({
  value,
  onChange,
  name
}: {
  readonly value: ApprovalMode
  readonly onChange: (mode: ApprovalMode) => void
  readonly name: string
}) => (
  <div className="choice-cards" role="radiogroup" aria-label="When to ask you">
    {APPROVAL_OPTIONS.map((o) => (
      <label key={o.value} className="choice-card" data-checked={value === o.value}>
        <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
        <span className="choice-title">{o.title}</span>
        <span className="choice-text">{o.text}</span>
      </label>
    ))}
  </div>
)

export const PolicyEditor = ({
  form,
  onChange,
  devices,
  errors
}: {
  readonly form: PolicyForm
  readonly onChange: (form: PolicyForm) => void
  readonly devices: ReadonlyArray<Device>
  readonly errors: PolicyErrors
}) => {
  const id = useId()
  const set = <K extends keyof PolicyForm>(key: K, value: PolicyForm[K]) => onChange({ ...form, [key]: value })
  const senderFor = (deviceId: string) => form.senders.find((s) => s.deviceId === deviceId)
  const toggleDevice = (deviceId: string, on: boolean) =>
    set("senders", on ? [...form.senders, { deviceId, simSlot: null }] : form.senders.filter((s) => s.deviceId !== deviceId))
  const setSlot = (deviceId: string, slot: number | null) =>
    set(
      "senders",
      form.senders.map((s) => (s.deviceId === deviceId ? { deviceId, simSlot: slot } : s))
    )

  return (
    <div className="policy">
      <fieldset className="policy-section">
        <legend className="policy-legend">When to ask you</legend>
        <ApprovalChoice value={form.approval} onChange={(v) => set("approval", v)} name={`${id}-approval`} />
      </fieldset>

      <div className="policy-grid">
        <fieldset className="policy-section">
          <legend className="policy-legend">Who it can text</legend>
          <div className="radio-list">
            {CONTACT_OPTIONS.map((o) => (
              <label key={o.value} className="radio-row">
                <input
                  type="radio"
                  name={`${id}-contacts`}
                  value={o.value}
                  checked={form.contacts === o.value}
                  onChange={() => set("contacts", o.value)}
                />
                {o.label}
              </label>
            ))}
          </div>
          {form.contacts === "list" ? (
            <div className="field" style={{ marginTop: 8 }}>
              <label className="visually-hidden" htmlFor={`${id}-list`}>
                Allowed numbers
              </label>
              <textarea
                id={`${id}-list`}
                className="input textarea mono"
                rows={4}
                placeholder={"+14155550123\n+251911234567"}
                value={form.contactList}
                aria-invalid={errors.contactList ? true : undefined}
                aria-describedby={`${id}-list-hint`}
                onChange={(e) => set("contactList", e.target.value)}
              />
              <span id={`${id}-list-hint`} className={errors.contactList ? "field-error" : "hint"}>
                {errors.contactList ?? "One number per line, with + and country code."}
              </span>
            </div>
          ) : null}
        </fieldset>

        <fieldset className="policy-section">
          <legend className="policy-legend">Pace</legend>
          <div className="field">
            <label className="label" htmlFor={`${id}-max`}>
              Max texts per hour
            </label>
            <input
              id={`${id}-max`}
              className="input input-narrow"
              inputMode="numeric"
              placeholder="No limit"
              value={form.maxPerHour}
              aria-invalid={errors.maxPerHour ? true : undefined}
              aria-describedby={`${id}-max-hint`}
              onChange={(e) => set("maxPerHour", e.target.value)}
            />
            <span id={`${id}-max-hint`} className={errors.maxPerHour ? "field-error" : "hint"}>
              {errors.maxPerHour ?? "Counts this agent's texts in any rolling hour."}
            </span>
          </div>
          <label className="check-row" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={form.quiet} onChange={(e) => set("quiet", e.target.checked)} />
            Quiet hours
          </label>
          {form.quiet ? (
            <div className="quiet">
              <div className="quiet-times">
                <label className="visually-hidden" htmlFor={`${id}-qs`}>
                  Quiet from
                </label>
                <input id={`${id}-qs`} type="time" className="input" value={form.quietStart} onChange={(e) => set("quietStart", e.target.value)} />
                <span className="faint">to</span>
                <label className="visually-hidden" htmlFor={`${id}-qe`}>
                  Quiet until
                </label>
                <input id={`${id}-qe`} type="time" className="input" value={form.quietEnd} onChange={(e) => set("quietEnd", e.target.value)} />
              </div>
              <label className="visually-hidden" htmlFor={`${id}-tz`}>
                Time zone
              </label>
              <select id={`${id}-tz`} className="select" value={form.timezone} onChange={(e) => set("timezone", e.target.value)}>
                {(timeZones.includes(form.timezone) ? timeZones : [form.timezone, ...timeZones]).map((tz) => (
                  <option key={tz} value={tz}>
                    {tz.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
              {errors.quiet ? <span className="field-error">{errors.quiet}</span> : null}
            </div>
          ) : null}
        </fieldset>
      </div>

      <fieldset className="policy-section">
        <legend className="policy-legend">Phones and SIMs</legend>
        <label className="check-row">
          <input type="checkbox" checked={form.senders.length === 0} onChange={(e) => set("senders", e.target.checked ? [] : devices.slice(0, 1).map((d) => ({ deviceId: d.id, simSlot: null })))} disabled={devices.length === 0} />
          Any phone in this workspace
        </label>
        {form.senders.length > 0 || devices.length === 0 ? null : <span className="hint">Simline picks the phone that's online.</span>}
        {form.senders.length > 0 ? (
          <div className="sender-list">
            {devices.map((device) => {
              const sender = senderFor(device.id)
              return (
                <div key={device.id} className="sender-row">
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={sender !== undefined}
                      disabled={sender !== undefined && form.senders.length === 1}
                      onChange={(e) => toggleDevice(device.id, e.target.checked)}
                    />
                    {device.name}
                  </label>
                  {sender ? (
                    <select
                      className="select select-sm"
                      aria-label={`SIM on ${device.name}`}
                      value={sender.simSlot === null ? "" : String(sender.simSlot)}
                      onChange={(e) => setSlot(device.id, e.target.value === "" ? null : Number(e.target.value))}
                    >
                      <option value="">Any SIM</option>
                      {simOptions(device, sender.simSlot).map((o) => (
                        <option key={o.slot} value={String(o.slot)}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : null}
      </fieldset>
    </div>
  )
}

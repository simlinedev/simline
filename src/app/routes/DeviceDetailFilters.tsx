import { useQuery } from "@tanstack/react-query"
import { Plus, X } from "lucide-react"
import { type FormEvent, useId, useState } from "react"
import { inboundFiltersQuery, useSaveInboundFilters } from "../api/queries"
import type { Device, InboundFilterRule, InboundFilters } from "../api/schemas"
import { simSlotName } from "../components/DeviceBits"
import { ErrorAlert } from "../components/ErrorAlert"
import { formatAgo } from "../lib/format"

/** Android app builds before this one ignore `config.inboundFilters`. */
export const INBOUND_FILTERS_MIN_VERSION_CODE = 204
const MAX_RULES = 50
const MAX_VALUE = 64

const MATCH_LABEL: Record<InboundFilterRule["match"], string> = {
  sender: "Sender is",
  senderPrefix: "Sender starts with",
  keyword: "Text contains"
}

const PLACEHOLDER: Record<InboundFilterRule["match"], string> = {
  sender: "e.g. MyBank or +1 212 555 0142",
  senderPrefix: "e.g. +2519",
  keyword: "e.g. promo"
}

interface Draft {
  readonly simSlots: ReadonlyArray<number> | null
  readonly blockOneTimeCodes: boolean
  readonly rules: ReadonlyArray<InboundFilterRule>
}

const draftOf = (f: InboundFilters): Draft => ({ simSlots: f.simSlots ?? null, blockOneTimeCodes: f.blockOneTimeCodes, rules: f.rules })

const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b)

const newRuleId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/**
 * Device detail · "Incoming texts": which SIMs forward, block/allow rules and "don't
 * forward one-time codes". Saved to the API, which pushes them to the phone; the phone applies
 * them before a text is stored, so a filtered text never reaches Simline.
 */
export const InboundFiltersSection = ({ workspaceId, device }: { readonly workspaceId: string; readonly device: Device }) => {
  const filters = useQuery(inboundFiltersQuery(workspaceId, device.id))
  return (
    <section className="section filters-section" aria-labelledby="filters-title">
      <h2 className="section-title" id="filters-title">
        Incoming texts
      </h2>
      <p className="section-text">
        Choose which incoming texts this phone forwards to Simline. Texts it doesn't forward stay on the phone: Simline never sees
        them, not even who sent them.
      </p>
      {device.appVersionCode < INBOUND_FILTERS_MIN_VERSION_CODE ? (
        <div className="alert alert-note" role="note" style={{ marginBottom: "var(--space-3)" }}>
          <span>Update the Simline app on this phone to use filters. Until then it forwards every incoming text.</span>
        </div>
      ) : null}
      {filters.isPending ? (
        <span className="skeleton" style={{ width: 260, height: 20 }} aria-label="Loading filters" />
      ) : filters.isError ? (
        <ErrorAlert error={filters.error} />
      ) : (
        <FiltersForm key={filters.data.updatedAt} workspaceId={workspaceId} device={device} filters={filters.data} />
      )}
    </section>
  )
}

const FiltersForm = ({
  workspaceId,
  device,
  filters
}: {
  readonly workspaceId: string
  readonly device: Device
  readonly filters: InboundFilters
}) => {
  const id = useId()
  const save = useSaveInboundFilters(workspaceId, device.id)
  const saved = draftOf(filters)
  const [draft, setDraft] = useState<Draft>(saved)
  const dirty = !sameDraft(draft, saved)
  const sims = device.sims.filter((s) => s.present).sort((a, b) => a.slot - b.slot)
  const hasAllow = draft.rules.some((r) => r.action === "allow")

  const toggleSim = (slot: number, on: boolean) => {
    const current = draft.simSlots ?? sims.map((s) => s.slot)
    const next = on ? [...new Set([...current, slot])] : current.filter((s) => s !== slot)
    // Every SIM ticked = "every SIM", so a SIM put in later is forwarded too.
    const all = sims.every((s) => next.includes(s.slot))
    setDraft({ ...draft, simSlots: all ? null : [...next].sort((a, b) => a - b) })
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!dirty) return
    save.mutate(draft)
  }

  return (
    <form className="sim-card filters-card" onSubmit={submit} noValidate aria-label="Incoming text filters">
      {sims.length > 1 ? (
        <fieldset className="filters-group">
          <legend className="label">Forward texts received on</legend>
          <div className="filters-sims">
            {sims.map((sim) => (
              <label key={sim.id} className="check-row">
                <input
                  type="checkbox"
                  checked={draft.simSlots === null || draft.simSlots.includes(sim.slot)}
                  onChange={(e) => toggleSim(sim.slot, e.target.checked)}
                />
                <span>
                  {sim.label ?? simSlotName(sim)}
                  <span className="faint"> · {sim.label ? simSlotName(sim) : sim.carrier || "Unknown carrier"}</span>
                </span>
              </label>
            ))}
          </div>
          {draft.simSlots !== null && draft.simSlots.length === 0 ? (
            <span className="hint">No SIM selected: this phone won't forward any incoming text.</span>
          ) : null}
        </fieldset>
      ) : null}

      <label className="switch-row filters-otp">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={draft.blockOneTimeCodes}
          onChange={(e) => setDraft({ ...draft, blockOneTimeCodes: e.target.checked })}
        />
        <span>
          <span className="switch-label">Don't forward one-time codes</span>
          <span className="hint" style={{ display: "block" }}>
            Verification and sign-in codes (in English and French) stay on the phone. An Allow rule still lets a sender through.
          </span>
        </span>
      </label>

      <div className="filters-group">
        <h3 className="label" id={`${id}-rules`}>
          Rules
        </h3>
        {draft.rules.length === 0 ? (
          <p className="hint">No rules: every incoming text is forwarded{draft.blockOneTimeCodes ? ", except one-time codes" : ""}.</p>
        ) : (
          <ul className="filters-rules" aria-labelledby={`${id}-rules`}>
            {draft.rules.map((rule) => (
              <li key={rule.id} className="filters-rule">
                <span className={rule.action === "block" ? "tag tag-danger" : "tag tag-accent"}>
                  {rule.action === "block" ? "Block" : "Allow"}
                </span>
                <span className="filters-rule-text">
                  {MATCH_LABEL[rule.match]} <strong>{rule.value}</strong>
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove rule: ${rule.action} ${MATCH_LABEL[rule.match].toLowerCase()} ${rule.value}`}
                  onClick={() => setDraft({ ...draft, rules: draft.rules.filter((r) => r.id !== rule.id) })}
                >
                  <X size={16} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        {hasAllow ? (
          <p className="hint">Only texts that match an Allow rule are forwarded. Allow rules win over Block rules and the one-time code filter.</p>
        ) : null}
        <AddRule
          disabled={draft.rules.length >= MAX_RULES}
          onAdd={(rule) => setDraft({ ...draft, rules: [...draft.rules, rule] })}
        />
      </div>

      <div className="filters-actions">
        <span className="hint">
          {filters.updatedAt > 0 ? `Changed ${formatAgo(filters.updatedAt)}. ` : ""}The phone gets changes the next time it connects.
        </span>
        <button type="button" className="btn btn-secondary" disabled={!dirty || save.isPending} onClick={() => setDraft(saved)}>
          Discard
        </button>
        <button type="submit" className="btn btn-primary" disabled={!dirty || save.isPending}>
          {save.isPending ? "Saving…" : "Save filters"}
        </button>
      </div>
      {save.isError ? <ErrorAlert error={save.error} /> : null}
    </form>
  )
}

const AddRule = ({ disabled, onAdd }: { readonly disabled: boolean; readonly onAdd: (rule: InboundFilterRule) => void }) => {
  const id = useId()
  const [action, setAction] = useState<InboundFilterRule["action"]>("block")
  const [match, setMatch] = useState<InboundFilterRule["match"]>("sender")
  const [value, setValue] = useState("")
  const trimmed = value.trim()

  const add = () => {
    if (trimmed === "" || disabled) return
    onAdd({ id: newRuleId(), action, match, value: trimmed.slice(0, MAX_VALUE) })
    setValue("")
  }

  return (
    <div className="filters-add" role="group" aria-label="Add a rule">
      <select className="select" aria-label="Action" value={action} onChange={(e) => setAction(e.target.value as InboundFilterRule["action"])}>
        <option value="block">Block</option>
        <option value="allow">Allow</option>
      </select>
      <select className="select" aria-label="Match" value={match} onChange={(e) => setMatch(e.target.value as InboundFilterRule["match"])}>
        <option value="sender">{MATCH_LABEL.sender}</option>
        <option value="senderPrefix">{MATCH_LABEL.senderPrefix}</option>
        <option value="keyword">{MATCH_LABEL.keyword}</option>
      </select>
      <input
        id={`${id}-value`}
        className="input"
        aria-label="Sender or word"
        value={value}
        maxLength={MAX_VALUE}
        placeholder={PLACEHOLDER[match]}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            add()
          }
        }}
      />
      <button type="button" className="btn btn-secondary" disabled={trimmed === "" || disabled} onClick={add}>
        <Plus size={16} aria-hidden />
        Add rule
      </button>
    </div>
  )
}

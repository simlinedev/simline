import { Check, ChevronDown, Smartphone } from "lucide-react"
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react"
import type { Device } from "../../api/schemas"
import { PRESENCE_LABEL, presenceOf } from "../../components/DeviceBits"
import { formatAgo } from "../../lib/format"
import { autoOption, findOption, type SenderOption, senderGroups } from "./sender"

/** "Connected", "Asleep · wakes for texts", "Unreachable · seen 3 h ago". */
const senderStatus = (device: Device) => {
  const presence = presenceOf(device)
  if (presence === "connected") return PRESENCE_LABEL.connected
  if (presence === "asleep") return `${PRESENCE_LABEL.asleep} · wakes for texts`
  return device.lastSeenAt !== null ? `${PRESENCE_LABEL[presence]} · seen ${formatAgo(device.lastSeenAt)}` : PRESENCE_LABEL[presence]
}

/** "From: Support line · +1 212 555 0142 ▾": phones → SIMs, unusable SIMs greyed with why. */
export const SenderPicker = ({
  devices,
  value,
  onChange
}: {
  readonly devices: ReadonlyArray<Device>
  readonly value: string
  readonly onChange: (value: string) => void
}) => {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const groups = senderGroups(devices)
  const current = findOption(groups, value)?.option ?? autoOption
  // Asleep phones are woken for a send; only an unreachable one makes texts wait.
  const picked = findOption(groups, value)?.device
  const offline = picked !== undefined && picked !== null && presenceOf(picked) === "unreachable"

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("pointerdown", onDown)
    // Focus the chosen option (or the first) when the menu opens.
    const items = menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]:not([aria-disabled=true])")
    const checked = menu.current?.querySelector<HTMLButtonElement>("[aria-checked=true]")
    ;(checked ?? items?.[0])?.focus()
    return () => document.removeEventListener("pointerdown", onDown)
  }, [open])

  const close = () => {
    setOpen(false)
    button.current?.focus()
  }

  const pick = (option: SenderOption) => {
    if (option.disabledReason) return
    onChange(option.value)
    close()
  }

  const onMenuKey = (e: KeyboardEvent) => {
    const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]:not([aria-disabled=true])") ?? [])
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length
      items[next]?.focus()
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault()
      items[e.key === "Home" ? 0 : items.length - 1]?.focus()
    } else if (e.key === "Escape") {
      e.preventDefault()
      close()
    } else if (e.key === "Tab") {
      setOpen(false)
    }
  }

  return (
    <div className="sender" ref={root}>
      <button
        ref={button}
        type="button"
        className="sender-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        <span className="sender-dot" data-offline={offline} aria-hidden />
        <span className="sender-from">From:</span>
        <span className="sender-name">{current.name}</span>
        {current.detail && current.value !== autoOption.value ? <span className="sender-detail">· {current.detail}</span> : null}
        <ChevronDown size={14} aria-hidden />
      </button>
      {open ? (
        <div className="popover sender-menu" id={menuId} role="menu" aria-label="Send from" ref={menu} onKeyDown={onMenuKey}>
          <Option option={autoOption} checked={value === autoOption.value} onPick={pick} />
          {groups.map(({ device, options }) => (
            <div key={device.id} role="group" aria-label={device.name} className="sender-group">
              <div className="sender-group-head" aria-hidden>
                <Smartphone size={14} />
                <span className="sender-group-name">{device.name}</span>
                <span className="sender-group-status" data-online={presenceOf(device) !== "unreachable"}>
                  {senderStatus(device)}
                </span>
              </div>
              {options.map((o) => (
                <Option key={o.value} option={o} checked={value === o.value} onPick={pick} offline={presenceOf(device) === "unreachable"} />
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

const Option = ({
  option,
  checked,
  onPick,
  offline = false
}: {
  readonly option: SenderOption
  readonly checked: boolean
  readonly onPick: (o: SenderOption) => void
  readonly offline?: boolean
}) => (
  <button
    type="button"
    role="menuitemradio"
    aria-checked={checked}
    aria-disabled={option.disabledReason !== null}
    className="sender-option"
    tabIndex={-1}
    onClick={() => onPick(option)}
  >
    {option.slot !== null ? (
      <span className="sim-chip-slot" aria-hidden>
        {option.slot + 1}
      </span>
    ) : (
      <span className="sender-option-spacer" aria-hidden />
    )}
    <span className="sender-option-text">
      <span className="sender-option-name">
        {option.name}
        {option.isDefault && option.slot !== null ? <span className="sender-option-tag">Default</span> : null}
      </span>
      <span className="sender-option-detail">
        {option.disabledReason ?? (offline ? `${option.detail ?? ""}${option.detail ? " · " : ""}waits until the phone is back` : option.detail)}
      </span>
    </span>
    {checked ? <Check size={16} className="sender-check" aria-hidden /> : null}
  </button>
)

import { ArrowLeft } from "lucide-react"
import { useId, useRef, useState } from "react"
import { Link, useNavigate } from "react-router"
import { type Conversation, useSendMessage } from "../../api/messages"
import type { Device } from "../../api/schemas"
import { Composer } from "./Composer"
import { defaultCountry, parseRecipient } from "./phone"
import { defaultSender } from "./sender"

const country = defaultCountry()

/** `/messages/new`: a "To" field over the composer. Sending opens the thread. */
export const NewMessage = ({
  workspaceId,
  devices,
  conversations
}: {
  readonly workspaceId: string
  readonly devices: ReadonlyArray<Device>
  readonly conversations: ReadonlyArray<Conversation>
}) => {
  const [to, setTo] = useState("")
  const [showError, setShowError] = useState(false)
  const toRef = useRef<HTMLInputElement>(null)
  const hintId = useId()
  const send = useSendMessage(workspaceId)
  const navigate = useNavigate()

  const parsed = parseRecipient(to, country)
  const existing = parsed.ok ? (conversations.find((c) => c.contact === parsed.e164) ?? null) : null
  const invalid = showError && !parsed.ok
  const example = "+1 212 555 0142"

  return (
    <div className="thread">
      <header className="thread-head">
        <Link to="/messages" className="icon-btn thread-back" aria-label="Back to conversations">
          <ArrowLeft size={20} aria-hidden />
        </Link>
        <h2 className="thread-name">New message</h2>
      </header>
      <div className="compose-to">
        <label className="compose-to-label" htmlFor={`${hintId}-to`}>
          To
        </label>
        <div className="compose-to-field">
          <input
            id={`${hintId}-to`}
            ref={toRef}
            className="input compose-to-input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder={example}
            value={to}
            autoFocus
            aria-invalid={invalid}
            aria-describedby={hintId}
            onChange={(e) => {
              setTo(e.target.value)
              setShowError(false)
            }}
            onBlur={() => setShowError(to.trim() !== "" && !parsed.ok)}
          />
          <p className="hint" id={hintId} data-error={invalid}>
            {invalid
              ? country
                ? `That isn't a complete phone number. Try ${example}.`
                : `Enter the number with its country code, like ${example}.`
              : parsed.ok
                ? existing
                  ? `Continues your conversation with ${parsed.display}.`
                  : `Sends to ${parsed.display}`
                : country
                  ? `Numbers without a country code are read as ${regionName(country)}.`
                  : "Include the country code, like +1 or +44."}
          </p>
        </div>
      </div>
      <div className="thread-scroll" />
      <Composer
        devices={devices}
        to={parsed.ok ? parsed.e164 : null}
        defaultFrom={defaultSender(devices, existing)}
        send={send}
        onInvalidTo={() => {
          setShowError(true)
          toRef.current?.focus()
        }}
        onSent={(e164) => void navigate(`/messages/${encodeURIComponent(e164)}`, { replace: true })}
      />
    </div>
  )
}

const regionNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(undefined, { type: "region" }) : null
const regionName = (code: string) => {
  try {
    return regionNames?.of(code) ?? code
  } catch {
    return code
  }
}

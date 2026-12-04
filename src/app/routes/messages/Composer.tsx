import { SendHorizontal } from "lucide-react"
import { type FormEvent, useEffect, useId, useRef, useState } from "react"
import type { useSendMessage } from "../../api/messages"
import type { Device } from "../../api/schemas"
import { AUTO, findOption, senderGroups } from "./sender"
import { SenderPicker } from "./SenderPicker"
import { countSms, MAX_BODY_LENGTH } from "./sms"

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `dash_${crypto.randomUUID()}`
    : `dash_${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`

/**
 * Message box with the sender picker and the SMS part counter. `to` is the E.164 number, or
 * null while a new message's "To" isn't valid (then `onInvalidTo` explains why on submit).
 * Enter sends, Shift+Enter is a newline.
 */
export const Composer = ({
  devices,
  to,
  defaultFrom,
  send,
  placeholder = "Write a message…",
  autoFocus = false,
  onInvalidTo,
  onSent,
  draft = null
}: {
  readonly devices: ReadonlyArray<Device>
  readonly to: string | null
  /** Used until someone picks a sender. */
  readonly defaultFrom: string
  readonly send: ReturnType<typeof useSendMessage>
  readonly placeholder?: string
  readonly autoFocus?: boolean
  readonly onInvalidTo?: () => void
  readonly onSent?: (to: string) => void
  /** Text to put in the box (an AI suggestion); a new `key` replaces what's there. Never sends. */
  readonly draft?: { readonly text: string; readonly key: number } | null
}) => {
  const [body, setBody] = useState("")
  const [chosen, setChosen] = useState<string | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const counterId = useId()

  useEffect(() => {
    if (draft === null) return
    setBody(draft.text)
    const el = textarea.current
    if (el) {
      el.focus()
      el.setSelectionRange(draft.text.length, draft.text.length)
    }
  }, [draft])

  const groups = senderGroups(devices)
  const picked = findOption(groups, chosen ?? defaultFrom) ? (chosen ?? defaultFrom) : AUTO
  const senderProblem = findOption(groups, picked)?.option.disabledReason ?? null

  const sms = countSms(body)
  const tooLong = body.length > MAX_BODY_LENGTH
  const empty = body.trim().length === 0
  const blocked = empty || tooLong || senderProblem !== null

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (blocked) return
    if (to === null) {
      onInvalidTo?.()
      return
    }
    send.mutate({ to, body, from: picked, idempotencyKey: newKey() })
    setBody("")
    onSent?.(to)
    textarea.current?.focus()
  }

  const limit = sms.parts <= 1 ? sms.perPart : sms.parts * sms.perPart
  return (
    <form className="composer" onSubmit={submit} aria-label="Send a text">
      <label className="visually-hidden" htmlFor={`${counterId}-body`}>
        Message
      </label>
      <textarea
        id={`${counterId}-body`}
        ref={textarea}
        className="composer-input"
        placeholder={placeholder}
        value={body}
        rows={2}
        autoFocus={autoFocus}
        aria-describedby={counterId}
        aria-invalid={tooLong}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          }
        }}
      />
      <div className="composer-bar">
        <SenderPicker devices={devices} value={picked} onChange={setChosen} />
        <span className="composer-spacer" />
        <span
          className="composer-count"
          id={counterId}
          data-over={tooLong}
          title={
            sms.encoding === "UCS-2"
              ? "Contains characters outside the GSM alphabet (emoji, some accents), so each SMS holds 70 characters (67 when split)."
              : "GSM-7: 160 characters per SMS, 153 per part when split."
          }
        >
          {tooLong ? (
            <>
              {body.length} / {MAX_BODY_LENGTH} characters
            </>
          ) : (
            <>
              {sms.units} / {limit} · {Math.max(1, sms.parts)} SMS
              {sms.encoding === "UCS-2" ? " · Unicode" : ""}
            </>
          )}
        </span>
        <button type="submit" className="btn btn-primary" disabled={blocked} title={senderProblem ?? undefined}>
          Send
          <SendHorizontal size={16} aria-hidden />
        </button>
      </div>
      {senderProblem ? <p className="composer-note">This SIM can't send: {senderProblem.toLowerCase()}. Pick another.</p> : null}
    </form>
  )
}

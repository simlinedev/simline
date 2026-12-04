import "../../agents/agents.css"
import "../../../styles/settings.css"
import "./telegram.css"
import { useQuery } from "@tanstack/react-query"
import { BellRing, ExternalLink, Link2, MessageCircle, RefreshCw, Send, Trash2, UserRound, Users } from "lucide-react"
import { type FormEvent, type ReactNode, useId, useState } from "react"
import { ConfirmDialog } from "../../../components/ConfirmDialog"
import { Dialog } from "../../../components/Dialog"
import { ErrorAlert } from "../../../components/ErrorAlert"
import { useRemaining } from "../../../components/PairingCountdown"
import { QrCode } from "../../../components/QrCode"
import { formatCountdown, formatDate } from "../../../lib/format"
import { useWorkspaceContext } from "../../../lib/workspace"
import { CopyButton } from "../../developers/bits"
import {
  type LinkCode,
  type LinkedChat,
  type SettingsPatch,
  type TelegramState,
  telegramQuery,
  useConnect,
  useDisconnect,
  useLinkCode,
  useRemoveChat,
  useUpdateTelegram
} from "./api"

/** Integrations → Telegram: connect a bot, link chats, choose what it posts. */
export const Telegram = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <TelegramPage key={workspace.id} workspaceId={workspace.id} />
}

const TelegramPage = ({ workspaceId }: { readonly workspaceId: string }) => {
  const state = useQuery(telegramQuery(workspaceId))
  return (
    <div className="page page-wide">
      <div className="page-header">
        <div>
          <h1 className="page-title">Telegram</h1>
          <p className="page-subtitle">Get new texts in Telegram, answer them by SMS, and approve agent texts with a tap.</p>
        </div>
      </div>
      {state.isPending ? (
        <div className="settings-layout" aria-busy="true" aria-label="Loading Telegram settings">
          <div className="settings-card loading-row">
            <span className="skeleton" style={{ width: "40%" }} />
            <span className="skeleton" style={{ width: "70%", marginTop: 12 }} />
          </div>
        </div>
      ) : state.isError ? (
        <div className="stack">
          <ErrorAlert error={state.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void state.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : (
        <div className="settings-layout">
          <div className="settings-main">
            {state.data.connection === null ? (
              <ConnectCard workspaceId={workspaceId} state={state.data} />
            ) : (
              <>
                <BotCard workspaceId={workspaceId} state={state.data} />
                <ChatsCard workspaceId={workspaceId} state={state.data} />
                <SettingsCard workspaceId={workspaceId} state={state.data} />
              </>
            )}
          </div>
          <HowItWorks connected={state.data.connection !== null} />
        </div>
      )}
    </div>
  )
}

const TOKEN_PATTERN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/

const TokenForm = ({
  workspaceId,
  submitLabel,
  onCancel,
  onDone
}: {
  readonly workspaceId: string
  readonly submitLabel: string
  readonly onCancel?: () => void
  readonly onDone?: () => void
}) => {
  const id = useId()
  const connect = useConnect(workspaceId)
  const [token, setToken] = useState("")
  const [error, setError] = useState<string | null>(null)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const value = token.trim()
    if (!TOKEN_PATTERN.test(value)) {
      setError("Paste the whole token from @BotFather. It looks like 123456789:AAE…")
      return
    }
    setError(null)
    connect.mutate(value, {
      onSuccess: () => {
        setToken("")
        connect.reset()
        onDone?.()
      }
    })
  }
  return (
    <form className="tg-token-form" onSubmit={submit} noValidate>
      <div className="field">
        <label className="label" htmlFor={`${id}-token`}>
          Bot token
        </label>
        <input
          id={`${id}-token`}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789:AAE…"
          value={token}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-token-hint`}
          onChange={(e) => setToken(e.target.value)}
        />
        <span id={`${id}-token-hint`} className={error ? "field-error" : "hint"}>
          {error ?? "Stored encrypted. Simline never shows it again."}
        </span>
      </div>
      {connect.isError ? <ErrorAlert error={connect.error} /> : null}
      <div className="tg-actions">
        <button type="submit" className="btn btn-primary" disabled={connect.isPending}>
          <Send size={16} aria-hidden />
          {connect.isPending ? "Connecting…" : submitLabel}
        </button>
        {onCancel ? (
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  )
}

const ConnectCard = ({ workspaceId, state }: { readonly workspaceId: string; readonly state: TelegramState }) => {
  const id = useId()
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="settings-card-title">
        Connect your bot
      </h2>
      <p className="section-text">Your workspace gets its own Telegram bot. It takes a minute.</p>
      <ol className="tg-steps">
        <li>
          In Telegram, open{" "}
          <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">
            @BotFather
          </a>{" "}
          and send <code className="mono">/newbot</code>.
        </li>
        <li>Give it a name people will recognise, like “Okafor Bakery texts”, and a username that ends in “bot”.</li>
        <li>Copy the token it sends back and paste it below.</li>
      </ol>
      {!state.available ? (
        <p className="alert alert-note">Telegram isn't available on this server yet.</p>
      ) : !state.canManage ? (
        <p className="alert alert-note">Only workspace owners can connect a bot.</p>
      ) : (
        <TokenForm workspaceId={workspaceId} submitLabel="Connect bot" />
      )}
    </section>
  )
}

const BotCard = ({ workspaceId, state }: { readonly workspaceId: string; readonly state: TelegramState }) => {
  const id = useId()
  const connection = state.connection
  const [replacing, setReplacing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const disconnect = useDisconnect(workspaceId)
  if (!connection) return null
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <div className="settings-card-head">
        <div className="tg-bot">
          <span className="tg-bot-icon" aria-hidden>
            <Send size={18} />
          </span>
          <div>
            <h2 id={`${id}-title`} className="settings-card-title">
              @{connection.bot.username} connected
            </h2>
            <p className="section-text">
              {connection.bot.name} · since {formatDate(Date.parse(connection.connectedAt))}
            </p>
          </div>
        </div>
        <a className="btn btn-secondary btn-sm" href={connection.bot.link} target="_blank" rel="noreferrer">
          <ExternalLink size={14} aria-hidden />
          Open in Telegram
        </a>
      </div>
      {replacing ? (
        <TokenForm workspaceId={workspaceId} submitLabel="Save new token" onCancel={() => setReplacing(false)} onDone={() => setReplacing(false)} />
      ) : state.canManage ? (
        <div className="tg-actions">
          <button type="button" className="link-btn" onClick={() => setReplacing(true)}>
            Replace token
          </button>
          <button type="button" className="link-btn settings-danger-link" onClick={() => setConfirming(true)}>
            Disconnect
          </button>
        </div>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title={`Disconnect @${connection.bot.username}?`}
          confirmLabel="Disconnect"
          pendingLabel="Disconnecting…"
          pending={disconnect.isPending}
          error={disconnect.error}
          onConfirm={() => disconnect.mutate(undefined, { onSuccess: () => setConfirming(false) })}
          onClose={() => setConfirming(false)}
        >
          <p>
            The bot stops posting texts and its buttons stop working. Linked chats are forgotten. You can connect it again later with its token.
          </p>
        </ConfirmDialog>
      ) : null}
    </section>
  )
}

const chatSubtitle = (chat: LinkedChat) => {
  const what = chat.kind === "private" ? (chat.username ? `@${chat.username}` : "Person") : "Group"
  const by = chat.kind !== "private" && chat.linkedBy ? ` · linked by ${chat.linkedBy}` : ""
  return `${what}${by} · since ${formatDate(Date.parse(chat.linkedAt))}`
}

const inactiveText = (reason: string | null) =>
  reason === "blocked" ? "Blocked the bot. They can press Start again to get texts." : "The bot was removed from this group. Add it back and link again."

const ChatsCard = ({ workspaceId, state }: { readonly workspaceId: string; readonly state: TelegramState }) => {
  const id = useId()
  const linkCode = useLinkCode(workspaceId)
  const remove = useRemoveChat(workspaceId)
  const [removing, setRemoving] = useState<LinkedChat | null>(null)
  const [code, setCode] = useState<{ readonly value: LinkCode; readonly receivedAt: number } | null>(null)
  const bot = state.connection?.bot.username ?? ""
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <div className="settings-card-head">
        <div>
          <h2 id={`${id}-title`} className="settings-card-title">
            Linked chats
          </h2>
          <p className="section-text">People and groups that get your texts and can reply. Link only chats you trust.</p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={linkCode.isPending}
          onClick={() => linkCode.mutate(undefined, { onSuccess: (value) => setCode({ value, receivedAt: Date.now() }) })}
        >
          <Link2 size={14} aria-hidden />
          Link a chat
        </button>
      </div>
      {linkCode.isError ? <ErrorAlert error={linkCode.error} /> : null}
      {state.chats.length === 0 ? (
        <div className="tg-empty">
          <MessageCircle size={20} aria-hidden />
          <p>No chats yet. Link yourself first, then anyone else who should see your texts.</p>
        </div>
      ) : (
        <ul className="tg-chats" aria-label="Linked chats">
          {state.chats.map((chat) => (
            <li key={chat.id} className="tg-chat" data-inactive={!chat.active}>
              <span className="row-icon" aria-hidden>
                {chat.kind === "private" ? <UserRound size={16} /> : <Users size={16} />}
              </span>
              <span className="tg-chat-text">
                <span className="row-title">{chat.title}</span>
                <span className="row-sub">{chat.active ? chatSubtitle(chat) : inactiveText(chat.inactiveReason)}</span>
              </span>
              {chat.active ? null : <span className="tag">Not reachable</span>}
              {state.canManage ? (
                <button type="button" className="icon-btn" aria-label={`Remove ${chat.title}`} onClick={() => setRemoving(chat)}>
                  <Trash2 size={16} aria-hidden />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {code ? <LinkDialog bot={bot} code={code.value} receivedAt={code.receivedAt} onClose={() => setCode(null)} /> : null}
      {removing ? (
        <ConfirmDialog
          title={`Remove ${removing.title}?`}
          confirmLabel="Remove"
          pendingLabel="Removing…"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing.id, { onSuccess: () => setRemoving(null) })}
          onClose={() => setRemoving(null)}
        >
          <p>This chat stops getting texts and can't reply or approve anymore. The bot tells them.</p>
        </ConfirmDialog>
      ) : null}
    </section>
  )
}

const LINK_TTL_MS = 15 * 60 * 1000

const LinkDialog = ({
  bot,
  code,
  receivedAt,
  onClose
}: {
  readonly bot: string
  readonly code: LinkCode
  readonly receivedAt: number
  readonly onClose: () => void
}) => {
  const ttl = Date.parse(code.expiresAt) - receivedAt
  const remaining = useRemaining(receivedAt + (ttl > 0 && ttl <= LINK_TTL_MS + 5_000 ? ttl : LINK_TTL_MS))
  return (
    <Dialog
      title="Link a chat"
      description="Each link works once, for 15 minutes."
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Done
        </button>
      }
    >
      <div className="tg-link">
        <div className="tg-link-qr">
          <div className="qr-frame">
            <QrCode value={code.url} label={`QR code for ${code.url}`} />
          </div>
        </div>
        <div className="stack">
          <div>
            <h3 className="subsection-title">A person</h3>
            <p className="section-text">Scan the code with a phone, or send them the link. They tap Start in Telegram.</p>
            <div className="tg-link-row">
              <a className="btn btn-primary btn-sm" href={code.url} target="_blank" rel="noreferrer">
                <ExternalLink size={14} aria-hidden />
                Open in Telegram
              </a>
              <CopyButton text={code.url} label="Copy link" />
            </div>
          </div>
          <div>
            <h3 className="subsection-title">A group</h3>
            <p className="section-text">
              Add @{bot} to the group, then send this message there:
            </p>
            <div className="tg-link-row">
              <code className="mono tg-command">{code.groupCommand}</code>
              <CopyButton text={code.groupCommand} label="Copy command" />
            </div>
          </div>
          <p className="countdown" data-urgent={remaining <= 30_000} role={remaining === 0 ? "status" : undefined}>
            {remaining > 0 ? (
              <>
                Expires in <span className="num">{formatCountdown(remaining)}</span>
              </>
            ) : (
              "Expired. Close this and make a new link."
            )}
          </p>
        </div>
      </div>
    </Dialog>
  )
}

const Toggle = ({
  label,
  text,
  checked,
  disabled,
  onChange,
  children
}: {
  readonly label: string
  readonly text: ReactNode
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (value: boolean) => void
  readonly children?: ReactNode
}) => {
  const id = useId()
  return (
    <div className="tg-toggle">
      <label className="switch-row" htmlFor={id}>
        <span className="tg-toggle-text">
          <span className="switch-label">{label}</span>
          <span className="hint">{text}</span>
        </span>
        <input id={id} type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      </label>
      {children}
    </div>
  )
}

const SettingsCard = ({ workspaceId, state }: { readonly workspaceId: string; readonly state: TelegramState }) => {
  const id = useId()
  const update = useUpdateTelegram(workspaceId)
  const settings = state.connection?.settings
  if (!settings) return null
  const disabled = !state.canManage || update.isPending
  const set = (patch: SettingsPatch) => update.mutate(patch)
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="settings-card-title">
        What the bot posts
      </h2>
      {!state.canManage ? <p className="hint">Only workspace owners can change these.</p> : null}
      <div className="tg-toggles">
        <Toggle
          label="New texts"
          text="Each new text, with who sent it and which SIM got it."
          checked={settings.forwardTexts}
          disabled={disabled}
          onChange={(v) => set({ forwardTexts: v })}
        />
        <Toggle
          label="Include message text"
          text="Off: chats only see that a text arrived, from whom and on which SIM. Anything the bot posts is stored by Telegram."
          checked={settings.includeText}
          disabled={disabled}
          onChange={(v) => set({ includeText: v })}
        />
        <Toggle
          label="Agent approvals"
          text="Texts waiting for approval, with Approve and Deny buttons. Decisions show who made them."
          checked={settings.approvals}
          disabled={disabled}
          onChange={(v) => set({ approvals: v })}
        />
      </div>
      <fieldset className="tg-alerts">
        <legend className="policy-legend">
          <BellRing size={14} aria-hidden /> Alerts
        </legend>
        <div className="tg-toggles">
          <Toggle
            label="A phone is offline"
            text="After 10 minutes without a connection, and again when it's back."
            checked={settings.alerts.deviceOffline}
            disabled={disabled}
            onChange={(v) => set({ alerts: { deviceOffline: v } })}
          />
          <Toggle
            label="A webhook was turned off"
            text="When an endpoint has failed for 3 days and Simline stops sending to it."
            checked={settings.alerts.webhookDisabled}
            disabled={disabled}
            onChange={(v) => set({ alerts: { webhookDisabled: v } })}
          />
          <Toggle
            label="Daily limit almost reached"
            text="When 80% of today's texts are used."
            checked={settings.alerts.usage}
            disabled={disabled}
            onChange={(v) => set({ alerts: { usage: v } })}
          />
        </div>
      </fieldset>
      {update.isError ? <ErrorAlert error={update.error} /> : null}
    </section>
  )
}

const HowItWorks = ({ connected }: { readonly connected: boolean }) => (
  <aside className="settings-side" aria-label="How it works">
    <section className="settings-card">
      <h2 className="settings-card-title">In Telegram</h2>
      <dl className="tg-commands">
        <div>
          <dt>Reply to a text</dt>
          <dd>Sends an SMS from the phone and SIM that got it. The bot shows Sending, Sent, then Delivered.</dd>
        </div>
        <div>
          <dt>
            <code className="mono">/send +15555550142 Hi</code>
          </dt>
          <dd>Texts someone new from your default phone.</dd>
        </div>
        <div>
          <dt>
            <code className="mono">/status</code>
          </dt>
          <dd>Which phones are online.</dd>
        </div>
        <div>
          <dt>
            <code className="mono">/unlink</code>
          </dt>
          <dd>Stops texts in that chat.</dd>
        </div>
      </dl>
      <p className="hint">
        {connected
          ? "Opt-outs, daily limits and SIM settings apply to texts sent from Telegram, just like from Messages."
          : "Texts sent from Telegram follow the same opt-outs, limits and SIM settings as Messages."}
      </p>
    </section>
    <section className="settings-card">
      <h2 className="settings-card-title">Groups</h2>
      <p className="hint">
        Keep the bot's privacy mode on (the default in @BotFather). It still gets replies to its own messages and its commands, and nothing
        else said in the group. Anyone in a linked group can reply and approve.
      </p>
    </section>
  </aside>
)

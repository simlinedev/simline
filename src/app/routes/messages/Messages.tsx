import "./messages.css"
import { useQuery } from "@tanstack/react-query"
import { MessageSquarePlus, MessagesSquare, Plus, RefreshCw, Search, Smartphone } from "lucide-react"
import { type RefObject, useEffect, useMemo, useRef, useState } from "react"
import { Link, useMatch, useNavigate, useParams } from "react-router"
import { type Conversation, conversationsQuery, LIST_POLL_MS } from "../../api/messages"
import { devicesQuery } from "../../api/queries"
import type { Device } from "../../api/schemas"
import { ErrorAlert } from "../../components/ErrorAlert"
import { ANDROID_APP_URL } from "../../lib/config"
import { useWorkspaceContext } from "../../lib/workspace"
import { GettingStartedLink } from "../onboarding/GettingStartedLink"
import { NewMessage } from "./NewMessage"
import { contactBadge, formatContact } from "./phone"
import { simLabelFor } from "./sender"
import { formatListTime } from "./status"
import { Thread } from "./Thread"

/** `/messages`, `/messages/new`, `/messages/:contact`: the two-pane inbox (list ↔ thread on phones). */
export const Messages = () => {
  const { workspace } = useWorkspaceContext()
  if (!workspace) return null
  return <Inbox key={workspace.id} workspaceId={workspace.id} />
}

export const threadPath = (contact: string) => `/messages/${encodeURIComponent(contact)}`

/** Phones get one pane at a time below this width (matches messages.css). */
const MOBILE_QUERY = "(max-width: 759px)"

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))

const matches = (c: Conversation, query: string) => {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const digits = q.replace(/[^\d]/g, "")
  if (digits.length >= 2 && c.contact.replace(/[^\d]/g, "").includes(digits)) return true
  return (
    c.contact.toLowerCase().includes(q) ||
    formatContact(c.contact).toLowerCase().includes(q) ||
    c.lastMessage.body.toLowerCase().includes(q)
  )
}

const Inbox = ({ workspaceId }: { readonly workspaceId: string }) => {
  const params = useParams()
  const contact = params.contact ?? null
  const composing = useMatch("/messages/new") !== null
  const navigate = useNavigate()
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")

  const devices = useQuery(devicesQuery(workspaceId))
  const conversations = useQuery({ ...conversationsQuery(workspaceId), refetchInterval: LIST_POLL_MS })

  const all = conversations.data?.conversations
  const visible = useMemo(() => (all ?? []).filter((c) => matches(c, query)), [all, query])
  const selected = all?.find((c) => c.contact === contact) ?? null

  // `/` search, `j`/`k` next/previous conversation, Esc back to the list on phones.
  const keyState = useRef({ visible, contact, composing })
  keyState.current = { visible, contact, composing }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const { visible, contact, composing } = keyState.current
      if (e.key === "Escape") {
        if ((contact || composing) && window.matchMedia?.(MOBILE_QUERY).matches) {
          e.preventDefault()
          void navigate("/messages")
        }
        return
      }
      if (isTyping(e.target) || document.querySelector("dialog[open]")) return
      if (e.key === "/") {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      } else if (e.key === "j" || e.key === "k") {
        if (visible.length === 0) return
        e.preventDefault()
        const at = visible.findIndex((c) => c.contact === contact)
        const next = at === -1 ? 0 : Math.min(visible.length - 1, Math.max(0, at + (e.key === "j" ? 1 : -1)))
        const target = visible[next]
        if (target && target.contact !== contact) {
          void navigate(threadPath(target.contact))
          document.getElementById(`convo-${target.contact}`)?.scrollIntoView({ block: "nearest" })
        }
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [navigate])

  if (devices.data && devices.data.length === 0) return <NoPhones />

  const deviceList = devices.data ?? []
  const empty = conversations.isSuccess && (all?.length ?? 0) === 0

  return (
    <div className="inbox" data-view={contact || composing ? "thread" : "list"}>
      <section className="inbox-list" aria-label="Conversations">
        <div className="inbox-list-head">
          <h1 className="inbox-title">Messages</h1>
          <Link to="/messages/new" className="btn btn-primary btn-icon" aria-label="New message" title="New message">
            <MessageSquarePlus size={18} aria-hidden />
          </Link>
        </div>
        <div className="inbox-search">
          <Search size={16} aria-hidden />
          <input
            ref={searchRef}
            className="inbox-search-input"
            type="search"
            placeholder="Search number or text"
            aria-label="Search conversations"
            aria-keyshortcuts="/"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault()
                setQuery("")
              } else if (e.key === "Enter" && visible[0]) {
                e.preventDefault()
                void navigate(threadPath(visible[0].contact))
              }
            }}
          />
          <kbd className="kbd" aria-hidden>
            /
          </kbd>
        </div>
        {conversations.isPending ? (
          <ListSkeleton />
        ) : conversations.isError ? (
          <div className="inbox-pad stack">
            <ErrorAlert error={conversations.error} />
            <div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void conversations.refetch()}>
                <RefreshCw size={14} aria-hidden />
                Retry
              </button>
            </div>
          </div>
        ) : empty ? (
          <p className="inbox-pad faint">No conversations yet. Texts you send and receive show up here.</p>
        ) : visible.length === 0 ? (
          <p className="inbox-pad faint">Nothing matches “{query.trim()}”.</p>
        ) : (
          <ConversationList conversations={visible} devices={deviceList} selected={contact} />
        )}
      </section>

      <section className="inbox-thread" aria-label={composing ? "New message" : contact ? `Conversation with ${formatContact(contact)}` : "Conversation"}>
        {composing ? (
          <NewMessage workspaceId={workspaceId} devices={deviceList} conversations={all ?? []} />
        ) : contact ? (
          <Thread key={contact} workspaceId={workspaceId} contact={contact} conversation={selected} devices={deviceList} />
        ) : empty ? (
          <FirstText />
        ) : (
          <NoSelection searchRef={searchRef} />
        )}
      </section>
    </div>
  )
}

const ConversationList = ({
  conversations,
  devices,
  selected
}: {
  readonly conversations: ReadonlyArray<Conversation>
  readonly devices: ReadonlyArray<Device>
  readonly selected: string | null
}) => {
  // A SIM chip only helps when there is more than one place a text can come from.
  const showSims = devices.reduce((n, d) => n + Math.max(1, d.sims.filter((s) => s.present).length), 0) > 1
  const now = new Date()
  return (
    <ul className="convo-list">
      {conversations.map((c) => {
        const last = c.lastMessage
        const failed = last.direction === "outbound" && last.status === "failed"
        const sim = showSims ? simLabelFor(devices, c.lastDeviceId, c.lastSimSlot) : null
        const unread = c.unreadCount > 0
        return (
          <li key={c.contact}>
            <Link
              id={`convo-${c.contact}`}
              to={threadPath(c.contact)}
              className="convo"
              data-unread={unread}
              aria-current={c.contact === selected ? "page" : undefined}
            >
              <span className="convo-avatar" aria-hidden data-alpha={!c.contact.startsWith("+")}>
                {contactBadge(c.contact)}
              </span>
              <span className="convo-main">
                <span className="convo-top">
                  <span className="convo-name">{formatContact(c.contact)}</span>
                  {sim ? (
                    <span className="convo-sim" title={`Last text via ${sim}`}>
                      {sim}
                    </span>
                  ) : null}
                  <time className="convo-time" dateTime={c.lastMessageAt}>
                    {formatListTime(c.lastMessageAt, now)}
                  </time>
                </span>
                <span className="convo-bottom">
                  <span className="convo-preview" data-failed={failed}>
                    {failed ? <span className="convo-failed">Failed · </span> : last.direction === "outbound" ? "You: " : ""}
                    {last.body}
                  </span>
                  {unread ? (
                    <span className="convo-unread" aria-label={`${c.unreadCount} unread`}>
                      {c.unreadCount}
                    </span>
                  ) : null}
                </span>
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

const ListSkeleton = () => (
  <ul className="convo-list" aria-busy="true" aria-label="Loading conversations">
    {[0, 1, 2, 3].map((i) => (
      <li key={i} className="convo loading-row">
        <span className="convo-avatar" />
        <span className="convo-main stack">
          <span className="skeleton" style={{ width: "45%" }} />
          <span className="skeleton" style={{ width: "80%", height: 10 }} />
        </span>
      </li>
    ))}
  </ul>
)

const NoSelection = ({ searchRef }: { readonly searchRef: RefObject<HTMLInputElement | null> }) => (
  <div className="thread-placeholder">
    <span className="empty-icon" aria-hidden>
      <MessagesSquare size={20} />
    </span>
    <p className="muted">Pick a conversation, or start a new one.</p>
    <div className="empty-actions">
      <Link to="/messages/new" className="btn btn-primary">
        <Plus size={16} aria-hidden />
        New message
      </Link>
      <button type="button" className="btn btn-secondary" onClick={() => searchRef.current?.focus()}>
        <Search size={16} aria-hidden />
        Search
      </button>
    </div>
    <p className="shortcut-hint faint">
      <kbd className="kbd">/</kbd> search · <kbd className="kbd">j</kbd> <kbd className="kbd">k</kbd> move · <kbd className="kbd">Enter</kbd>{" "}
      send
    </p>
  </div>
)

const FirstText = () => {
  const navigate = useNavigate()
  return (
    <div className="thread-placeholder">
      <span className="empty-icon" aria-hidden>
        <MessageSquarePlus size={20} />
      </span>
      <h2 className="empty-title">Send your first text</h2>
      <p className="empty-text center">It goes out from your phone's SIM. Replies land here.</p>
      <div className="empty-actions">
        <button type="button" className="btn btn-primary" onClick={() => void navigate("/messages/new")}>
          <Plus size={16} aria-hidden />
          New message
        </button>
      </div>
      <GettingStartedLink>Or send yourself a test text from the checklist</GettingStartedLink>
    </div>
  )
}

const NoPhones = () => (
  <div className="page">
    <div className="page-header">
      <div>
        <h1 className="page-title">Messages</h1>
        <p className="page-subtitle">Read and reply to texts from your phones.</p>
      </div>
    </div>
    <div className="empty">
      <span className="empty-icon" aria-hidden>
        <Smartphone size={20} />
      </span>
      <h2 className="empty-title">Pair a phone to start texting</h2>
      <p className="empty-text">
        Simline sends and receives through a phone you own, on its SIM and plan: an Android phone, or your iPhone through Simline
        for Mac. Pair one and your conversations show up here.
      </p>
      <div className="empty-actions">
        <Link to="/devices" className="btn btn-primary">
          <Plus size={16} aria-hidden />
          Pair a phone
        </Link>
        <a className="btn btn-secondary" href={ANDROID_APP_URL}>
          Get the Android app
        </a>
      </div>
      <GettingStartedLink />
    </div>
  </div>
)

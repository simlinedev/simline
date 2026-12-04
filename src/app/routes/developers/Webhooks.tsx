import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Plus, RefreshCw, Webhook as WebhookIcon } from "lucide-react"
import { useState } from "react"
import { useCreateWebhook, type Webhook, webhooksQuery } from "../../api/webhooks"
import { ErrorAlert } from "../../components/ErrorAlert"
import { SecretDialog, VerifySnippet } from "./bits"
import { HookStatus, webhookStatus } from "./hookStatus"
import { WebhookDrawer } from "./WebhookDrawer"
import { eventsSummary, WebhookFormDialog } from "./WebhookForm"

interface Revealed {
  readonly url: string
  readonly secret: string
}

export const Webhooks = ({ workspaceId }: { readonly workspaceId: string }) => {
  const hooks = useQuery(webhooksQuery(workspaceId))
  const [adding, setAdding] = useState(false)
  const [revealed, setRevealed] = useState<Revealed | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const create = useCreateWebhook(workspaceId)
  const open = hooks.data?.find((h) => h.id === openId) ?? null

  return (
    <section className="card" aria-labelledby="webhooks-title">
      <div className="card-head">
        <div>
          <h2 className="card-title" id="webhooks-title">
            Webhooks
          </h2>
          <p className="card-sub">Signed events for incoming texts, delivery reports and phones going on or offline.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding(true)}>
          <Plus size={16} aria-hidden />
          Add endpoint
        </button>
      </div>

      {hooks.isPending ? (
        <div className="card-body" aria-busy="true" aria-label="Loading webhooks">
          <span className="skeleton" style={{ width: "70%" }} />
        </div>
      ) : hooks.isError ? (
        <div className="card-body stack">
          <ErrorAlert error={hooks.error} />
          <div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void hooks.refetch()}>
              <RefreshCw size={14} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : hooks.data.length === 0 ? (
        <div className="card-empty">
          <span className="empty-icon" aria-hidden>
            <WebhookIcon size={18} />
          </span>
          <div>
            <p className="empty-title">No endpoints yet</p>
            <p className="muted">Add a URL to get replies and delivery reports pushed to your app instead of polling.</p>
          </div>
        </div>
      ) : (
        <ul className="hook-list" aria-label="Webhook endpoints">
          {hooks.data.map((hook) => (
            <li key={hook.id}>
              <button type="button" className="hook-row" onClick={() => setOpenId(hook.id)} aria-label={`${hook.url}, ${webhookStatus(hook).text}. Open details`}>
                <span className="hook-main">
                  <span className="hook-url mono">{hook.url}</span>
                  <span className="hook-sub">
                    {hook.description ? <>{hook.description} · </> : null}
                    {eventsSummary(hook.events)}
                    {hook.deviceIds ? ` · ${hook.deviceIds.length} ${hook.deviceIds.length === 1 ? "phone" : "phones"}` : null}
                  </span>
                </span>
                <HookStatus hook={hook} />
                <ChevronRight size={16} className="hook-chevron" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      {adding ? (
        <WebhookFormDialog
          workspaceId={workspaceId}
          pending={create.isPending}
          error={create.error}
          onClose={() => {
            create.reset()
            setAdding(false)
          }}
          onSubmit={(input) =>
            create.mutate(input, {
              onSuccess: (created) => {
                setAdding(false)
                setRevealed({ url: created.url, secret: created.secret })
                create.reset()
              }
            })
          }
        />
      ) : null}
      {revealed ? (
        <SecretDialog
          title="Endpoint added"
          description={
            <>
              Events for <span className="mono">{revealed.url}</span> are signed with this secret.
            </>
          }
          secretLabel="Signing secret"
          secret={revealed.secret}
          warning="Copy it into your receiver now, for example as SIMLINE_WEBHOOK_SECRET. You can rotate it later from the endpoint's details."
          onClose={() => setRevealed(null)}
        >
          <VerifySnippet />
        </SecretDialog>
      ) : null}
      {open ? <WebhookDrawer workspaceId={workspaceId} hook={open} onClose={() => setOpenId(null)} /> : null}
    </section>
  )
}

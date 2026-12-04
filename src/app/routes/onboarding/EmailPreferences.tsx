import "./onboarding.css"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, RefreshCw } from "lucide-react"
import { useId } from "react"
import { Link } from "react-router"
import { ErrorAlert } from "../../components/ErrorAlert"
import { type Preferences, preferencesQuery, useUpdatePreferences } from "./api"

const OPTIONS: ReadonlyArray<{ readonly key: keyof Preferences; readonly label: string; readonly text: string }> = [
  { key: "onboarding", label: "Getting started", text: "A welcome with the setup steps, and a note when your first text is delivered." },
  { key: "phoneAlerts", label: "Phone alerts", text: "When a phone stops answering, with tips to keep it connected. Once each time it happens." },
  { key: "weeklySummary", label: "Weekly summary", text: "Every Monday: texts sent, delivered, failed and received in the past week." }
]

/** `/account/notifications`: which emails Simline sends you. Unsubscribe links land here too. */
export const EmailPreferences = () => {
  const prefs = useQuery(preferencesQuery)
  const update = useUpdatePreferences()
  const id = useId()

  return (
    <div className="page prefs">
      <Link to="/account" className="back-link">
        <ArrowLeft size={16} aria-hidden />
        Account
      </Link>
      <div className="page-header">
        <div>
          <h1 className="page-title">Email preferences</h1>
          <p className="page-subtitle">
            {prefs.data ? (
              <>
                Choose what Simline emails to <strong>{prefs.data.email}</strong>.
              </>
            ) : (
              "Choose what Simline emails you."
            )}
          </p>
        </div>
      </div>

      {prefs.isPending ? (
        <div className="prefs-list" aria-busy="true" aria-label="Loading preferences">
          {OPTIONS.map((o) => (
            <span key={o.key} className="skeleton" style={{ width: "70%", marginTop: 12 }} />
          ))}
        </div>
      ) : prefs.isError ? (
        <div className="stack">
          <ErrorAlert error={prefs.error} />
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => void prefs.refetch()}>
              <RefreshCw size={16} aria-hidden />
              Retry
            </button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <div className="prefs-list" role="group" aria-label="Emails">
            {OPTIONS.map((o) => {
              const pending = update.isPending && update.variables[o.key] !== undefined
              const checked = pending ? (update.variables[o.key] ?? false) : prefs.data.preferences[o.key]
              return (
                <label key={o.key} className="switch-row" htmlFor={`${id}-${o.key}`}>
                  <span className="prefs-text">
                    <span className="switch-label">{o.label}</span>
                    <span className="hint">{o.text}</span>
                  </span>
                  <input
                    id={`${id}-${o.key}`}
                    type="checkbox"
                    role="switch"
                    className="switch"
                    checked={checked}
                    disabled={update.isPending}
                    onChange={(e) => update.mutate({ [o.key]: e.target.checked })}
                  />
                </label>
              )
            })}
          </div>
          {update.isError ? <ErrorAlert error={update.error} /> : null}
          <p className="hint">Sign-in links and notices about your account, like a webhook endpoint that was turned off, are always sent.</p>
        </div>
      )}
    </div>
  )
}

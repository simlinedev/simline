import { Link, useRouteError } from "react-router"
import { describeError } from "../components/ErrorAlert"
import { Brand } from "../components/Logo"

export const RouteError = () => {
  const error = useRouteError()
  return (
    <div className="center-state">
      <div className="stack-lg" style={{ justifyItems: "center", maxWidth: 420 }}>
        <Brand />
        <h1 className="page-title">Simline didn't load</h1>
        <p className="muted">{describeError(error)}</p>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </div>
  )
}

export const NotFound = () => (
  <div className="center-state">
    <div className="stack-lg" style={{ justifyItems: "center", maxWidth: 420 }}>
      <Brand />
      <h1 className="page-title">Page not found</h1>
      <p className="muted">There's nothing at this address.</p>
      <Link className="btn btn-secondary" to="/devices">
        Go to devices
      </Link>
    </div>
  </div>
)

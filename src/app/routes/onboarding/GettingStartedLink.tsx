import "./onboarding.css"
import { ListChecks } from "lucide-react"
import { Link } from "react-router"

/** Empty states point here: the "Get started" checklist walks through the first text. */
export const GettingStartedLink = ({ children = "Follow the getting-started checklist" }: { readonly children?: string }) => (
  <Link to="/onboarding" className="ob-link">
    <ListChecks size={14} aria-hidden />
    {children}
  </Link>
)

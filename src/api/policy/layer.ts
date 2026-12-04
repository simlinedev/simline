/** The `WorkspacePolicy` this server runs with: no extra rules (`WorkspacePolicy.open`). */
import type { Layer } from "effect"
import type { Db } from "../auth/Db.js"
import type { Env } from "../env.js"
import { WorkspacePolicy } from "./WorkspacePolicy.js"

export const policyLayer = (_env: Env): Layer.Layer<WorkspacePolicy, never, Db> => WorkspacePolicy.open

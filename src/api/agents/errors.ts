import { Data } from "effect"

/** The agent is paused in the dashboard; every tool call is refused. */
export class AgentPaused extends Data.TaggedError("AgentPaused")<{ readonly agentName: string }> {}

/** The agent's policy refuses this text (and does not allow asking a person). */
export class PolicyDenied extends Data.TaggedError("PolicyDenied")<{ readonly reasons: ReadonlyArray<string> }> {}

/** The approval was already decided or has expired. Maps to 409. */
export class ApprovalClosed extends Data.TaggedError("ApprovalClosed")<{ readonly status: string }> {}

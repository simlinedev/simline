/** The MCP endpoint every client connects to. */
export const MCP_URL = "https://api.simline.dev/mcp"

/** Placeholder shown when the key is no longer available (it is only shown once). */
export const KEY_PLACEHOLDER = "sl_agent_YOUR_KEY"

export type ClientId = "claude-desktop" | "claude-code" | "cursor"

export interface Snippet {
  readonly id: ClientId
  readonly label: string
  /** Where the snippet goes, in a few words. */
  readonly where: string
  readonly language: "json" | "shell"
  readonly code: (key: string) => string
}

/**
 * Config for each client. Claude Desktop's config file only starts local (stdio) servers, so it
 * goes through `mcp-remote`, which forwards to our Streamable HTTP endpoint with the header.
 * The key sits in `env` so the header has no spaces (Windows-safe).
 */
export const SNIPPETS: ReadonlyArray<Snippet> = [
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    where: "Settings → Developer → Edit config (claude_desktop_config.json), then restart Claude.",
    language: "json",
    code: (key) =>
      JSON.stringify(
        {
          mcpServers: {
            simline: {
              command: "npx",
              args: ["-y", "mcp-remote", MCP_URL, "--header", "Authorization:Bearer ${SIMLINE_AGENT_KEY}"],
              env: { SIMLINE_AGENT_KEY: key }
            }
          }
        },
        null,
        2
      )
  },
  {
    id: "claude-code",
    label: "Claude Code",
    where: "Run in your terminal.",
    language: "shell",
    code: (key) => `claude mcp add --transport http simline ${MCP_URL} \\\n  --header "Authorization: Bearer ${key}"`
  },
  {
    id: "cursor",
    label: "Cursor",
    where: "Add to ~/.cursor/mcp.json (or .cursor/mcp.json in a project).",
    language: "json",
    code: (key) =>
      JSON.stringify({ mcpServers: { simline: { url: MCP_URL, headers: { Authorization: `Bearer ${key}` } } } }, null, 2)
  }
]

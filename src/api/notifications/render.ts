/**
 * One email, two renderings: plain text and simple HTML from the same blocks, so they never
 * drift apart. The HTML is a single table with inline styles (what mail clients render
 * reliably), the Simline palette, no images, no tracking pixels and no redirecting links:
 * every link points straight at its destination.
 */

export interface Link {
  readonly label: string
  readonly url: string
}

export type Block =
  | { readonly type: "p"; readonly text: string }
  | { readonly type: "heading"; readonly text: string }
  /** Numbered steps, each with an optional link under it. */
  | { readonly type: "steps"; readonly items: ReadonlyArray<{ readonly title: string; readonly text?: string; readonly links?: ReadonlyArray<Link> }> }
  | { readonly type: "list"; readonly items: ReadonlyArray<{ readonly text: string; readonly link?: Link }> }
  | { readonly type: "button"; readonly link: Link }
  /** Label / value rows (weekly numbers). */
  | { readonly type: "facts"; readonly rows: ReadonlyArray<readonly [label: string, value: string]> }
  | { readonly type: "note"; readonly text: string }

export interface EmailFooter {
  /** "You get this because …". */
  readonly reason: string
  /** Turns off this email's category (signed link). Absent for transactional email. */
  readonly unsubscribe?: { readonly label: string; readonly url: string }
  readonly preferencesUrl: string
}

export interface EmailContent {
  readonly subject: string
  /** Inbox preview line (hidden in the body). */
  readonly preview: string
  readonly blocks: ReadonlyArray<Block>
}

export interface RenderedEmail {
  readonly subject: string
  readonly text: string
  readonly html: string
}

const C = {
  bg: "#eef2f0",
  surface: "#ffffff",
  text: "#0f1613",
  text2: "#464e4a",
  text3: "#66706b",
  border: "#dfe5e2",
  accent: "#12513f",
  accentMuted: "#dcebe4"
} as const

const FONT = `'Figtree', -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`

export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c)

const a = (link: Link, style = `color:${C.accent};text-decoration:underline`) =>
  `<a href="${escapeHtml(link.url)}" style="${style}">${escapeHtml(link.label)}</a>`

// ── Plain text ───────────────────────────────────────────────────────────────

const textBlock = (b: Block): string => {
  switch (b.type) {
    case "p":
    case "note":
      return b.text
    case "heading":
      return `${b.text}\n${"-".repeat(Math.min(b.text.length, 60))}`
    case "steps":
      return b.items
        .map((s, i) => [`${i + 1}. ${s.title}`, s.text ? `   ${s.text}` : null, ...(s.links ?? []).map((l) => `   ${l.label}: ${l.url}`)].filter((l) => l !== null).join("\n"))
        .join("\n\n")
    case "list":
      return b.items.map((item) => `- ${item.text}${item.link ? `\n  ${item.link.label}: ${item.link.url}` : ""}`).join("\n")
    case "button":
      return `${b.link.label}: ${b.link.url}`
    case "facts": {
      const width = Math.max(...b.rows.map(([l]) => l.length))
      return b.rows.map(([l, v]) => `${`${l}:`.padEnd(width + 2)}${v}`).join("\n")
    }
  }
}

const renderText = (content: EmailContent, footer: EmailFooter): string =>
  [
    ...content.blocks.map(textBlock),
    "--",
    footer.reason,
    ...(footer.unsubscribe ? [`${footer.unsubscribe.label}: ${footer.unsubscribe.url}`] : []),
    `Email preferences: ${footer.preferencesUrl}`
  ].join("\n\n")

// ── HTML ─────────────────────────────────────────────────────────────────────

const P = `margin:0 0 16px;font-size:15px;line-height:24px;color:${C.text}`

const htmlBlock = (b: Block): string => {
  switch (b.type) {
    case "p":
      return `<p style="${P}">${escapeHtml(b.text)}</p>`
    case "note":
      return `<p style="margin:0 0 16px;font-size:13px;line-height:20px;color:${C.text3}">${escapeHtml(b.text)}</p>`
    case "heading":
      return `<h2 style="margin:24px 0 8px;font-size:16px;line-height:24px;font-weight:600;color:${C.text}">${escapeHtml(b.text)}</h2>`
    case "steps":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px">${b.items
        .map(
          (s, i) => `<tr><td valign="top" width="36" style="padding:0 0 14px">
<div style="width:24px;height:24px;border-radius:12px;background:${C.accentMuted};color:${C.accent};font-size:13px;line-height:24px;font-weight:600;text-align:center">${i + 1}</div>
</td><td valign="top" style="padding:2px 0 14px;font-size:15px;line-height:22px;color:${C.text}"><strong style="font-weight:600">${escapeHtml(s.title)}</strong>${
            s.text ? `<br><span style="color:${C.text2}">${escapeHtml(s.text)}</span>` : ""
          }${(s.links ?? []).map((l) => `<br>${a(l)}`).join("")}</td></tr>`
        )
        .join("")}</table>`
    case "list":
      return `<ul style="margin:0 0 16px;padding:0 0 0 20px;font-size:15px;line-height:24px;color:${C.text}">${b.items
        .map((item) => `<li style="margin:0 0 6px">${escapeHtml(item.text)}${item.link ? ` ${a(item.link)}` : ""}</li>`)
        .join("")}</ul>`
    case "button":
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:8px;background:${C.accent}">${a(
        b.link,
        `display:inline-block;padding:11px 20px;font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px`
      )}</td></tr></table>`
    case "facts":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border:1px solid ${C.border};border-radius:8px;border-collapse:separate">${b.rows
        .map(
          ([l, v], i) =>
            `<tr><td style="padding:10px 14px;font-size:14px;color:${C.text2};${i > 0 ? `border-top:1px solid ${C.border};` : ""}">${escapeHtml(l)}</td><td align="right" style="padding:10px 14px;font-size:14px;font-weight:600;color:${C.text};font-variant-numeric:tabular-nums;${i > 0 ? `border-top:1px solid ${C.border};` : ""}">${escapeHtml(v)}</td></tr>`
        )
        .join("")}</table>`
  }
}

const renderHtml = (content: EmailContent, footer: EmailFooter): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(content.subject)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};font-family:${FONT}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(content.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 16px;font-size:18px;line-height:24px;font-weight:700;letter-spacing:-0.01em;color:${C.accent}">Simline</td></tr>
<tr><td style="background:${C.surface};border-radius:12px;padding:32px 32px 16px;font-family:${FONT}">
${content.blocks.map(htmlBlock).join("\n")}
</td></tr>
<tr><td style="padding:20px 4px 0;font-size:12px;line-height:18px;color:${C.text3}">
<p style="margin:0 0 8px">${escapeHtml(footer.reason)}</p>
<p style="margin:0">${footer.unsubscribe ? `${a(footer.unsubscribe, `color:${C.text3};text-decoration:underline`)} · ` : ""}${a(
  { label: "Email preferences", url: footer.preferencesUrl },
  `color:${C.text3};text-decoration:underline`
)}</p>
</td></tr>
</table>
</td></tr></table>
</body></html>`

export const renderEmail = (content: EmailContent, footer: EmailFooter): RenderedEmail => ({
  subject: content.subject,
  text: renderText(content, footer),
  html: renderHtml(content, footer)
})

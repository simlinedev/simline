/**
 * The copy of every notification email. Pure: data in, `EmailContent` out (rendered to text +
 * HTML by `render.ts`, footer added by `notify.ts`). Plain words, no internal terms.
 */
import type { Block, EmailContent } from "./render.js"

export const ANDROID_APP_URL = "https://github.com/simlinedev/android/releases/latest"
export const MAC_APP_URL = "https://www.npmjs.com/package/@simline/mac"

const firstName = (name: string | null) => name?.trim().split(/\s+/)[0] || null

const hello = (name: string | null): Block => ({ type: "p", text: firstName(name) ? `Hi ${firstName(name)},` : "Hi," })

/** `28 November at 14:05 UTC`. */
export const formatUtc = (ms: number): string => {
  const d = new Date(ms)
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" })
  return `${day} at ${time} UTC`
}

const formatCount = (n: number): string => n.toLocaleString("en-US")

// ── Welcome ──────────────────────────────────────────────────────────────────

export const welcomeEmail = (i: { readonly name: string | null; readonly appUrl: string }): EmailContent => ({
  subject: "Welcome to Simline",
  preview: "Three steps to your first text, about two minutes.",
  blocks: [
    hello(i.name),
    { type: "p", text: "Simline sends and receives texts through a phone you already own, on its SIM and plan. Three steps to your first text:" },
    {
      type: "steps",
      items: [
        {
          title: "Install the app on the phone with the SIM",
          text: "Any Android phone with Android 8 or later. Texting from an iPhone? Install Simline for Mac on the Mac that gets your iPhone's texts.",
          links: [
            { label: "Get the Android app", url: ANDROID_APP_URL },
            { label: "Get Simline for Mac", url: MAC_APP_URL }
          ]
        },
        { title: "Pair it", text: "In the dashboard, choose Pair a phone and scan the code with the app." },
        { title: "Send yourself a test text", text: "Type your own number in the checklist and watch it go from your phone to delivered." }
      ]
    },
    { type: "button", link: { label: "Open your checklist", url: `${i.appUrl}/onboarding` } }
  ]
})

// ── Phone unreachable ────────────────────────────────────────────────────────

export const phoneUnreachableEmail = (i: {
  readonly name: string | null
  readonly deviceName: string
  readonly platform: "android" | "macos"
  readonly since: number
  readonly deviceUrl: string
}): EmailContent => {
  const mac = i.platform === "macos"
  return {
    subject: `${i.deviceName} isn't answering`,
    preview: mac ? "Check that the Mac is awake and Simline for Mac is running." : "Usually the phone's battery saver. Here's how to fix it.",
    blocks: [
      hello(i.name),
      {
        type: "p",
        text: `${i.deviceName} stopped answering Simline on ${formatUtc(i.since)}. Until it's back, texts sent through it wait or fail, and texts it receives don't reach Simline.`
      },
      ...(mac
        ? ([
            { type: "heading", text: "Check the Mac" },
            {
              type: "list",
              items: [
                { text: "The Mac is on, awake and connected to the internet." },
                { text: "Simline for Mac is running. Run npx @simline/mac@latest install once so it starts at login and restarts if it stops." },
                { text: "Run npx @simline/mac@latest doctor to check permissions and settings." },
                { text: "System Settings → Battery → Options: turn on Prevent automatic sleeping when the display is off." },
                { text: "Messages on the Mac is still signed in and gets your iPhone's texts." }
              ]
            }
          ] satisfies ReadonlyArray<Block>)
        : ([
            { type: "heading", text: "First, check the phone" },
            {
              type: "list",
              items: [
                { text: "It's switched on and has mobile data or Wi-Fi." },
                { text: "Open Simline on it once: it reconnects straight away." }
              ]
            },
            { type: "heading", text: "Then keep Simline running in the background" },
            { type: "p", text: "Most often the phone's battery saver closed Simline. These settings stop that:" },
            {
              type: "list",
              items: [
                { text: "Every Android phone: Settings → Apps → Simline → Battery → Unrestricted (on some phones it says Don't optimise)." },
                {
                  text: "Tecno, Infinix and itel: Settings → App launch (or Phone Master → App launch) → Simline → Manage manually, then turn on Auto-launch, Secondary launch and Run in background."
                },
                { text: "Samsung: Settings → Battery → Background usage limits → Never sleeping apps → add Simline." },
                { text: "Xiaomi, Redmi and POCO: Settings → Apps → Simline → Autostart on, and Battery saver → No restrictions." }
              ]
            }
          ] satisfies ReadonlyArray<Block>)),
      { type: "button", link: { label: `See ${i.deviceName}`, url: i.deviceUrl } },
      { type: "note", text: "We email once each time a phone stops answering. You'll hear again only if it comes back and then stops again." }
    ]
  }
}

// ── First text delivered ─────────────────────────────────────────────────────

export const firstDeliveredEmail = (i: {
  readonly name: string | null
  readonly contact: string
  readonly deviceName: string | null
  readonly delivered: boolean
  readonly appUrl: string
  readonly workspaceQuery: string
}): EmailContent => {
  const link = (path: string) => `${i.appUrl}${path}${i.workspaceQuery}`
  const verb = i.delivered ? "delivered" : "sent"
  return {
    subject: `Your first text was ${verb}`,
    preview: "Simline is working. Here's what you can do next.",
    blocks: [
      hello(i.name),
      {
        type: "p",
        text: `Your first text through Simline was ${verb} to ${i.contact}${i.deviceName ? `, from ${i.deviceName}` : ""}. Your phone is now an SMS line for your apps and your team.`
      },
      { type: "heading", text: "What to do next" },
      {
        type: "list",
        items: [
          { text: "Send texts from your own code with an API key.", link: { label: "Create an API key", url: link("/developers") } },
          { text: "Let an AI assistant text for you, with your approval.", link: { label: "Connect an AI agent", url: link("/agents") } },
          { text: "Read and answer texts from Telegram.", link: { label: "Connect Telegram", url: link("/integrations/telegram") } },
          { text: "Share the inbox with the people who answer texts.", link: { label: "Invite a teammate", url: link("/members") } }
        ]
      },
      { type: "button", link: { label: "Open Simline", url: link("/messages") } }
    ]
  }
}

// ── Weekly summary ───────────────────────────────────────────────────────────

export interface WeeklyWorkspace {
  readonly name: string
  readonly sent: number
  readonly delivered: number
  readonly failed: number
  readonly received: number
  readonly phones: number
  /** More `[label, value]` rows from the workspace policy (`summaryFacts`). */
  readonly extraFacts: ReadonlyArray<readonly [string, string]>
  readonly url: string
}

export const weeklySummaryEmail = (i: {
  readonly name: string | null
  readonly from: number
  readonly to: number
  readonly workspaces: ReadonlyArray<WeeklyWorkspace>
}): EmailContent => {
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
  const sent = i.workspaces.reduce((n, w) => n + w.sent, 0)
  const received = i.workspaces.reduce((n, w) => n + w.received, 0)
  return {
    subject: `Your week on Simline: ${formatCount(sent)} sent, ${formatCount(received)} received`,
    preview: `${day(i.from)} – ${day(i.to - 1)}`,
    blocks: [
      hello(i.name),
      { type: "p", text: `Here's what your phones did from ${day(i.from)} to ${day(i.to - 1)}.` },
      ...i.workspaces.flatMap((w): ReadonlyArray<Block> => [
        ...(i.workspaces.length > 1 ? [{ type: "heading", text: w.name } as const] : []),
        {
          type: "facts",
          rows: [
            ["Texts sent", formatCount(w.sent)],
            ["Delivered", formatCount(w.delivered)],
            ["Failed", formatCount(w.failed)],
            ["Texts received", formatCount(w.received)],
            ["Paired phones", formatCount(w.phones)],
            ...w.extraFacts
          ]
        },
        ...(w.failed > 0 ? [{ type: "note", text: "Open Messages to see why texts failed: each one shows the reason." } as const] : []),
        { type: "button", link: { label: i.workspaces.length > 1 ? `Open ${w.name}` : "Open Simline", url: w.url } }
      ])
    ]
  }
}

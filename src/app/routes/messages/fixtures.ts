/** Test fixtures for the inbox. Sample data only: 555 numbers, Maya Okafor's workspace. */
import type { Conversation, Message } from "../../api/messages"
import type { Device, Sim } from "../../api/schemas"

export const sim = (over: Partial<Sim> & Pick<Sim, "id" | "slot" | "deviceId">): Sim => ({
  carrier: "Verizon",
  label: null,
  phoneNumber: null,
  isDefaultSender: false,
  sendingEnabled: true,
  present: true,
  isSystemDefault: false,
  firstSeenAt: 1_790_000_000_000,
  lastSeenAt: 1_790_000_000_000,
  ...over
})

export const device = (over: Partial<Device> & Pick<Device, "id" | "name">): Device => ({
  workspaceId: "ws_1",
  model: "Pixel 8",
  manufacturer: "Google",
  androidVersion: "15",
  appVersion: "0.2.0",
  appVersionCode: 2,
  createdAt: 1_790_000_000_000,
  revokedAt: null,
  connected: true,
  lastSeenAt: Date.now(),
  battery: { level: 71, charging: false },
  sims: [],
  ...over
})

/** Front desk: dual SIM (Support line default, Sales line with sending off). Back office: one SIM, offline. */
export const frontDesk = device({
  id: "dev_front",
  name: "Front desk",
  sims: [
    sim({ id: "sim_support", deviceId: "dev_front", slot: 0, label: "Support line", phoneNumber: "+12125550142", isDefaultSender: true, isSystemDefault: true }),
    sim({ id: "sim_sales", deviceId: "dev_front", slot: 1, carrier: "T-Mobile", label: "Sales line", phoneNumber: "+12125550177", sendingEnabled: false })
  ]
})

export const backOffice = device({
  id: "dev_back",
  name: "Back office",
  model: "Galaxy A54",
  manufacturer: "Samsung",
  connected: false,
  lastSeenAt: Date.now() - 2 * 3_600_000,
  sims: [sim({ id: "sim_back", deviceId: "dev_back", slot: 0, carrier: "AT&T", isDefaultSender: true, isSystemDefault: true })]
})

let seq = 0
export const message = (over: Partial<Message> & Pick<Message, "contact" | "body">): Message => {
  const at = over.createdAt ?? new Date().toISOString()
  return {
    id: `msg_${(++seq).toString().padStart(4, "0")}`,
    direction: "outbound",
    status: "delivered",
    deviceId: "dev_front",
    simSlot: 0,
    parts: 1,
    attempt: 1,
    errorCode: null,
    idempotencyKey: null,
    createdAt: at,
    updatedAt: at,
    sentAt: at,
    deliveredAt: at,
    readAt: null,
    ...over
  }
}

export const conversation = (last: Message, over: Partial<Conversation> = {}): Conversation => ({
  contact: last.contact,
  unreadCount: 0,
  lastMessageAt: last.createdAt,
  lastMessage: last,
  lastDeviceId: last.deviceId,
  lastSimSlot: last.simSlot,
  ...over
})

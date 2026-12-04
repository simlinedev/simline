/**
 * Test helpers (Node only). `node:sqlite` stands in for DO SQLite so the machine runs the exact
 * same SQL in unit tests. Loaded dynamically because the package type-checks against
 * workers-types, not Node's.
 */
import type { Sql, SqlValue } from "./sql.js"
import type { SessionHost, SessionSocket } from "./session.js"

interface NodeStatement {
  all(...params: Array<SqlValue>): Array<Record<string, SqlValue>>
}
interface NodeDatabase {
  prepare(sql: string): NodeStatement
}

const SQLITE_MODULE = "node:sqlite"

export const openMemorySql = async (): Promise<Sql> => {
  const { DatabaseSync } = (await import(/* @vite-ignore */ SQLITE_MODULE)) as {
    DatabaseSync: new (path: string) => NodeDatabase
  }
  const db = new DatabaseSync(":memory:")
  return {
    // Executes eagerly, like DO SQLite. node:sqlite rows have a null prototype; spread them.
    exec: <T extends Record<string, SqlValue>>(query: string, ...bindings: Array<SqlValue>) => {
      const rows = db.prepare(query).all(...bindings).map((row) => ({ ...row }) as T)
      return { toArray: () => rows }
    }
  }
}

export class FakeSocket implements SessionSocket {
  readyState = 1
  readonly sent: Array<Record<string, unknown>> = []
  private attachment: unknown = null

  closedWith: { code?: number; reason?: string } | null = null
  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket closed")
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value)
  }
  deserializeAttachment(): unknown {
    return this.attachment
  }
  /** Frames of one type written so far. */
  frames(type: string) {
    return this.sent.filter((f) => f.type === type)
  }
  drain() {
    return this.sent.splice(0, this.sent.length)
  }
}

export class FakeHost implements SessionHost {
  time = Date.parse("2026-11-27T10:00:00Z")
  alarm: number | null = null
  readonly open: Array<FakeSocket> = []

  readonly now = () => this.time
  readonly sockets = () => this.open
  readonly setAlarm = async (at: number | null) => {
    this.alarm = at
  }

  connect(): FakeSocket {
    const ws = new FakeSocket()
    this.open.push(ws)
    return ws
  }
  disconnect(ws: FakeSocket) {
    ws.readyState = 3
    this.open.splice(this.open.indexOf(ws), 1)
  }
  advance(ms: number) {
    this.time += ms
  }
}

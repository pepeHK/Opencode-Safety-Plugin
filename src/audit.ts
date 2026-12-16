import { createHash } from "node:crypto"
import { appendFile, mkdir, rename, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { redact } from "./redact.ts"
import type { Operation, Verdict } from "./types.ts"

const MAX_BYTES = 5 * 1024 * 1024

/** コンテナなど、ホームのない環境でも例外にしない。 */
function homeDirectory(): string {
  try {
    return homedir() || tmpdir()
  } catch {
    return tmpdir()
  }
}

export function auditPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(homeDirectory(), ".local", "state"), "opencode-safety-plugin", "audit.jsonl")
}

export interface AuditEntry {
  readonly operation: Operation
  readonly verdict: Verdict
  readonly mode: string
  readonly model: string
  readonly original: string
  readonly elapsedMs: number
}

/** 監査記録。失敗しても審査の結果には影響させない。 */
export class Audit {
  #queue: Promise<void> = Promise.resolve()
  readonly #path: string
  readonly #includeCommand: boolean

  constructor(path: string, includeCommand: boolean) {
    this.#path = path
    this.#includeCommand = includeCommand
  }

  write(entry: AuditEntry): Promise<void> {
    const { operation, verdict, ...rest } = entry
    const line = JSON.stringify({
      time: new Date().toISOString(),
      action: operation.action,
      hash: createHash("sha256").update(operation.content).digest("hex").slice(0, 16),
      ...(this.#includeCommand ? { command: redact(operation.content.slice(0, 20_000)).slice(0, 500) } : {}),
      complete: operation.complete,
      ...verdict,
      ...rest,
    })
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {})
    return this.#queue
  }

  /** 審査の判定以外の出来事（Allow always の返事など）を記録する。 */
  note(record: object): Promise<void> {
    const line = JSON.stringify({ time: new Date().toISOString(), ...record })
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {})
    return this.#queue
  }

  async #append(line: string): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true })
    const size = await stat(this.#path).then(
      (info) => info.size,
      () => 0,
    )
    // 別のOpenCodeと同時に入れ替えても、記録は続ける。
    if (size > MAX_BYTES) await rename(this.#path, `${this.#path}.1`).catch(() => {})
    await appendFile(this.#path, `${line}\n`, { mode: 0o600 })
  }
}

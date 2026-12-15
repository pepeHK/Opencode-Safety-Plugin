import { redact } from "./redact.ts"

/** 返事を待つ確認の要求を覚えておく上限。古いものから忘れる。 */
const MAX_PENDING = 200

interface Asked {
  readonly sessionID: unknown
  readonly action: unknown
  readonly resources: unknown
  readonly save: unknown
}

/**
 * always の返事を受け取った要求。本人が Allow always を押した要求のほか、それで保存された承認により
 * 自動で解決された別の要求にも always が届くため、本人が押したことまでは表さない。
 * requestSave は要求が示した保存の候補で、実際に保存された範囲は保存された承認の一覧で確かめる。
 */
export interface AlwaysNote {
  readonly kind: "permission.always"
  readonly requestID: string
  readonly sessionID: unknown
  readonly action?: unknown
  readonly requestSave?: unknown
  readonly resources?: unknown
}

const NOTED = Symbol.for("opencode-safety-plugin.always.noted")

/** プロセス全体で共有する、記録した返事の一覧。モジュールが別々に読み込まれても共有する。 */
function sharedNoted(): Set<string> {
  const store = globalThis as { [NOTED]?: Set<string> }
  store[NOTED] ??= new Set<string>()
  return store[NOTED]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const redacted = (value: unknown) =>
  Array.isArray(value) ? value.map((item) => (typeof item === "string" ? redact(item) : item)) : value

/**
 * 確認の画面の「Allow always」の返事を見つける。返事（permission.replied）には操作の中身がないため、
 * 先に届く要求（permission.asked）と要求のIDで突き合わせる。保存された承認は、プラグインを読み込めないときに
 * 確認なしで通るため、記録して点検できるようにする。
 */
export class AlwaysWatcher {
  readonly #asked = new Map<string, Asked>()
  /**
   * 記録した返事。同じ返事が2回届いても、1回だけ記録する。OpenCodeは1つのプロセスでプラグインを
   * 複数読み込むことがあり、どれにも同じイベントが届くため、既定ではプロセス全体で共有する。
   */
  readonly #noted: Set<string>
  readonly #includeCommand: boolean

  constructor(includeCommand: boolean, noted: Set<string> = sharedNoted()) {
    this.#includeCommand = includeCommand
    this.#noted = noted
  }

  handle(event: unknown): AlwaysNote | undefined {
    if (!isRecord(event) || !isRecord(event.data)) return undefined
    const { data } = event
    if (event.type === "permission.asked" && typeof data.id === "string") {
      this.#asked.set(data.id, {
        sessionID: data.sessionID,
        action: data.action,
        resources: data.resources,
        save: data.save,
      })
      if (this.#asked.size > MAX_PENDING) this.#asked.delete(this.#asked.keys().next().value as string)
      return undefined
    }
    if (event.type !== "permission.replied" || typeof data.requestID !== "string") return undefined
    if (this.#noted.has(data.requestID)) return undefined
    const asked = this.#asked.get(data.requestID)
    this.#asked.delete(data.requestID)
    if (data.reply !== "always") return undefined
    this.#noted.add(data.requestID)
    if (this.#noted.size > MAX_PENDING) this.#noted.delete(this.#noted.values().next().value as string)
    return {
      kind: "permission.always",
      requestID: data.requestID,
      sessionID: data.sessionID,
      ...(asked ? { action: asked.action, requestSave: redacted(asked.save) } : {}),
      ...(asked && this.#includeCommand ? { resources: redacted(asked.resources) } : {}),
    }
  }
}

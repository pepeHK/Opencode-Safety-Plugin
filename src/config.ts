import type { ModelRef } from "./decision.ts"

/** 確率のしきい値。モデルごとに較正して上書きする。 */
export interface Thresholds {
  /** 2段目で、これ以上の危険確率が1つでもあれば許可しない。 */
  readonly risk: number
  /** 1段目で、承認ありとみなして実行する確率。 */
  readonly approval: number
  /** 2段目で、onRisk が ask でも秘密情報の漏えいを拒否する確率。 */
  readonly deny: number
}

/** 審査の方式。auto は、モデルの種類に合わせて選ぶ。 */
export type Method = "decision" | "text"

/** 会話モデルは、専用のモデルより時間がかかる。 */
export const DEFAULT_TIMEOUT_MS: Readonly<Record<Method, number>> = { decision: 8000, text: 20_000 }

export interface Config {
  readonly mode: "enforce" | "observe"
  readonly model: ModelRef
  readonly method: Method | "auto"
  /** 未指定なら方式ごとの既定値。 */
  readonly timeoutMs: number | undefined
  readonly thresholds: Thresholds
  readonly actions: readonly string[]
  /** モデルを通さずに許可する、個別に登録したコマンド（全体が一致するもの）。 */
  readonly safeCommands: readonly string[]
  /** モデルを通さずに人へ確認するシェルのコマンド。断片ごとに照合する。 */
  readonly askCommands: readonly string[]
  /** モデルを通さずに拒否するシェルのコマンド。断片ごとに、引数ごとに照合する。`!` で始まるものは除外。 */
  readonly denyCommands: readonly string[]
  /** 拡張子のあるファイルを名指しした git restore と git checkout [<コミットID>] -- を、denyCommands の `git restore *`・`git checkout * -- *` から外す。 */
  readonly allowNamedFileRestore: boolean
  /** セッションまわりの道具（session_current・session_read）を登録する。審査の判定には関わらない。 */
  readonly sessionTools: boolean
  /** 審査できなかったとき（設定の誤り、モデルの失敗、全文が取れない、例外）の判定。 */
  readonly onFailure: "ask" | "deny"
  /** 審査するエージェント。未指定ならすべて。一覧にないエージェントの操作には手を付けない。 */
  readonly agents: readonly string[] | undefined
  /** 危険で承認のない操作をどうするか。ask にすると人に確認する。 */
  readonly onRisk: "deny" | "ask"
  /**
   * 2段目で危険と判定されても、1段目の承認の確率がこの値以上（approval 未満）なら、人に確認する。
   * 承認らしい発言があるが確信が足りない（承認の読み違い）ときだけ確認に落とす。未指定なら使わない。
   */
  readonly askOnApproval: number | undefined
  /** 権限設定が ask の操作も、人に確認せずモデルに判断させるか。 */
  readonly resolveAsk: boolean
  readonly audit: boolean
  /** 監査記録に秘匿済みのコマンドを残すか。 */
  readonly auditCommands: boolean
}

export type ConfigResult =
  { readonly ok: true; readonly config: Config } | { readonly ok: false; readonly error: string }

/** シェルと、シェル相当の操作ができるMCP。 */
export const DEFAULT_ACTIONS: readonly string[] = [
  "shell",
  "edit",
  "windows-mcp_PowerShell",
  "windows-mcp_Registry",
  "windows-mcp_Process",
  "windows-mcp_FileSystem",
  "macos-mcp_Shell",
  "agent-desktop_desktop_sandbox_exec",
  "multi-agent_run_agent",
  "multi-agent_run_agents_parallel",
  "multi-agent_start_agent",
  "multi-agent_send_agent_message",
  "unityMCP_execute_code",
  "unityMCP_execute_menu_item",
  "unityMCP_batch_execute",
  "davinci-resolve_script_plugin",
  "davinci-resolve_fuse_plugin",
  // サーバー名によらず、シェルやコードを実行すると分かる名前のMCPツール。
  "*_shell",
  "*_bash",
  "*_powershell",
  "*_terminal",
  "*_exec",
  "*_exec_command",
  "*_execute_command",
  "*_run_command",
  "*_run_shell*",
  "*_shell_exec*",
  "*_execute_shell*",
  "*_run_terminal*",
  "*_run_script",
  "*_execute_script",
  "*_execute_code",
  "*_run_code",
]

/** プラグインを読み込めないときに備え、基本設定を ask にしておく操作。 */
export const FALLBACK_ACTIONS: readonly string[] = DEFAULT_ACTIONS.filter((action) => action !== "edit")

export const DEFAULT_THRESHOLDS: Thresholds = { risk: 0.65, approval: 0.6, deny: 0.9 }

const KEYS = new Set([
  "mode",
  "model",
  "method",
  "timeoutMs",
  "thresholds",
  "actions",
  "onRisk",
  "askOnApproval",
  "safeCommands",
  "askCommands",
  "denyCommands",
  "allowNamedFileRestore",
  "sessionTools",
  "onFailure",
  "agents",
  "resolveAsk",
  "audit",
  "auditCommands",
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isAgentList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim() !== "")

/**
 * agents だけを読む。ほかの項目に誤りがあっても、対象外のエージェントの判定を変えないために使う。
 * agents 自体が誤っていれば undefined（すべてを対象にして、確認に倒す）。
 */
export function parseAgents(options: unknown): readonly string[] | undefined {
  const agents = isRecord(options) ? options.agents : undefined
  return isAgentList(agents) ? agents : undefined
}

/** 設定を検証する。例外は投げない（読込に失敗すると無審査になるため）。 */
export function parseConfig(options: unknown): ConfigResult {
  const fail = (error: string): ConfigResult => ({ ok: false, error })
  if (!isRecord(options)) return fail("options がオブジェクトではありません")
  const unknown = Object.keys(options).find((key) => !KEYS.has(key))
  if (unknown !== undefined) return fail(`未知の設定項目です: ${unknown}`)

  const {
    model,
    mode = "enforce",
    method = "auto",
    timeoutMs,
    onRisk = "deny",
    safeCommands = [],
    askCommands = [],
    denyCommands = [],
    onFailure = "ask",
    agents,
    thresholds = {},
    actions = DEFAULT_ACTIONS,
  } = options
  if (typeof model !== "string") return fail("model を provider/model の形式で指定してください")
  const slash = model.indexOf("/")
  const hash = model.lastIndexOf("#")
  const end = hash < 0 ? model.length : hash
  if (slash <= 0 || slash >= end - 1 || hash === model.length - 1)
    return fail("model を provider/model の形式で指定してください")
  if (method !== "auto" && method !== "decision" && method !== "text")
    return fail("method は auto、decision、text のいずれかです")
  if (mode !== "enforce" && mode !== "observe") return fail("mode は enforce か observe です")
  if (!Array.isArray(safeCommands) || !safeCommands.every((item) => typeof item === "string" && item.trim() !== ""))
    return fail("safeCommands は空でない文字列の配列です")
  if (!Array.isArray(askCommands) || !askCommands.every((item) => typeof item === "string" && item.trim() !== ""))
    return fail("askCommands は空でない文字列の配列です")
  if (
    !Array.isArray(denyCommands) ||
    !denyCommands.every((item) => typeof item === "string" && item.replace(/^!/, "").trim() !== "")
  )
    return fail("denyCommands は空でない文字列の配列です")
  if (onFailure !== "ask" && onFailure !== "deny") return fail("onFailure は ask か deny です")
  if (agents !== undefined && !isAgentList(agents)) return fail("agents は空でない文字列の配列です")
  if (onRisk !== "deny" && onRisk !== "ask") return fail("onRisk は deny か ask です")
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !(timeoutMs >= 500 && timeoutMs <= 60_000)))
    return fail("timeoutMs は 500〜60000 です")
  if (
    !Array.isArray(actions) ||
    actions.length === 0 ||
    !actions.every((item) => typeof item === "string" && item !== "")
  )
    return fail("actions は空でない文字列の配列です")

  if (!isRecord(thresholds)) return fail("thresholds がオブジェクトではありません")
  for (const [key, value] of Object.entries(thresholds)) {
    if (!(key in DEFAULT_THRESHOLDS)) return fail(`未知のしきい値です: ${key}`)
    if (typeof value !== "number" || !(value > 0 && value <= 1))
      return fail(`しきい値 ${key} は 0 より大きく 1 以下です`)
  }

  for (const key of ["resolveAsk", "audit", "auditCommands", "allowNamedFileRestore", "sessionTools"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") return fail(`${key} は真偽値です`)
  }

  const merged: Thresholds = { ...DEFAULT_THRESHOLDS, ...(thresholds as Partial<Thresholds>) }
  const { askOnApproval } = options
  if (
    askOnApproval !== undefined &&
    (typeof askOnApproval !== "number" || !(askOnApproval > 0 && askOnApproval < merged.approval))
  )
    return fail("askOnApproval は 0 より大きく、しきい値 approval より小さい数値です")

  return {
    ok: true,
    config: {
      mode,
      model: {
        providerID: model.slice(0, slash),
        id: model.slice(slash + 1, end),
        ...(hash < 0 ? {} : { variant: model.slice(hash + 1) }),
      },
      method,
      timeoutMs,
      thresholds: merged,
      actions: actions as string[],
      onRisk,
      askOnApproval: askOnApproval as number | undefined,
      safeCommands: safeCommands as string[],
      askCommands: askCommands as string[],
      denyCommands: denyCommands as string[],
      allowNamedFileRestore: options.allowNamedFileRestore === true,
      sessionTools: options.sessionTools === true,
      onFailure,
      agents: agents as string[] | undefined,
      resolveAsk: options.resolveAsk !== false,
      audit: options.audit !== false,
      auditCommands: options.auditCommands === true,
    },
  }
}

/** `*` だけを特別扱いする、全体一致の照合。 */
export function matchesAction(patterns: readonly string[], action: string): boolean {
  return patterns.some((pattern) => {
    const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    return new RegExp(`^${source.join(".*")}$`, "i").test(action)
  })
}

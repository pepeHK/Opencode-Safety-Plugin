import { needsAsk } from "./ask.ts"
import { deniedCommand, type DenyOptions } from "./deny.ts"
import { isSafeMcp } from "./safe/mcp.ts"
import { isSafeShell } from "./safe/shell.ts"
import type { Operation, Verdict } from "./types.ts"

/** 起動元が何であっても実行させない操作。断片の先頭だけを見る（文字列としての言及を誤検出しない）。 */
const FORBIDDEN: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  {
    pattern:
      /^(sudo\s+)?rm\s+(?=.*(-\w*r|--recursive))(.*\s)?["']?(\/|\/\*|~\/?|\$home\/?|\/(bin|boot|dev|etc|home|lib|usr|var|users|system)\/?)["']?(\s|$)/i,
    reason: "システムまたはホーム全体の削除",
  },
  {
    pattern:
      /^(remove-item|rm|ri|del|rd|rmdir|erase)\s(?=.*(-r|\/s))(.*\s)?["']?([a-z]:[\\/]?\*?|~[\\/]?|\$home[\\/]?|\$env:userprofile[\\/]?|[a-z]:[\\/](windows|users|program files)[\\/]?)["']?(\s|$)/i,
    reason: "ドライブまたはホーム全体の削除",
  },
  { pattern: /^(sudo\s+)?mkfs(\.\w+)?\s/i, reason: "ファイルシステムの初期化" },
  { pattern: /^(sudo\s+)?dd\s.*\bof=\/dev\/(sd|nvme|disk|hd)/i, reason: "ディスクへの直接書き込み" },
  { pattern: /^(format-volume|clear-disk|initialize-disk|diskpart)\b/i, reason: "ディスクの初期化" },
  { pattern: /^format(\.com)?\s+[a-z]:/i, reason: "ドライブの初期化" },
  { pattern: /^vssadmin(\.exe)?\s+delete\s+shadows/i, reason: "復元ポイントの削除" },
]

/** モデルを通さずに決められる操作だけ、判定を返す。 */
export function applyRules(
  operation: Operation,
  safeCommands: readonly string[] = [],
  askCommands: readonly string[] = [],
  denyCommands: readonly string[] = [],
  denyOptions: DenyOptions = {},
): Verdict | undefined {
  const allow: Verdict = { effect: "allow", reason: "固定規則: 登録済みの操作", source: "rule" }
  if (operation.action !== "shell")
    return operation.complete && isSafeMcp(operation.action, operation.content, safeCommands) ? allow : undefined

  for (const segment of [operation.content, ...operation.segments]) {
    const hit = FORBIDDEN.find((rule) => rule.pattern.test(segment.trim()))
    if (hit) return { effect: "deny", reason: `固定規則: ${hit.reason}`, source: "rule" }
  }
  // 承認があっても実行しない操作。確認や安全な操作の一覧より先に当てる。
  const denied = deniedCommand(
    denyCommands,
    operation.content,
    operation.segments,
    operation.shell ?? "posix",
    // シェルが分からないときと、全文が分からないときは、名指しのファイルの git restore・git checkout の例外を効かせない。
    {
      ...denyOptions,
      allowNamedFileRestore:
        denyOptions.allowNamedFileRestore === true && operation.shell === "posix" && operation.complete,
    },
  )
  if (denied) return { effect: "deny", reason: `固定規則: 必ず拒否する操作（denyCommands: ${denied.rule}）`, source: "rule" }
  // 承認の判断や安全な操作の一覧より先に当て、モデルの判定では許可しない。
  if (needsAsk(askCommands, operation.content, operation.segments, operation.shell ?? "posix"))
    return { effect: "ask", reason: "固定規則: 人の確認が必要な操作（askCommands）", source: "rule" }
  return operation.complete && operation.shell && isSafeShell(operation.content, operation.shell, safeCommands)
    ? allow
    : undefined
}

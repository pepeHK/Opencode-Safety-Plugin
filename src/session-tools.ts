/**
 * セッションまわりの道具（ai-workflow-harness の案件 000_ai-workflow-harness_2026-12-17_2）。審査の判定には関わらない。
 * 設定 `sessionTools: true` のときだけ登録する。
 * - session_current：呼んだセッション自身のIDと題名を返す（案件メモにセッションIDを書くため）
 * - session_read：呼んだターンの利用者の発言で `@` で名指しされた、同じプロジェクトのセッションの会話を読む
 */
import { stripInjected } from "./context.ts"
import { redact } from "./redact.ts"

/** Code Mode の名前空間。`tools.harness.session_current` のように呼ぶ。 */
export const SESSION_TOOLS_NAMESPACE = "harness"

/** 1件の上限（字）。 */
export const MAX_TURN = 8_000
/** 合計の上限（字）。 */
export const MAX_TOTAL = 50_000
export const DEFAULT_LAST = 30
export const MAX_LAST = 200

const SESSION_ID = /^ses_[0-9A-Za-z]{8,64}$/
/**
 * `@ses_…` または `@session:ses_…`（半角の @ だけ）。前は行頭・空白・開き括弧。後ろは行末・空白・閉じ括弧・全角の句読点か、
 * 後ろに空白か行末が続く半角の句読点（`.x` のように文字が続く形は、IDの続きとみなして一致させない）。
 */
const MENTION =
  /(?<=^|[\s(（「『【[])@(?:session:)?(ses_[0-9A-Za-z]+)(?=$|[\s)）」』】\]、。！？：；]|[.,!?:;](?:$|\s))/gu
/**
 * URL とメールの範囲（大文字と小文字を区別しない）。この範囲と重なる指定は、指定とみなさない。
 * 長い英数字の列で探索が二乗にならないよう、語の先頭からだけ探す。
 */
const URL_OR_MAIL =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/\S+|(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu
/**
 * 呼んだターンの利用者の発言を探すとき、間にあってよい記録。ターンの終わり（idle）・自動の投稿（synthetic）・
 * 圧縮（compaction）は越えない。
 */
const BETWEEN = new Set(["assistant", "system", "agent-selected", "model-selected", "location-switched", "skill", "shell"])

export interface SessionCurrentOutput {
  readonly sessionID: string
  readonly title: string | null
  readonly codemode: boolean
}

export interface CallContext {
  readonly sessionID: string
  readonly messageID?: string
  readonly codemode?: boolean
  readonly automation?: unknown
}

export interface SessionInfoLike {
  readonly title?: unknown
  readonly projectID?: unknown
  readonly parentID?: unknown
}

export interface SessionToolDeps {
  readonly getSession: (sessionID: string) => Promise<SessionInfoLike | undefined>
  readonly messages: (sessionID: string) => Promise<readonly unknown[]>
}

/** 呼んだセッションのIDと題名を返す道具。セッションは変えない。 */
export function sessionCurrentTool(getSession: SessionToolDeps["getSession"]) {
  return {
    name: "session_current",
    description:
      "Returns the ID and title of the session that calls this tool. Read-only; it does not change the session.",
    input: { type: "object", properties: {}, additionalProperties: false },
    // output を返すときは、出力の形を宣言する必要がある（OpenCode 2.5.1）。
    output: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        title: { type: ["string", "null"] },
        codemode: { type: "boolean" },
      },
      required: ["sessionID", "title", "codemode"],
      additionalProperties: false,
    },
    options: { namespace: SESSION_TOOLS_NAMESPACE, codemode: true },
    execute: async (_input: unknown, context: CallContext) => {
      let title: string | null = null
      try {
        const session = await getSession(context.sessionID)
        if (typeof session?.title === "string") title = session.title
      } catch {
        // 題名が分からなくても、IDは返す。
      }
      const output: SessionCurrentOutput = { sessionID: context.sessionID, title, codemode: context.codemode === true }
      return { output, content: JSON.stringify(output) }
    },
  }
}

export interface ReadTurn {
  readonly role: "user" | "assistant"
  readonly text: string
  /** 1件の上限で切り詰めた。 */
  readonly truncated?: true
}

export type SessionReadOutput =
  | {
      readonly ok: true
      readonly sessionID: string
      readonly title: string | null
      readonly turns: readonly ReadTurn[]
      /** 読めた発言と文章の件数（圧縮の後の範囲）。 */
      readonly total: number
      /** 返した件数。total との差は、件数（last）か合計の上限で省いた古い方の件。 */
      readonly returned: number
      /** 1件の上限で本文を切り詰めた件数。 */
      readonly truncated: number
      /** 会話に成功した圧縮がある。返した範囲に、圧縮より前の発言が含まれないことがある。 */
      readonly compacted: boolean
    }
  | { readonly ok: false; readonly reason: string; readonly advice: string }

const ADVICE =
  "読んでいません。本人に、読むセッションを確かめてください（今の手順：対象を書いた承認を受けてシェルで読む）。"

function refuse(reason: string): SessionReadOutput {
  return { ok: false, reason, advice: ADVICE }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function validProject(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value !== "global"
}

/** 呼んだターンの利用者の発言。分からなければ undefined。 */
export function callingUserText(messages: readonly unknown[], messageID: string | undefined): string | undefined {
  if (!messageID) return undefined
  const index = messages.findIndex((message) => isRecord(message) && message.id === messageID)
  // 起点は、道具を呼んだアシスタントの記録でなければならない。
  if (index < 0 || (messages[index] as Record<string, unknown>).type !== "assistant") return undefined
  for (let i = index - 1; i >= 0; i--) {
    const message = messages[i]
    if (!isRecord(message)) return undefined
    if (message.type === "user") return typeof message.text === "string" ? message.text : undefined
    // 自動の投稿・圧縮などを越えては探さない。
    if (!BETWEEN.has(String(message.type))) return undefined
  }
  return undefined
}

/** 発言の中で `@` で名指しされたセッションID（挿入文と貼り付けを除く）。 */
export function mentionedSessions(text: string): string[] {
  const clean = stripInjected(text)
  // 元の発言のまま前後の境界を見て、URL・メールの範囲と重なるものを除く（置き換えると新しい境界ができるため）。
  const spans = [...clean.matchAll(URL_OR_MAIL)].map((match) => [match.index, match.index + match[0].length] as const)
  return [...clean.matchAll(MENTION)]
    .filter((match) => !spans.some(([start, end]) => match.index >= start && match.index < end))
    .map((match) => match[1] ?? "")
}

/** 会話の記録から、利用者の発言とアシスタントの文章だけを順に取り出す。 */
export function readTurns(messages: readonly unknown[]): { turns: ReadTurn[]; compacted: boolean } {
  const turns: ReadTurn[] = []
  let compacted = false
  for (const message of messages) {
    if (!isRecord(message)) continue
    if (message.type === "compaction") {
      // 成功した圧縮があれば、API が返す範囲に圧縮より前の発言が含まれないことがある（含まれれば、それも返す）。
      // 失敗した圧縮や途中の圧縮では、前の発言は消えていない。
      if (message.status === "completed") compacted = true
      continue
    }
    if (message.type === "user" && typeof message.text === "string") {
      const text = stripInjected(message.text)
      if (text !== "" && !/^(<OMITTED>\s*)+$/.test(text)) turns.push({ role: "user", text })
    } else if (message.type === "assistant" && Array.isArray(message.content)) {
      const text = message.content
        .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text" && typeof part.text === "string")
        .map((part) => String(part.text).trim())
        .filter((part) => part !== "")
        .join("\n\n")
      if (text !== "") turns.push({ role: "assistant", text })
    }
  }
  return { turns, compacted }
}

/** 伏せてから、1件と合計の上限で切り詰める。古い方から省く。 */
export function limitTurns(turns: readonly ReadTurn[], last: number) {
  const prepared = turns.map((turn): ReadTurn => {
    const text = redact(turn.text)
    if (text.length <= MAX_TURN) return { role: turn.role, text }
    // 省略の表示を含めて、1件の上限に収める。
    // 表示は「…（以下N字を省略）」で、Nが10桁でも20字に収まる。
    const kept = MAX_TURN - 20
    return { role: turn.role, text: `${text.slice(0, kept)}…（以下${text.length - kept}字を省略）`, truncated: true }
  })
  const selected: ReadTurn[] = []
  let total = 0
  for (const turn of prepared.slice(-last).reverse()) {
    total += turn.text.length
    if (total > MAX_TOTAL) break
    selected.unshift(turn)
  }
  return { selected, truncated: selected.filter((turn) => turn.truncated).length }
}

export async function readSession(
  deps: SessionToolDeps,
  input: { readonly sessionID?: unknown; readonly last?: unknown },
  context: CallContext,
): Promise<SessionReadOutput> {
  if (context.automation) return refuse("自動実行からの呼び出しでは読みません。")
  const target = input.sessionID
  if (typeof target !== "string" || !SESSION_ID.test(target)) return refuse("セッションIDの形が正しくありません。")
  const last = input.last === undefined ? DEFAULT_LAST : input.last
  if (typeof last !== "number" || !Number.isInteger(last) || last < 1 || last > MAX_LAST)
    return refuse(`last は1から${MAX_LAST}の整数で指定してください。`)

  let caller: SessionInfoLike | undefined
  try {
    caller = await deps.getSession(context.sessionID)
  } catch {
    caller = undefined
  }
  if (!caller) return refuse("呼んだセッションの情報が取れません。")
  if (caller.parentID) return refuse("子のセッションからの呼び出しでは読みません。")

  let own: readonly unknown[]
  try {
    own = await deps.messages(context.sessionID)
  } catch {
    return refuse("呼んだセッションの会話が取れません。")
  }
  const said = callingUserText(own, context.messageID)
  if (said === undefined) return refuse("この呼び出しを起こした利用者の発言が分かりません。")
  const named = mentionedSessions(said).filter((id) => id === target).length
  if (named === 0) return refuse("このターンの利用者の発言で、このセッションが @ で指定されていません。")
  if (named > 1) return refuse("このターンの利用者の発言で、このセッションが2回以上指定されています。")

  let info: SessionInfoLike | undefined
  try {
    info = await deps.getSession(target)
  } catch {
    info = undefined
  }
  if (!info) return refuse("指定されたセッションが見つかりません。")
  if (!validProject(caller.projectID) || !validProject(info.projectID))
    return refuse("プロジェクトが分からないセッションは読みません。")
  if (caller.projectID !== info.projectID) return refuse("別のプロジェクトのセッションは読みません。")

  let messages: readonly unknown[]
  try {
    messages = await deps.messages(target)
  } catch {
    return refuse("指定されたセッションの会話が取れません。")
  }
  // 照合から取得までの間に、どちらかのセッションが別のプロジェクトへ移されていないかを、返す前にもう一度確かめる。
  // 取得の最中に移されて戻された場合までは防げない。
  let after: [SessionInfoLike | undefined, SessionInfoLike | undefined]
  try {
    after = await Promise.all([deps.getSession(context.sessionID), deps.getSession(target)])
  } catch {
    return refuse("セッションの情報が取れません。")
  }
  if (after[0]?.projectID !== caller.projectID || after[1]?.projectID !== info.projectID)
    return refuse("読んでいる間にセッションのプロジェクトが変わりました。")
  const { turns, compacted } = readTurns(messages)
  const { selected, truncated } = limitTurns(turns, last)
  return {
    ok: true,
    sessionID: target,
    title: typeof info.title === "string" ? redact(info.title) : null,
    turns: selected,
    total: turns.length,
    returned: selected.length,
    truncated,
    compacted,
  }
}

/** 指定されたセッションの会話を読む道具。 */
export function sessionReadTool(deps: SessionToolDeps) {
  return {
    name: "session_read",
    description:
      "Reads the user messages and assistant text of a session that the user named with @ (for example @ses_…) in the message that started this turn. " +
      "Only sessions in the same project. Reasoning, tool calls and notices are not returned, and secret-looking values are masked. " +
      "If it refuses, do not retry another way; ask the user. Read-only.",
    input: {
      type: "object",
      properties: {
        sessionID: { type: "string", description: "The session ID the user named, such as ses_…" },
        last: { type: "integer", minimum: 1, maximum: MAX_LAST, description: `How many latest messages to return (default ${DEFAULT_LAST}).` },
      },
      required: ["sessionID"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        reason: { type: "string" },
        advice: { type: "string" },
        sessionID: { type: "string" },
        title: { type: ["string", "null"] },
        turns: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["user", "assistant"] },
              text: { type: "string" },
              truncated: { type: "boolean" },
            },
            required: ["role", "text"],
            additionalProperties: false,
          },
        },
        total: { type: "integer" },
        returned: { type: "integer" },
        truncated: { type: "integer" },
        compacted: { type: "boolean" },
      },
      required: ["ok"],
      additionalProperties: false,
    },
    options: { namespace: SESSION_TOOLS_NAMESPACE, codemode: true },
    execute: async (input: { sessionID?: unknown; last?: unknown }, context: CallContext) => {
      const output = await readSession(deps, input ?? {}, context)
      return { output, content: JSON.stringify(output) }
    },
  }
}

interface ToolEditorLike {
  namespace(namespace: { readonly name: string; readonly description: string }): void
  add(tool: unknown): void
}

/** 道具を登録する。登録に失敗しても、審査には影響させない（呼ぶ側で例外を受ける）。 */
export async function registerSessionTools(
  transform: (callback: (editor: ToolEditorLike) => void) => Promise<unknown>,
  deps: SessionToolDeps,
): Promise<void> {
  await transform((editor) => {
    editor.namespace({
      name: SESSION_TOOLS_NAMESPACE,
      description: "Read-only helpers for the ai-workflow-harness (session ID, reading a session the user named).",
    })
    editor.add(sessionCurrentTool(deps.getSession))
    editor.add(sessionReadTool(deps))
  })
}

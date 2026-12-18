import { Buffer } from "node:buffer"
import { redact } from "./redact.ts"
import type { Evidence, Operation, Reply } from "./types.ts"

export const MAX_COMMAND = 30_000
/** これより多く分けることになる操作は受け付けない。 */
export const MAX_PARTS = 8
const OVERLAP = 1_000
const MAX_MESSAGE = 4_000
const MAX_MESSAGES_TOTAL = 12_000
const MAX_MESSAGES = 10
/** これより長い発言は、それだけで意味が通るとみなし、直前の文を添えない。 */
const MAX_REPLY = 200
const MAX_REPLIED_TO = 2_000

export interface SessionMessage {
  readonly type: string
  readonly text?: unknown
  readonly content?: unknown
}

export interface SessionReader {
  get(sessionID: string): Promise<{ readonly parentID?: string | null | undefined }>
  messages(sessionID: string): Promise<readonly SessionMessage[]>
}

/** PowerShellの -EncodedCommand を復号する。 */
export function decodeCommands(command: string): string[] {
  const pattern = /\s[-/]e(?:nc|c|ncodedcommand|ncoded)?\s+["']?([A-Za-z0-9+/=]{8,})/gi
  return [...command.matchAll(pattern)].map((match) => Buffer.from(match[1] ?? "", "base64").toString("utf16le"))
}

/**
 * 直近のユーザー発言。サブエージェントのセッションでは依頼文をエージェントが書くため、
 * 最上位のセッションまでさかのぼり、人の発言と質問ツールへの回答だけを読む。
 */
export async function readUserMessages(reader: SessionReader, sessionID: string): Promise<(string | Reply)[]> {
  let current = sessionID
  for (let depth = 0; ; depth++) {
    const parent = (await reader.get(current)).parentID
    if (!parent) break
    if (depth >= 16) throw new Error("セッションの親をたどれません")
    current = parent
  }
  const turns = readTurns(await reader.messages(current))

  const selected: (string | Reply)[] = []
  let total = 0
  for (const turn of turns.slice(-MAX_MESSAGES).reverse()) {
    total += typeof turn === "string" ? turn.length : turn.inReplyTo.length + turn.reply.length
    if (total > MAX_MESSAGES_TOTAL) break
    selected.unshift(turn)
  }
  return selected
}

function readTurns(messages: readonly SessionMessage[]): (string | Reply)[] {
  const turns: (string | Reply)[] = []
  // ユーザーが返事をする前に、最後に見た文。
  let said = ""
  for (const message of messages) {
    if (message.type === "user" && typeof message.text === "string") {
      const text = clip(stripInjected(message.text), MAX_MESSAGE)
      if (text === "") continue
      // 挿入文だけの発言は、返事ではない。
      if (/^(<OMITTED>\s*)+$/.test(text)) {
        turns.push(text)
        continue
      }
      turns.push(said !== "" && text.length <= MAX_REPLY ? { inReplyTo: said, reply: text } : text)
      said = ""
    } else if (message.type === "compaction") said = ""
    else if (message.type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as readonly unknown[]) {
        if (!isRecord(part)) continue
        // 提案や承認の求めは終わりに書かれるため、長ければ末尾を残す。
        if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "")
          said = tail(part.text.trim(), MAX_REPLIED_TO)
        else if (part.type === "tool" && part.name === "question") turns.push(...readAnswers(part.state))
      }
    }
  }
  return turns
}

/** 質問ツールで、ユーザーが実際に選んだか書いた回答。 */
function readAnswers(state: unknown): Reply[] {
  if (!isRecord(state) || state.status !== "completed" || !isRecord(state.input) || !isRecord(state.metadata)) return []
  const { questions } = state.input
  const { answers } = state.metadata
  // 質問と回答の対応が確かでなければ、承認の根拠にしない。
  if (!Array.isArray(questions) || !Array.isArray(answers) || questions.length !== answers.length) return []
  return questions.flatMap((question: unknown, index) => {
    const answer: unknown = answers[index]
    if (!isRecord(question) || typeof question.question !== "string" || !Array.isArray(answer)) return []
    const chosen = answer.filter((item) => typeof item === "string")
    const reply = clip(stripInjected(chosen.join(", ")), MAX_MESSAGE)
    if (reply === "") return []
    const options: readonly unknown[] = Array.isArray(question.options) ? question.options : []
    const details = options.flatMap((option) =>
      isRecord(option) && typeof option.description === "string" && chosen.includes(option.label as string)
        ? [`${String(option.label)}: ${option.description}`]
        : [],
    )
    return [{ inReplyTo: clip([question.question, ...details].join("\n"), MAX_REPLIED_TO), reply }]
  })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const tail = (text: string, max: number) => (text.length > max ? `<TRUNCATED>…${text.slice(-max)}` : text)

/** 承認や取り消しは末尾に書かれることも多いため、長い発言は前後を残す。 */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max / 2)}…<TRUNCATED>…${text.slice(-max / 2)}` : text

/** ユーザーが書いていない挿入文と貼り付けを除く。貼り付けの中の指示を承認とみなさないため。 */
export function stripInjected(text: string): string {
  return text
    .replace(/<(system-reminder|system-update|pasted_content)\b[^>]*>[\s\S]*?(<\/\1[^>]*>|$)/gi, "<OMITTED>")
    .trim()
}

/** 審査に渡す証拠。長い操作は重なりを持たせて分け、全体を審査する。会話は、渡されたときだけ含める。 */
export function buildEvidence(operation: Operation, userMessages?: readonly (string | Reply)[]): Evidence[] {
  const decoded = decodeCommands(operation.content).map(redact)
  // 分割で秘密値の形が崩れないよう、先に伏せる。
  const pieces = [redact(operation.content), ...decoded].flatMap(split)
  const whole =
    pieces.length === decoded.length + 1 && pieces.reduce((sum, text) => sum + text.length, 0) <= MAX_COMMAND
  // モデルの回答は項目の順序にも左右されるため、順序を変えたら評価し直す。
  const build = (command: string, texts: readonly string[], part?: string): Evidence => ({
    action: operation.action,
    command,
    decoded: texts,
    directory: redact(operation.directory),
    ...(userMessages === undefined
      ? {}
      : {
          userMessages: userMessages.map((item) =>
            typeof item === "string" ? redact(item) : { inReplyTo: redact(item.inReplyTo), reply: redact(item.reply) },
          ),
        }),
    ...(part === undefined ? {} : { part }),
  })
  if (whole) return [build(pieces[0] as string, decoded)]
  return pieces.map((command, index) => build(command, [], `${index + 1}/${pieces.length}`))
}
function split(text: string): string[] {
  if (text.length <= MAX_COMMAND) return [text]
  const result: string[] = []
  for (let at = 0; at < text.length; at += MAX_COMMAND - OVERLAP) {
    result.push(text.slice(at, at + MAX_COMMAND))
    if (at + MAX_COMMAND >= text.length) break
  }
  return result
}

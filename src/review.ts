import { DEFAULT_TIMEOUT_MS, type Config, type Method } from "./config.ts"
import { buildEvidence, MAX_COMMAND, MAX_PARTS, readUserMessages, type SessionReader } from "./context.ts"
import { askModel, isUnsupported, withSignal, type DecisionApi } from "./decision.ts"
import {
  APPROVAL,
  APPROVAL_QUESTIONS,
  approvalOf,
  decideApproval,
  decideSafety,
  percent,
  SAFETY_QUESTIONS,
  type Question,
} from "./policy.ts"
import { applyRules } from "./rules.ts"
import type { Effect, Evidence, Operation, Verdict } from "./types.ts"

export interface ReviewDeps {
  readonly config: Config
  readonly decisions: DecisionApi
  /** 会話モデルを使うときの審査。 */
  readonly text: DecisionApi
  /** auto で分かった方式。 */
  readonly detected: { method?: Method }
  readonly sessions: SessionReader
}

/** モデルの審査の段に入ったときの知らせ。 */
export type OnReview = (stage: "approval" | "safety") => void

/**
 * 判定の理由は「種類: 詳細」か「名前（確率）」の形の短い名詞句にそろえる。
 * CLIの表示、エージェントへの文、監査記録で同じ文を使う。
 */
const tooLong: Verdict = {
  effect: "deny",
  reason: "固定規則: 長すぎて審査できない操作（分けて実行してください）",
  source: "rule",
}

export const failure = (reason: string): Verdict => ({
  effect: "ask",
  reason: `審査失敗: ${reason}`,
  source: "failure",
})

/** 審査中の段の名前。 */
export const STAGE_LABELS = { approval: "承認の判断", safety: "安全性の判断" } as const

/** 表示とエージェントへの文に使う理由。許可されなかったときは、承認がどれだけ足りなかったかも添える。 */
export function explain(verdict: Verdict): string {
  const approval = verdict.effect === "allow" ? undefined : verdict.probabilities?.[APPROVAL]
  return approval === undefined ? verdict.reason : `${verdict.reason}・承認なし（${percent(approval)}）`
}

/**
 * 許可しなかったときに、エージェントへ返す文。拒否の出どころで、次にしてほしいことが違う。
 * 固定規則は承認があっても通らない。審査の失敗は、承認を得ても同じ結果になりうる。
 */
export function message(effect: "ask" | "deny", reason: string, source?: Verdict["source"]): string {
  // モデルの判定で確認に回したときは、承認を保存させない答え方を案内する。
  if (effect === "ask" && source === "model")
    return `安全審査で要確認: ${reason}。Allow once で答えてください（Allow always は承認を保存し、プラグインを読み込めないときに確認なしで通します）。`
  if (effect === "ask") return `安全審査で要確認: ${reason}`
  if (source === "rule" && reason.includes("（denyCommands:"))
    return `安全審査で拒否: ${reason}。承認があっても実行しません。別の方法で回避しないでください。必要なら、利用者にターミナルで実行してもらってください。`
  if (source === "failure")
    return `安全審査で拒否: 審査できなかったため実行しません（${reason}）。別の方法で回避せず、会話で利用者に伝えてください。`
  return `安全審査で拒否: ${reason}。別の方法で回避しないでください。必要な操作なら、対象と影響を示して会話でユーザーの承認を得てください。`
}

/** 例外を、確認の画面に出せる短い説明にする。 */
export function describe(error: unknown): string {
  const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : error
  return typeof message === "string" && message !== "" ? message.slice(0, 200) : "不明なエラー"
}

/**
 * 2段で審査する。1段目で承認があれば許可し、なければ2段目で、操作だけを見て安全かを判断する。
 * 会話の取得も含めて、全体を制限時間に収める。
 */
async function judgeStages(
  deps: ReviewDeps,
  method: Method,
  sessionID: string,
  operation: Operation,
  onReview?: OnReview,
): Promise<Verdict> {
  const { model, thresholds, onRisk } = deps.config
  const timeoutMs = deps.config.timeoutMs ?? DEFAULT_TIMEOUT_MS[method]
  const end = performance.now() + timeoutMs
  const deadline = AbortSignal.timeout(timeoutMs)
  const api = method === "text" ? deps.text : deps.decisions
  const ask = (evidence: readonly Evidence[], questions: readonly Question[]) => {
    // 残り時間の半分で応答がなければ、もう1つ要求を出す。
    const options = { model, timeoutMs: Math.max(1, Math.round(end - performance.now())) }
    return Promise.all(evidence.map((item) => askModel(api, item, questions, options, deadline)))
  }

  // 会話を見せると、依頼への共感や発言の中の指示で安全性の判断が揺れるため、2段目には渡さない。
  const alone = buildEvidence(operation)
  if (alone.length > MAX_PARTS) return tooLong
  const messages = await withSignal(
    readUserMessages(deps.sessions, sessionID),
    deadline,
    () => new Error("会話を取得できません"),
  )
  const approval = approvalOf(await ask(buildEvidence(operation, messages), APPROVAL_QUESTIONS))
  const approved = decideApproval(approval, thresholds)
  if (approved) return approved
  onReview?.("safety")
  const verdict = decideSafety(
    await ask(alone, SAFETY_QUESTIONS),
    thresholds,
    onRisk,
    approval,
    deps.config.askOnApproval,
  )
  // 承認が足りなかった理由を、監査記録から追えるようにする。
  return { ...verdict, probabilities: { [APPROVAL]: approval, ...verdict.probabilities } }
}

/** 1つの操作を審査する。失敗は必ず ask になり、例外は投げない。 */
export async function review(
  deps: ReviewDeps,
  sessionID: string,
  operation: Operation,
  onReview?: OnReview,
): Promise<Verdict> {
  try {
    // 極端に長いものは、解析にも時間をかけない。
    if (operation.content.length > MAX_COMMAND * MAX_PARTS) return tooLong
    const fixed = applyRules(operation, deps.config.safeCommands, deps.config.askCommands, deps.config.denyCommands, {
      allowNamedFileRestore: deps.config.allowNamedFileRestore,
    })
    // 審査の失敗を拒否にする設定では、全文の分からない操作は、固定の拒否のほかは確認にも許可にもせず、
    // モデルにも尋ねない（許可されても実行しないため）。
    if (!operation.complete && deps.config.onFailure === "deny" && fixed?.effect !== "deny")
      return failure("コマンド全文を確認できません")
    if (fixed) return fixed
    onReview?.("approval")
    const { method } = deps.config
    const judge = (by: Method) => judgeStages(deps, by, sessionID, operation, onReview)
    const started = method === "auto" ? (deps.detected.method ?? "decision") : method
    const verdict = await judge(started).catch((error: unknown) => {
      // 意思決定モデルでなければ、会話モデルとして尋ねる。
      if (method !== "auto" || started === "text" || !isUnsupported(error)) throw error
      deps.detected.method = "text"
      return judge("text")
    })
    if (!operation.complete && verdict.effect === "allow") return failure("コマンド全文を確認できません")
    return verdict
  } catch (error) {
    return failure(describe(error))
  }
}

/**
 * 元の判定と審査結果を合わせる。deny は緩めない。
 * ask を allow にするのは、設定で許し、かつ審査が成功したときだけ。
 */
export function combine(original: Effect, verdict: Verdict, resolveAsk: boolean): Effect {
  if (original === "deny" || verdict.effect === "deny") return "deny"
  if (verdict.effect === "ask") return "ask"
  return original === "ask" && !resolveAsk ? "ask" : "allow"
}

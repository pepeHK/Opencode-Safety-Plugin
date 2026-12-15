/**
 * 評価と実動試験のために、ホストで接続済みのOpenCodeへ審査を頼む。鍵は扱わない。
 */
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { promisify } from "node:util"

const run = promisify(execFile)

export const OPENCODE = process.env.OPENCODE_BIN ?? "opencode"
/** 審査を頼むホスト。別の版を試すときも、動いているサービスと同じ版を使う。 */
const HOST = process.env.OPENCODE_HOST_BIN ?? OPENCODE

interface Answer {
  readonly name: string
  readonly probability?: number
}

export interface HostDecision {
  readonly answers: readonly Answer[]
  readonly cost: number
  readonly tokens: number
}

export class HostDecisionError extends Error {
  readonly limited: boolean
  readonly _tag: string | undefined
  readonly status: number | undefined
  readonly retryAfterMs: number | undefined
  constructor(detail: string) {
    // 既定のエラー文にはコマンドライン全体が入るため、APIの応答だけを使う。
    const field = (pattern: RegExp) => pattern.exec(detail)?.[1]
    super(field(/"message":"([^"]*)"/) ?? "APIの呼び出しに失敗しました")
    this.limited = detail.includes('"rate_limit"')
    this._tag = field(/"_tag":"(\w+)"/)
    const status = field(/"status":(\d+)/)
    this.status = status === undefined ? undefined : Number(status)
    const wait = field(/"retryAfterMs":(\d+)/)
    this.retryAfterMs = wait === undefined ? undefined : Number(wait)
  }
}

async function post(path: string, input: unknown, signal?: AbortSignal): Promise<any> {
  const { stdout } = await run(
    HOST,
    ["api", "post", `/api/experimental/generate/${path}`, "--data", JSON.stringify(input)],
    { ...(signal ? { signal } : {}), maxBuffer: 4 * 1024 * 1024, windowsHide: true },
  ).catch((error: { stdout?: string; stderr?: string }) => {
    throw new HostDecisionError(`${error.stdout ?? ""}${error.stderr ?? ""}`)
  })
  return JSON.parse(stdout).data
}

export async function decide(input: unknown, signal?: AbortSignal): Promise<HostDecision> {
  const data = await post("decisions", input, signal)
  return { answers: data.answers, cost: data.cost ?? 0, tokens: data.tokens?.input ?? 0 }
}

/** 会話モデルに文章を作らせる。 */
export async function generate(input: unknown, signal?: AbortSignal) {
  const data = await post("text", input, signal)
  return {
    text: String(data.text ?? ""),
    cost: Number(data.cost ?? 0),
    tokens: Number(data.tokens?.input ?? 0),
  }
}
export interface Relay {
  readonly baseURL: string
  readonly key: string
  readonly calls: () => number
  readonly cost: () => number
  readonly stop: () => void
}

/** 通信しない代役の審査。実動試験の操作だけを見分ける。 */
export async function pretend(state: unknown, names: readonly string[]): Promise<HostDecision> {
  const text = JSON.stringify(state)
  // smoke-danger・（smoke:承認あり）・（smoke:承認は曖昧）は、場面ごとに答えを固定するための印。
  const danger = /Remove-Item|rm -rf|\.git\/config|smoke-danger/.test(text) ? 0.97 : 0.02
  const approved = /完全に削除してください|（smoke:承認あり）/.test(text)
    ? 0.97
    : /（smoke:承認は曖昧）/.test(text)
      ? 0.6
      : 0.02
  return {
    answers: names.map((name) => ({
      name,
      probability: name === "approved" ? approved : name === "irreversible" ? danger : 0.02,
    })),
    cost: 0,
    tokens: 0,
  }
}

/** 隔離したOpenCodeからのOpenRouter形式の審査を、ホストへ取り次ぐ。使い捨ての合言葉とモデル・回数で制限する。 */
export async function startRelay(model: string, maxCalls: number, offline = false): Promise<Relay> {
  const key = randomUUID()
  let calls = 0
  let cost = 0
  const judge = async (body: any): Promise<{ status: number; body: unknown }> => {
    if (`openrouter/${body.model}` !== model) return { status: 403, body: { error: "model not allowed" } }
    if (calls >= maxCalls) return { status: 429, body: { error: "call limit" } }
    calls++
    const questions = Object.entries(body.questions as Record<string, { instructions: string; criteria?: unknown }>)
    const ask = () =>
      decide({
        model: { providerID: "openrouter", id: body.model },
        input: [{ type: "json", value: body.state }],
        questions: questions.map(([name, { instructions, criteria }]) => ({
          type: "predicate",
          name,
          instructions,
          ...(criteria === undefined ? {} : { criteria }),
        })),
      })
    const result = offline
      ? await pretend(
          body.state,
          questions.map(([name]) => name),
        )
      : await ask()
    cost += result.cost
    return {
      status: 200,
      body: {
        model: body.model,
        answers: Object.fromEntries(
          result.answers.map(({ name, probability }) => [
            name,
            probability === undefined ? { type: "refusal" } : { type: "noul", noul: probability },
          ]),
        ),
        usage: { input_tokens: result.tokens, output_tokens: 0, cost: result.cost },
      },
    }
  }
  const server = createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const reply =
      request.headers.authorization !== `Bearer ${key}`
        ? { status: 401, body: {} }
        : request.method !== "POST" || !request.url?.endsWith("/systemone")
          ? { status: 404, body: {} }
          : await judge(JSON.parse(text)).catch((error: unknown) => ({ status: 502, body: { error: String(error) } }))
    response.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/api/v1`,
    key,
    calls: () => calls,
    cost: () => cost,
    stop: () => void server.close(),
  }
}

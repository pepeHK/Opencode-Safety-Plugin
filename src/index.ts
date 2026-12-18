import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { AlwaysWatcher } from "./always.ts"
import { Audit, auditPath } from "./audit.ts"
import { ShellCalls } from "./calls.ts"
import { DEFAULT_ACTIONS, matchesAction, parseAgents, parseConfig } from "./config.ts"
import type { DecisionApi } from "./decision.ts"
import { redact } from "./redact.ts"
import { registerSessionTools, type SessionInfoLike } from "./session-tools.ts"
import { combine, describe, explain, failure, message, review, STAGE_LABELS, type ReviewDeps } from "./review.ts"
import { isProtectedPath } from "./safe/sensitive.ts"
import { oneLine, STATUS_RPC, type Status } from "./status.ts"
import { textDecisions } from "./text.ts"
import type { Verdict } from "./types.ts"

/** 終了時に、実行中の審査と記録を待つ上限。 */
const CLEANUP_MS = 10_000
/** 表示に使う分だけ読む。 */
const DISPLAY_SOURCE = 20_000
const KEPT_ASK = "権限設定で確認が必要な操作（resolveAsk が false）"

/**
 * 無くても審査を続けられる機能を登録する。OpenCodeの版の違いで使えなくても、読込は失敗させない
 * （読込に失敗すると無審査になるため）。
 */
async function optional<T>(name: string, register: () => Promise<T>): Promise<T | undefined> {
  try {
    return await register()
  } catch (error) {
    console.error(`[opencode-safety-plugin] ${name} を使えません: ${describe(error)}`)
    return undefined
  }
}

/** 実行時の依存を無くすため、Plugin.define（値をそのまま返すだけ）は使わない。 */
const plugin: Plugin.Plugin = {
  id: "opencode-safety-plugin",
  async setup(ctx) {
    const parsed = parseConfig(ctx.options)
    const actions = parsed.ok ? parsed.config.actions : DEFAULT_ACTIONS
    const agents = parsed.ok ? parsed.config.agents : parseAgents(ctx.options)
    const isTarget = (event: { action: string; resources?: readonly string[]; agent?: string }) =>
      // 一覧にないエージェント（分からないときも）の操作は、OpenCodeの判定のままにする。
      (agents === undefined || (typeof event.agent === "string" && agents.includes(event.agent))) &&
      matchesAction(actions, event.action) &&
      // 通常の編集は審査しない。
      (event.action !== "edit" || (event.resources ?? []).some(isProtectedPath))

    if (!parsed.ok) {
      // 読込を失敗させると無審査になるため、対象の操作をすべて人の確認へ回す。
      console.error(`[opencode-safety-plugin] ${parsed.error}`)
      // 設定を読めないので、onFailure と mode だけを直接読む。観察モードでは、これまでどおり確認にする。
      const raw = (ctx.options ?? {}) as Record<string, unknown>
      const onFailure = raw.onFailure === "deny" && raw.mode !== "observe" ? "deny" : "ask"
      await ctx.permission.hook("evaluate", (event) => {
        if (event.effect === "deny" || !isTarget(event)) return
        event.effect = onFailure
        event.message = message(onFailure, failure(`設定の誤り（${parsed.error}）`).reason, "failure")
      })
      return
    }

    const { config } = parsed
    const model = String(ctx.options.model)
    const calls = new ShellCalls()
    const pending = new Set<Promise<unknown>>()
    const track = (promise: Promise<unknown>) => {
      const settled = promise.catch(() => {}).finally(() => pending.delete(settled))
      pending.add(settled)
    }
    const audit = config.audit ? new Audit(auditPath(), config.auditCommands) : undefined
    const deps: ReviewDeps = {
      config,
      detected: {},
      decisions: (async (input, options) => {
        const generate = ctx.experimental.generate
        // 意思決定APIの無い版では、会話モデルとして尋ねる。
        if (typeof generate.decisions !== "function")
          throw Object.assign(new Error("意思決定APIがありません"), { _tag: "UnsupportedModelError" })
        return generate.decisions(input as Parameters<typeof generate.decisions>[0], options)
      }) as DecisionApi,
      text: textDecisions(async (input, options) => {
        const generate = (ctx.experimental as Partial<typeof ctx.experimental> | undefined)?.generate ?? ctx.generate
        return generate.text(input as Parameters<typeof generate.text>[0], options)
      }),
      sessions: {
        get: async (sessionID) => ctx.session.get({ sessionID }),
        messages: async (sessionID) => ctx.session.context({ sessionID }),
      },
    }

    // 画面への通知。使えない版や失敗でも、審査には影響させない。
    let channel: Awaited<ReturnType<typeof openChannel>> | undefined
    const openChannel = async () => ctx.rpc.register(STATUS_RPC, {})
    const notify = (status: Status) => {
      if (!channel) return
      try {
        void Promise.resolve(channel.events.emit("changed", { ...status })).catch(() => {})
      } catch {
        // 表示だけの失敗。
      }
    }

    const evaluate = async (event: Parameters<Parameters<typeof ctx.permission.hook<"evaluate">>[1]>[0]) => {
      const original = event.effect
      const operation = calls.resolve(event, ctx.location?.directory ?? "")
      const run = async () => {
        const start = performance.now()
        const base = {
          id: randomUUID(),
          sessionID: event.sessionID,
          action: operation.action,
          command: channel ? oneLine(redact(operation.content.slice(0, DISPLAY_SOURCE))) : "",
          mode: config.mode,
        }
        const reviewed = await review(deps, event.sessionID, operation, (stage) =>
          notify({
            ...base,
            state: "reviewing",
            reason: STAGE_LABELS[stage],
            source: "",
            elapsedMs: Math.round(performance.now() - start),
          }),
        )
        // 審査の失敗を拒否にする設定。失敗の理由はそのまま残す。
        const verdict: Verdict =
          reviewed.source === "failure" && config.onFailure === "deny" ? { ...reviewed, effect: "deny" } : reviewed
        const elapsedMs = Math.round(performance.now() - start)
        const effect = config.mode === "observe" ? verdict.effect : combine(original, verdict, config.resolveAsk)
        // 審査では許可でも、権限設定の ask が残るときは、その旨を理由にする。
        const reason = effect !== "allow" && verdict.effect === "allow" ? KEPT_ASK : explain(verdict)
        notify({ ...base, state: effect, reason: oneLine(reason), source: verdict.source, elapsedMs })
        if (audit)
          track(
            Promise.resolve().then(() =>
              audit.write({ operation, verdict, mode: config.mode, model, original, elapsedMs }),
            ),
          )
        return { effect, reason, source: verdict.source, reviewed: verdict.effect }
      }
      if (config.mode === "observe") {
        track(run())
        return
      }
      const { effect, reason, source, reviewed } = await run()
      event.effect = effect
      // 権限設定の ask が残っただけのとき（審査は許可）は、審査の判定による確認として案内しない。
      if (effect !== "allow")
        event.message = message(effect, reason, effect === "deny" || reviewed === "ask" ? source : undefined)
    }

    // 審査の入口を最初に登録する。これだけは、使えなければ読込を失敗させる。
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect === "deny" || !isTarget(event)) return
      try {
        await evaluate(event)
      } catch (error) {
        // 想定外の失敗でも、無審査で通さない。
        if (config.mode === "observe") return
        event.effect = config.onFailure
        event.message = message(config.onFailure, failure(describe(error)).reason, "failure")
      }
    })
    // 全文の控え。使えなければ全文不明として、人の確認に回る。
    await optional("tool.execute.before", () =>
      ctx.tool.hook("execute.before", (event) => {
        if (event.tool === "shell") calls.start(event.sessionID, event.id, event.input)
      }),
    )
    await optional("tool.execute.after", () =>
      ctx.tool.hook("execute.after", (event) => {
        if (event.tool === "shell") calls.finish(event.sessionID, event.id)
      }),
    )
    await optional("shell.create.before", () => ctx.shell.hook("create.before", (event) => calls.useShell(event.shell)))
    channel = await optional("rpc", openChannel)

    // セッションまわりの道具。審査には関わらないので、登録できなくても読込は失敗させない。
    if (config.sessionTools)
      await optional("tool.transform", () =>
        registerSessionTools(
          (ctx.tool as unknown as { transform: Parameters<typeof registerSessionTools>[0] }).transform,
          {
            getSession: async (sessionID) => ctx.session.get({ sessionID }) as Promise<SessionInfoLike>,
            messages: async (sessionID) => ctx.session.context({ sessionID }) as Promise<readonly unknown[]>,
          },
        ),
      )

    // 確認の画面の「Allow always」の返事を記録する。購読できない版では何もしない。
    const watching = new AbortController()
    let watched: Promise<unknown> = Promise.resolve()
    if (audit)
      await optional("event", async () => {
        const subscribe = (ctx as { event?: { subscribe?: unknown } }).event?.subscribe
        if (typeof subscribe !== "function") throw new Error("event.subscribe がありません")
        const stream = subscribe({
          types: ["permission.asked", "permission.replied"],
          signal: watching.signal,
        }) as AsyncIterable<unknown>
        const watcher = new AlwaysWatcher(config.auditCommands)
        watched = (async () => {
          for await (const item of stream) {
            const note = watcher.handle(item)
            if (!note) continue
            console.error(
              `[opencode-safety-plugin] 確認の要求に always の返事がありました（本人の Allow always か、保存した承認による自動の解決。${String(note.action ?? "不明")}: 保存の候補 ${JSON.stringify(note.requestSave ?? "不明")}）。保存された承認は、プラグインを読み込めないときに確認なしで通ります。`,
            )
            track(audit.note(note))
          }
        })().catch((error: unknown) => {
          // 終了時の中止のほかは、記録が止まったことを知らせる。審査には影響させない。
          if (!watching.signal.aborted)
            console.error(`[opencode-safety-plugin] Allow always の記録を続けられません: ${describe(error)}`)
        })
      })

    // 終了前に、実行中の審査（観察モード）と記録の書き込みを待つ。
    return async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<"limit">((resolve) => {
        timer = setTimeout(() => resolve("limit"), CLEANUP_MS)
      })
      // 購読を止め、届いていた分を記録し終えるまで待つ。
      watching.abort()
      await Promise.race([watched, limit])
      while (pending.size > 0) if ((await Promise.race([Promise.all([...pending]), limit])) === "limit") break
      clearTimeout(timer)
    }
  },
}

export default plugin

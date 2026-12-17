import assert from "node:assert/strict"
import test from "node:test"
import { MAX_TOTAL, MAX_TURN, mentionedSessions, readSession, type SessionToolDeps } from "../src/session-tools.ts"

const CALLER = "ses_caller0000000000000000"
const TARGET = "ses_target0000000000000000"
const OTHER = "ses_other00000000000000000"
const CHILD = "ses_child00000000000000000"

/** 呼んだセッションの会話：利用者の発言 → 道具を呼んだアシスタントの記録（msg_call）。 */
function callerMessages(said: string, extra: { before?: unknown[]; between?: unknown[]; after?: unknown[] } = {}) {
  return [
    ...(extra.before ?? []),
    { type: "user", id: "msg_user", text: said },
    ...(extra.between ?? []),
    { type: "assistant", id: "msg_call", content: [{ type: "tool", name: "execute" }] },
    ...(extra.after ?? []),
  ]
}

const TARGET_MESSAGES = [
  { type: "user", id: "m1", text: "対象の最初の発言<system-reminder>通知</system-reminder>" },
  {
    type: "assistant",
    id: "m2",
    content: [
      { type: "reasoning", text: "推論は返さない" },
      { type: "text", text: "対象のアシスタントの文" },
      { type: "tool", name: "shell", state: { input: { command: "ツールの入力は返さない" } } },
    ],
  },
  { type: "synthetic", id: "m3", text: "自動の投稿は返さない" },
  { type: "user", id: "m4", text: "対象の2つ目の発言" },
]

function deps(said: string, options: Partial<Record<string, unknown>> = {}): SessionToolDeps & { fetched: string[] } {
  const fetched: string[] = []
  const sessions: Record<string, unknown> = {
    [CALLER]: { title: "呼んだ", projectID: "p1" },
    [TARGET]: { title: "対象の題名", projectID: "p1" },
    [OTHER]: { title: "別のプロジェクト", projectID: "p2" },
    [CHILD]: { title: "子", projectID: "p1", parentID: CALLER },
    ...(options.sessions as Record<string, unknown> | undefined),
  }
  return {
    fetched,
    getSession: async (id) => {
      if (!(id in sessions)) throw new Error("not found")
      return sessions[id] as any
    },
    messages: async (id) => {
      fetched.push(id)
      if (id === CALLER || id === CHILD) return (options.own as unknown[] | undefined) ?? callerMessages(said)
      return (options.target as unknown[] | undefined) ?? TARGET_MESSAGES
    },
  }
}

const call = { sessionID: CALLER, messageID: "msg_call" }

test("session_read: 呼んだターンの発言で @ 指定されたら、利用者の発言とアシスタントの文章だけを順に返す", async () => {
  for (const said of [`@${TARGET} を読んで`, `@session:${TARGET} を読んで`, `前のセッション（@${TARGET}）の続き`]) {
    const out = await readSession(deps(said), { sessionID: TARGET }, call)
    assert.equal(out.ok, true, said)
    if (!out.ok) continue
    assert.equal(out.title, "対象の題名")
    assert.deepEqual(out.turns, [
      { role: "user", text: "対象の最初の発言<OMITTED>" },
      { role: "assistant", text: "対象のアシスタントの文" },
      { role: "user", text: "対象の2つ目の発言" },
    ])
    assert.equal(out.total, 3)
    assert.equal(out.returned, 3)
    assert.equal(out.compacted, false)
    assert.doesNotMatch(JSON.stringify(out), /推論|ツールの入力|自動の投稿|通知/)
  }
  // last が効く。
  const tail = await readSession(deps(`@${TARGET}`), { sessionID: TARGET, last: 1 }, call)
  assert.ok(tail.ok)
  assert.deepEqual(tail.turns, [{ role: "user", text: "対象の2つ目の発言" }])
  assert.equal(tail.total, 3)
  assert.equal(tail.returned, 1)
  // 呼んだターンの発言とアシスタントの記録の間に、ほかのアシスタントの記録（前の手順）があってもよい。
  const steps = deps("", { own: callerMessages(`@${TARGET}`, { between: [{ type: "assistant", id: "msg_step", content: [] }] }) })
  assert.equal((await readSession(steps, { sessionID: TARGET }, call)).ok, true)
})

test("session_read: 許可の条件を満たさなければ、対象の本文も題名も取らずに断る", async () => {
  const cases: [string, SessionToolDeps & { fetched: string[] }, Record<string, unknown>, Record<string, unknown>?][] = [
    ["発言にない", deps("前のセッションを読んで"), { sessionID: TARGET }],
    ["古い発言にだけある", deps("", { own: callerMessages("続けて", { before: [{ type: "user", id: "old", text: `@${TARGET}` }] }) }), { sessionID: TARGET }],
    ["後から届いた発言にだけある", deps("", { own: callerMessages("続けて", { after: [{ type: "user", id: "late", text: `@${TARGET}` }] }) }), { sessionID: TARGET }],
    [
      "アシスタントの文にだけある",
      deps("", { own: callerMessages("お願いします", { before: [{ type: "assistant", id: "a0", content: [{ type: "text", text: `@${TARGET}` }] }] }) }),
      { sessionID: TARGET },
    ],
    [
      "質問への回答（ツールの記録）にだけある",
      deps("", {
        own: [
          { type: "user", id: "msg_user", text: "進めて" },
          { type: "assistant", id: "q", content: [{ type: "tool", name: "question", state: { metadata: { answers: [[`@${TARGET}`]] } } }] },
          { type: "assistant", id: "msg_call", content: [] },
        ],
      }),
      { sessionID: TARGET },
    ],
    ["貼り付けの中にだけある", deps(`<pasted_content id="x">@${TARGET}</pasted_content> これを見て`), { sessionID: TARGET }],
    ["通知の中にだけある", deps(`<system-reminder>@${TARGET}</system-reminder>`), { sessionID: TARGET }],
    ["自動の投稿が起こしたターン", deps("", { own: callerMessages(`@${TARGET}`, { between: [{ type: "synthetic", id: "s", text: "自動" }] }) }), { sessionID: TARGET }],
    ["圧縮をまたぐ", deps("", { own: callerMessages(`@${TARGET}`, { between: [{ type: "compaction", id: "c" }] }) }), { sessionID: TARGET }],
    [
      "終わったターンにだけある（間に新しい利用者の発言がない）",
      deps("", {
        own: [
          { type: "user", id: "msg_user", text: `@${TARGET} を読んで` },
          { type: "assistant", id: "a1", content: [{ type: "text", text: "読みました" }] },
          { type: "idle", id: "i1" },
          { type: "assistant", id: "msg_call", content: [] },
        ],
      }),
      { sessionID: TARGET },
    ],
    [
      "起点がアシスタントの記録でない",
      deps("", { own: [{ type: "user", id: "msg_call", text: `@${TARGET}` }] }),
      { sessionID: TARGET },
    ],
    ["URL の中にだけある", deps(`https://example.com/(@${TARGET})/x を見て`), { sessionID: TARGET }],
    ["メールの中にだけある", deps(`a.b@${TARGET}.example.com に送った`), { sessionID: TARGET }],
    ["全角の＠", deps(`＠${TARGET} を読んで`), { sessionID: TARGET }],
    ["ID の後ろに . と文字が続く", deps(`@${TARGET}.md を読んで`), { sessionID: TARGET }],
    ["IDの一部だけが一致", deps(`@${TARGET}x を読んで`), { sessionID: TARGET }],
    ["前に区切りがない", deps(`a@${TARGET}`), { sessionID: TARGET }],
    ["@ がない", deps(`${TARGET} を読んで`), { sessionID: TARGET }],
    ["2回以上ある", deps(`@${TARGET} と @${TARGET}`), { sessionID: TARGET }],
    ["IDの形が正しくない", deps("@ses_x"), { sessionID: "ses_x" }],
    ["IDが文字列でない", deps(`@${TARGET}`), { sessionID: 1 }],
    ["last が範囲の外", deps(`@${TARGET}`), { sessionID: TARGET, last: 0 }],
    ["対象がない", deps("@ses_missing000000000000000"), { sessionID: "ses_missing000000000000000" }],
    ["別のプロジェクト", deps(`@${OTHER}`), { sessionID: OTHER }],
    [
      "projectID が global",
      deps(`@${TARGET}`, { sessions: { [TARGET]: { title: "t", projectID: "global" }, [CALLER]: { projectID: "global" } } }),
      { sessionID: TARGET },
    ],
    ["projectID が空", deps(`@${TARGET}`, { sessions: { [TARGET]: { title: "t", projectID: "" } } }), { sessionID: TARGET }],
    ["projectID が取れない", deps(`@${TARGET}`, { sessions: { [TARGET]: { title: "t" } } }), { sessionID: TARGET }],
    ["呼んだターンが分からない", deps(`@${TARGET}`), { sessionID: TARGET }, { sessionID: CALLER, messageID: "msg_unknown" }],
    ["messageID がない", deps(`@${TARGET}`), { sessionID: TARGET }, { sessionID: CALLER }],
    ["子のセッションから", deps(`@${TARGET}`), { sessionID: TARGET }, { sessionID: CHILD, messageID: "msg_call" }],
    ["自動実行から", deps(`@${TARGET}`), { sessionID: TARGET }, { ...call, automation: { id: "auto" } }],
  ]
  for (const [name, d, input, context] of cases) {
    const out = await readSession(d, input, (context ?? call) as any)
    assert.equal(out.ok, false, name)
    if (out.ok) continue
    assert.match(out.advice, /本人に/, name)
    assert.doesNotMatch(JSON.stringify(out), /対象の|別のプロジェクト"|題名/, name)
    assert.ok(!d.fetched.some((id) => id !== CALLER && id !== CHILD), `${name}: 対象の会話を取った`)
  }
})

test("session_read: 伏せてから切り詰め、上限を超えると古い方から省いたことを示す", async () => {
  const secret = "ghp_" + "a".repeat(36)
  const long = `${"あ".repeat(MAX_TURN - 10)} ${secret} 後ろ`
  const out = await readSession(deps(`@${TARGET}`, { target: [{ type: "user", id: "l", text: long }] }), { sessionID: TARGET }, call)
  assert.ok(out.ok)
  assert.equal(out.truncated, 1)
  assert.equal(out.turns[0]?.truncated, true)
  // 省略の表示を含めて、1件の上限に収まる。
  assert.ok((out.turns[0]?.text.length ?? 0) <= MAX_TURN)
  const huge = await readSession(deps(`@${TARGET}`, { target: [{ type: "user", id: "h", text: "う".repeat(5_000_000) }] }), { sessionID: TARGET }, call)
  assert.ok(huge.ok)
  assert.ok((huge.turns[0]?.text.length ?? 0) <= MAX_TURN)
  // 切り詰めの前に伏せたので、秘密の値の先頭が残らない。
  assert.doesNotMatch(out.turns[0]?.text ?? "", /ghp_a/)
  assert.match(out.turns[0]?.text ?? "", /字を省略/)

  const many = Array.from({ length: 20 }, (_, i) => ({ type: "user", id: `u${i}`, text: `${i}:${"い".repeat(MAX_TURN - 10)}` }))
  const big = await readSession(deps(`@${TARGET}`, { target: many }), { sessionID: TARGET, last: 200 }, call)
  assert.ok(big.ok)
  assert.equal(big.total, 20)
  assert.ok(big.returned < 20)
  assert.ok(big.turns.reduce((sum, turn) => sum + turn.text.length, 0) <= MAX_TOTAL)
  assert.match(big.turns.at(-1)?.text ?? "", /^19:/)

  const compacted = await readSession(
    deps(`@${TARGET}`, { target: [{ type: "compaction", id: "c", status: "completed", summary: "要約は返さない" }, ...TARGET_MESSAGES] }),
    { sessionID: TARGET },
    call,
  )
  assert.ok(compacted.ok)
  assert.equal(compacted.compacted, true)
  assert.doesNotMatch(JSON.stringify(compacted), /要約は返さない/)
  // 圧縮の前後の発言が API から返れば、どちらも返し、compacted で圧縮があったことを示す。
  const middle = await readSession(
    deps(`@${TARGET}`, {
      target: [
        { type: "user", id: "b", text: "圧縮の前の発言" },
        { type: "compaction", id: "c", status: "completed", summary: "要約は返さない" },
        { type: "user", id: "a", text: "圧縮の後の発言" },
      ],
    }),
    { sessionID: TARGET },
    call,
  )
  assert.ok(middle.ok)
  assert.equal(middle.compacted, true)
  assert.deepEqual(middle.turns.map((turn) => turn.text), ["圧縮の前の発言", "圧縮の後の発言"])
  // 失敗した圧縮では、前の発言は消えていない。
  const failed = await readSession(
    deps(`@${TARGET}`, { target: [...TARGET_MESSAGES, { type: "compaction", id: "c", status: "failed" }] }),
    { sessionID: TARGET },
    call,
  )
  assert.ok(failed.ok)
  assert.equal(failed.compacted, false)
})

test("session_read: @ の指定の取り出し", () => {
  assert.deepEqual(mentionedSessions(`@${TARGET} と @session:${OTHER}。`), [TARGET, OTHER])
  assert.deepEqual(mentionedSessions(`メール a@${TARGET}`), [])
  assert.deepEqual(mentionedSessions(`「@${TARGET}」`), [TARGET])
  assert.deepEqual(mentionedSessions(`（@${TARGET}）の続き`), [TARGET])
  assert.deepEqual(mentionedSessions(`読んで: @${TARGET}.`), [TARGET])
  assert.deepEqual(mentionedSessions(`@${TARGET}, @${OTHER}\n`), [TARGET, OTHER])
  assert.deepEqual(mentionedSessions(`@${TARGET}.md`), [])
  assert.deepEqual(mentionedSessions(`https://example.com/@${TARGET} と http://x.test/?q=(@${OTHER})`), [])
  assert.deepEqual(mentionedSessions(`＠${TARGET}`), [])
  assert.deepEqual(mentionedSessions(`HTTPS://EXAMPLE.COM/(@${TARGET})`), [])
  // メールを除いても、元の発言で @ の前に区切りがなければ指定とみなさない。
  assert.deepEqual(mentionedSessions(`x@y.com@${TARGET}`), [])
  assert.deepEqual(mentionedSessions(`a@b.co (@${TARGET})`), [TARGET])
  // 長い英数字の列でも、探索が二乗にならない。
  const started = performance.now()
  mentionedSessions(`${"a".repeat(200_000)} ${"b1".repeat(100_000)}@x`)
  assert.ok(performance.now() - started < 2000)
})

test("session_read: 照合から取得までの間にプロジェクトが変われば返さない。題名も伏せる", async () => {
  const d = deps(`@${TARGET}`)
  let moved = false
  const moving: SessionToolDeps = {
    getSession: async (id) => (id === TARGET && moved ? { title: "t", projectID: "p2" } : d.getSession(id)),
    messages: async (id) => {
      const out = await d.messages(id)
      if (id === TARGET) moved = true
      return out
    },
  }
  const out = await readSession(moving, { sessionID: TARGET }, call)
  assert.equal(out.ok, false)
  assert.doesNotMatch(JSON.stringify(out), /対象の/)

  const secret = "ghp_" + "b".repeat(36)
  const titled = await readSession(deps(`@${TARGET}`, { sessions: { [TARGET]: { title: `題 ${secret}`, projectID: "p1" } } }), { sessionID: TARGET }, call)
  assert.ok(titled.ok)
  assert.doesNotMatch(JSON.stringify(titled), /ghp_b/)
})

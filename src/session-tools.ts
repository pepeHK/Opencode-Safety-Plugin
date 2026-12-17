/**
 * セッションまわりの道具。シェルを使わずに、呼んだセッション自身のIDを返す（ai-workflow-harness の案件で、
 * 案件メモにセッションIDを書くため）。審査の判定には関わらない。設定 `sessionTools: true` のときだけ登録する。
 */

/** Code Mode の名前空間。`tools.harness.session_current` のように呼ぶ。 */
export const SESSION_TOOLS_NAMESPACE = "harness"

export interface SessionCurrentOutput {
  readonly sessionID: string
  readonly title: string | null
  readonly codemode: boolean
}

interface CallContext {
  readonly sessionID: string
  readonly codemode?: boolean
}

type GetSession = (sessionID: string) => Promise<{ readonly title?: unknown } | undefined>

/** 呼んだセッションのIDと題名を返す道具。セッションは変えない。 */
export function sessionCurrentTool(getSession: GetSession) {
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

interface ToolEditorLike {
  namespace(namespace: { readonly name: string; readonly description: string }): void
  add(tool: unknown): void
}

/** 道具を登録する。登録に失敗しても、審査には影響させない（呼ぶ側で例外を受ける）。 */
export async function registerSessionTools(
  transform: (callback: (editor: ToolEditorLike) => void) => Promise<unknown>,
  getSession: GetSession,
): Promise<void> {
  await transform((editor) => {
    editor.namespace({
      name: SESSION_TOOLS_NAMESPACE,
      description: "Read-only helpers for the ai-workflow-harness (session ID).",
    })
    editor.add(sessionCurrentTool(getSession))
  })
}

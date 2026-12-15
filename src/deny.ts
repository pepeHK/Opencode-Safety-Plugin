/**
 * denyCommands の照合。一致したシェルのコマンドは、モデルを通さずに拒否する。
 * askCommands（src/ask.ts）とは逆に、関係のないコマンドを止めないことを優先する。
 * 引用符の中の文やコミットメッセージ、ブランチ名に同じ文字があっても一致させないため、
 * コマンド全文ではなくOpenCodeが分けたコマンドごとの文字列を、引数ごとに照合する。
 */
import { canonicalizeWords, globMatch, innerScripts, programName, splitWords, type Dialect } from "./ask.ts"
import { parsePosix } from "./safe/parse.ts"

/** 入れ子のシェルをたどる深さの上限。 */
const MAX_DEPTH = 4

/** リダイレクトの記号だけの引数（宛先は次の引数）。 */
const REDIRECT_ONLY = /^(?:\d+|&)?(?:>>|>\||>&|<&|<>|>|<)$/
/** 宛先を続けて書いたリダイレクト。 */
const REDIRECT_JOINED = /^(?:\d+|&)?(?:>>|>\||>&|<&|<>|>|<)./
/** heredoc と here-string の記号。 */
const HEREDOC = /^<<-?/
const HERESTRING = /^<<</

/** 一致した規則。 */
export interface DenyMatch {
  readonly rule: string
  readonly command: string
}

/** 引用符の外にある最初の `<<` の位置。なければ -1。 */
function heredocStart(text: string): number {
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (char === "\\" && quote === '"') i++
      else if (char === quote) quote = undefined
    } else if (char === "\\") i++
    else if (char === "'" || char === '"') quote = char
    else if (char === "<" && text[i + 1] === "<" && text[i + 2] !== "<") return i
  }
  return -1
}

/** 行の継続を外し、heredoc の本文（記号のある行より後ろ）を取り除く。 */
function commandLine(text: string): string {
  const joined = text.replace(/\\\r?\n/g, " ")
  const start = heredocStart(joined)
  if (start < 0) return joined
  const end = joined.indexOf("\n", start)
  return end < 0 ? joined : joined.slice(0, end)
}

/** リダイレクトとその宛先、heredoc の記号と区切りの語を除く。 */
function withoutRedirects(words: readonly string[]): string[] {
  const kept: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? ""
    if (HERESTRING.test(word)) {
      if (word.length <= 3) i++
    } else if (HEREDOC.test(word)) {
      if (word.replace(HEREDOC, "") === "") i++
    } else if (REDIRECT_ONLY.test(word)) i++
    else if (!REDIRECT_JOINED.test(word)) kept.push(word)
  }
  return kept
}

/** `command -v` と `command -V` は、実行ファイルの場所を調べるだけで、続く名前を実行しない。 */
function isLookup(words: readonly string[]): boolean {
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++
  if (programName(words[i] ?? "") !== "command") return false
  for (let j = i + 1; j < words.length && (words[j] ?? "").startsWith("-"); j++)
    if (/^-[A-Za-z]*[vV]/.test(words[j] ?? "")) return true
  return false
}

/** 照合する引数の並び。調べるだけのコマンドは空にする。 */
function argumentsOf(words: readonly string[], dialect: Dialect): string[] {
  const plain = withoutRedirects(words)
  if (isLookup(plain)) return []
  return canonicalizeWords(plain, dialect)
}

/**
 * 規則の語1つを引数1つと照合する。`*` だけの語は0個以上の引数に一致する。
 * `-` で始まる語（`--` を除く）は、最初の `--` より前の引数とだけ照合する。
 */
export function matchesRule(rule: string, args: readonly string[]): boolean {
  const pattern = rule.trim().split(/\s+/)
  const end = args.indexOf("--")
  const optionEnd = end < 0 ? args.length : end
  const memo = new Map<number, boolean>()
  const match = (p: number, a: number): boolean => {
    const key = p * (args.length + 1) + a
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result: boolean
    if (p === pattern.length) result = a === args.length
    else {
      const word = pattern[p] as string
      if (word === "*") result = match(p + 1, a) || (a < args.length && match(p, a + 1))
      else {
        const option = word.startsWith("-") && word !== "--"
        result =
          a < args.length &&
          (!option || a < optionEnd) &&
          globMatch(args[a] as string, word) &&
          match(p + 1, a + 1)
      }
    }
    memo.set(key, result)
    return result
  }
  return match(0, 0)
}

/** 規則を書いた順に当て、最後に一致したもので決める。`!` で始まる規則は除外。 */
function decide(rules: readonly string[], args: readonly string[]): string | undefined {
  let hit: string | undefined
  for (const raw of rules) {
    const except = raw.startsWith("!")
    const rule = except ? raw.slice(1) : raw
    if (matchesRule(rule, args)) hit = except ? undefined : raw
  }
  return hit
}

/** 照合する単位。各断片と、`sh -c` の中身・`eval` の引数を解析できたときの各コマンド。 */
function units(source: string, dialect: Dialect, depth: number): string[][] {
  const words = splitWords(commandLine(source), dialect)
  const args = argumentsOf(words, dialect)
  if (args.length === 0) return []
  const found = [args]
  if (depth >= MAX_DEPTH || dialect !== "posix") return found
  for (const script of innerScripts(args)) {
    const commands = parsePosix(script)
    if (!commands) continue
    for (const tokens of commands) {
      const inner = tokens.map(({ value }) => value)
      found.push(...units(inner.map(quote).join(" "), dialect, depth + 1))
    }
  }
  return found
}

/** parsePosix が分けた引数を、境界を保ったまま splitWords に戻す。 */
const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

/** OpenCodeが分けた断片のどれかが規則に一致すれば、その規則を返す。 */
export function deniedCommand(
  denyCommands: readonly string[],
  content: string,
  segments: readonly string[],
  dialect: Dialect = "posix",
): DenyMatch | undefined {
  if (denyCommands.length === 0) return undefined
  const sources = segments.length > 0 ? segments : [content]
  for (const source of sources)
    for (const args of units(source, dialect, 0)) {
      const rule = decide(denyCommands, args)
      if (rule !== undefined) return { rule, command: args.join(" ") }
    }
  return undefined
}

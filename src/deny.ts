/**
 * denyCommands の照合。一致したシェルのコマンドは、モデルを通さずに拒否する。
 * askCommands（src/ask.ts）とは逆に、関係のないコマンドを止めないことを優先する。
 * 引用符の中の文やコミットメッセージ、ブランチ名に同じ文字があっても一致させないため、
 * コマンド全文ではなくOpenCodeが分けたコマンドごとの文字列を、引数ごとに照合する。
 */
import { canonicalizeWords, globMatch, innerScripts, type Dialect } from "./ask.ts"
import { parsePosix } from "./safe/parse.ts"

/** 入れ子のシェルをたどる深さの上限。 */
const MAX_DEPTH = 4

/** 引数。引用符で始まるものは、オプションとして扱わない（説明文などの値のため）。 */
interface Word {
  readonly value: string
  readonly quoted: boolean
}

/** 一致した規則。 */
export interface DenyMatch {
  readonly rule: string
  readonly command: string
}

/** 引用符の外のリダイレクトの記号。長いものから試す。 */
const REDIRECTS = ["<<<", "<<-", "<<", "&>>", "&>", ">>", ">|", ">&", "<&", "<>", ">", "<"]

/**
 * 1つのコマンドの文字列を、シェルと同じ規則で引数に分ける。
 * 引用符とエスケープを解釈し、行の継続を取り除き、リダイレクト（記号と宛先）と heredoc の本文を除く。
 */
export function shellWords(text: string): Word[] {
  const words: Word[] = []
  let current = ""
  let started = false
  let quotedStart = false
  let skipNext = false
  let i = 0
  const end = () => {
    if (started) {
      if (skipNext) skipNext = false
      else words.push({ value: current, quoted: quotedStart })
    }
    current = ""
    started = false
    quotedStart = false
  }
  while (i < text.length) {
    const char = text[i] as string
    if (char === "\\" && text[i + 1] === "\n") {
      i += 2
    } else if (char === "\\" && text[i + 1] === "\r" && text[i + 2] === "\n") {
      i += 3
    } else if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      end()
      i++
    } else if (char === "'") {
      if (!started) quotedStart = true
      const close = text.indexOf("'", i + 1)
      const stop = close < 0 ? text.length : close
      current += text.slice(i + 1, stop)
      started = true
      i = stop + 1
    } else if (char === '"') {
      if (!started) quotedStart = true
      started = true
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length && /["\\$`\n]/.test(text[i + 1] as string)) {
          if (text[i + 1] !== "\n") current += text[i + 1]
          i += 2
        } else current += text[i++]
      }
      i++
    } else if (char === "\\" && i + 1 < text.length) {
      current += text[i + 1]
      started = true
      i += 2
    } else if (char === "<" || char === ">" || (char === "&" && text[i + 1] === ">")) {
      const operator = REDIRECTS.find((item) => text.startsWith(item, i)) as string
      // 数字だけの直前の語は、記述子の番号（2> の 2）。
      if (started && /^\d+$/.test(current) && !quotedStart) {
        current = ""
        started = false
      } else end()
      i += operator.length
      if (operator === "<<" || operator === "<<-") {
        // heredoc：区切りの語を飛ばし、本文（次の行から）を除く。同じ行の残りは引数として読む。
        skipNext = true
        const lineEnd = text.indexOf("\n", i)
        const rest = lineEnd < 0 ? text.slice(i) : text.slice(i, lineEnd)
        text = text.slice(0, i) + rest
      } else skipNext = true
    } else {
      current += char
      started = true
      i++
    }
  }
  end()
  return words
}

/** `command -v` と `command -V` は、実行ファイルの場所を調べるだけで、続く名前を実行しない。 */
function isLookup(words: readonly string[]): boolean {
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++
  if ((words[i] ?? "").replace(/^.*[\\/]/, "").toLowerCase() !== "command") return false
  for (let j = i + 1; j < words.length && (words[j] ?? "").startsWith("-"); j++)
    if (/^-[A-Za-z]*[vV]/.test(words[j] ?? "")) return true
  return false
}

/**
 * 正規化した引数の並び。包みや前置きで外した語を数え、引用符の印を残りの引数に付け直す。
 * 調べるだけのコマンドは空にする。
 */
function canonical(words: readonly Word[], dialect: Dialect): Word[] {
  const values = words.map(({ value }) => value)
  if (isLookup(values)) return []
  const result = canonicalizeWords(values, dialect)
  if (result.length === 0) return []
  // 先頭（実行ファイル名）以外は元の語の末尾と同じ並び。git の前置きを外した分は、元の並びから探す。
  const tail = result.slice(1)
  const marks: Word[] = [{ value: result[0] as string, quoted: false }]
  const from = words.length - tail.length
  for (let k = 0; k < tail.length; k++) {
    const source = words[from + k]
    marks.push({ value: tail[k] as string, quoted: source !== undefined && source.value === tail[k] && source.quoted })
  }
  return marks
}

/**
 * 規則の語1つを引数1つと照合する。`*` だけの語は0個以上の引数に一致する。
 * `-` で始まる語（`--` を除く）は、最初の `--` より前の、引用符で始まらない引数とだけ照合する。
 * 先頭の語（実行ファイル名）は大文字と小文字を区別しない（引数側も小文字にしてある）。
 */
export function matchesRule(rule: string, args: readonly (string | Word)[]): boolean {
  const pattern = rule.trim().split(/\s+/)
  if (pattern.length > 0) pattern[0] = (pattern[0] as string).toLowerCase()
  const words = args.map((arg) => (typeof arg === "string" ? { value: arg, quoted: false } : arg))
  const dash = words.findIndex(({ value }) => value === "--")
  const optionEnd = dash < 0 ? words.length : dash
  const P = pattern.length
  const A = words.length
  // 後ろから埋める表。next[a] は「pattern[p+1..] が words[a..] に一致するか」。
  let next = new Array<boolean>(A + 1).fill(false)
  next[A] = true
  for (let p = P - 1; p >= 0; p--) {
    const word = pattern[p] as string
    const row = new Array<boolean>(A + 1).fill(false)
    if (word === "*") {
      row[A] = next[A] as boolean
      for (let a = A - 1; a >= 0; a--) row[a] = (next[a] as boolean) || (row[a + 1] as boolean)
    } else {
      const option = word.startsWith("-") && word !== "--"
      for (let a = A - 1; a >= 0; a--) {
        const arg = words[a] as Word
        row[a] =
          (next[a + 1] as boolean) &&
          (!option || (a < optionEnd && !arg.quoted)) &&
          globMatch(arg.value, word)
      }
    }
    next = row
  }
  return next[0] as boolean
}

/** 規則を書いた順に当て、最後に一致したもので決める。`!` で始まる規則は除外。 */
function decide(rules: readonly string[], args: readonly Word[]): string | undefined {
  let hit: string | undefined
  for (const raw of rules) {
    const except = raw.startsWith("!")
    const rule = except ? raw.slice(1) : raw
    if (matchesRule(rule, args)) hit = except ? undefined : raw
  }
  return hit
}

/** 照合する単位。各断片と、`sh -c` の中身・`eval` の引数を解析できたときの各コマンド。 */
function units(words: readonly Word[], dialect: Dialect, depth: number): Word[][] {
  const args = canonical(words, dialect)
  if (args.length === 0) return []
  const found = [args]
  if (depth >= MAX_DEPTH || dialect !== "posix") return found
  for (const script of innerScripts(args.map(({ value }) => value))) {
    const commands = parsePosix(script)
    if (!commands) continue
    // parsePosix が分けた引数の境界をそのまま使う。
    for (const tokens of commands)
      found.push(...units(tokens.map(({ value, quoted }) => ({ value, quoted })), dialect, depth + 1))
  }
  return found
}

/** OpenCodeが分けた断片のどれかが規則に一致すれば、その規則を返す。 */
export function deniedCommand(
  denyCommands: readonly string[],
  content: string,
  segments: readonly string[],
  dialect: Dialect = "posix",
): DenyMatch | undefined {
  if (denyCommands.length === 0) return undefined
  // 断片がないときは、意味を確実に決められる全文だけを、分けたコマンドごとに照合する。
  const sources: Word[][] =
    segments.length > 0
      ? segments.map(shellWords)
      : (parsePosix(content) ?? []).map((tokens) => tokens.map(({ value, quoted }) => ({ value, quoted })))
  for (const source of sources)
    for (const args of units(source, dialect, 0)) {
      const rule = decide(denyCommands, args)
      if (rule !== undefined) return { rule, command: args.map(({ value }) => value).join(" ") }
    }
  return undefined
}

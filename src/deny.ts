/**
 * denyCommands の照合。一致したシェルのコマンドは、モデルを通さずに拒否する。
 * askCommands（src/ask.ts）とは逆に、関係のないコマンドを止めないことを優先する。
 * 引用符の中の文やコミットメッセージ、ブランチ名に同じ文字があっても一致させないため、
 * コマンド全文ではなくOpenCodeが分けたコマンドごとの文字列を、引数ごとに照合する。
 */
import { canonicalizeWords, globMatch, innerScripts, splitWords, type Dialect } from "./ask.ts"
import { parsePosix } from "./safe/parse.ts"

/** 入れ子のシェルをたどる深さの上限。 */
const MAX_DEPTH = 4

/** 一致した規則。 */
export interface DenyMatch {
  readonly rule: string
  readonly command: string
}

/** 引用符の外のリダイレクトの記号。長いものから試す。 */
const REDIRECTS = ["<<<", "<<-", "<<", "&>>", "&>", ">>", ">|", ">&", "<&", "<>", ">", "<"]
/** 直前に記述子の番号（2> の 2）を置ける記号。 */
const NUMBERED = new Set([">>", ">|", ">&", "<&", "<>", ">", "<", "<<", "<<-", "<<<"])

/** 引用符の外の行の継続（\ と改行）を取り除く。シングルクォートの中は、シェルと同じく残す。 */
function joinContinuations(text: string): string {
  let result = ""
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string
    if (quote === "'") {
      if (char === "'") quote = undefined
      result += char
    } else if (char === "\\" && text[i + 1] === "\n") i++
    else if (char === "\\" && text[i + 1] === "\r" && text[i + 2] === "\n") i += 2
    else if (char === "\\") {
      result += char + (text[i + 1] ?? "")
      i++
    } else {
      if (quote === undefined && (char === "'" || char === '"')) quote = char
      else if (quote === '"' && char === '"') quote = undefined
      result += char
    }
  }
  return result
}

/**
 * 1つのコマンドの文字列を、シェルと同じ規則で引数に分ける（POSIXのシェル）。
 * 引用符とエスケープを解釈し、行の継続、リダイレクト（記号と宛先）、heredoc の本文を除く。
 */
export function shellWords(input: string): string[] {
  let text = joinContinuations(input)
  const words: string[] = []
  let current = ""
  let started = false
  let plain = true
  let skipNext = false
  let i = 0
  const end = () => {
    if (started) {
      if (skipNext) skipNext = false
      else words.push(current)
    }
    current = ""
    started = false
    plain = true
  }
  while (i < text.length) {
    const char = text[i] as string
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      end()
      i++
    } else if (char === "'") {
      plain = false
      const close = text.indexOf("'", i + 1)
      const stop = close < 0 ? text.length : close
      current += text.slice(i + 1, stop)
      started = true
      i = stop + 1
    } else if (char === '"') {
      plain = false
      started = true
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length && /["\\$`]/.test(text[i + 1] as string)) {
          current += text[i + 1]
          i += 2
        } else current += text[i++]
      }
      i++
    } else if (char === "\\" && i + 1 < text.length) {
      plain = false
      current += text[i + 1]
      started = true
      i += 2
    } else if (char === "<" || char === ">" || (char === "&" && text[i + 1] === ">")) {
      const operator = REDIRECTS.find((item) => text.startsWith(item, i)) as string
      // 引用やエスケープのない数字だけの直前の語は、記述子の番号。
      if (started && plain && /^\d+$/.test(current) && NUMBERED.has(operator)) {
        current = ""
        started = false
      } else end()
      i += operator.length
      skipNext = true
      if (operator === "<<" || operator === "<<-") {
        // heredoc：区切りの語を飛ばし、本文（コマンドを終える改行の後）を除く。同じ行の残りは引数として読む。
        const lineEnd = text.indexOf("\n", i)
        if (lineEnd >= 0) text = text.slice(0, lineEnd)
      }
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
 * 規則の語1つを引数1つと照合する。`*` だけの語は0個以上の引数に一致する。
 * `-` で始まる語（`--` を除く）は、最初の `--` より前の引数とだけ照合する。
 * 実行ファイル名（引数の先頭）との照合だけは、大文字と小文字を区別しない（引数側は小文字にしてある）。
 */
export function matchesRule(rule: string, args: readonly string[]): boolean {
  const pattern = rule.trim().split(/\s+/)
  const dash = args.indexOf("--")
  const optionEnd = dash < 0 ? args.length : dash
  const A = args.length
  // 後ろから埋める表。next[a] は「次の語以降が args[a..] に一致するか」。
  let next = new Array<boolean>(A + 1).fill(false)
  next[A] = true
  for (let p = pattern.length - 1; p >= 0; p--) {
    const word = pattern[p] as string
    const row = new Array<boolean>(A + 1).fill(false)
    if (word === "*") {
      row[A] = next[A] as boolean
      for (let a = A - 1; a >= 0; a--) row[a] = (next[a] as boolean) || (row[a + 1] as boolean)
    } else {
      const option = word.startsWith("-") && word !== "--"
      for (let a = A - 1; a >= 0; a--) {
        const arg = args[a] as string
        row[a] =
          (next[a + 1] as boolean) &&
          (!option || a < optionEnd) &&
          (a === 0 ? globMatch(arg.toLowerCase(), word.toLowerCase()) : globMatch(arg, word))
      }
    }
    next = row
  }
  return next[0] as boolean
}

/** 規則を書いた順に当て、最後に一致したもので決める。`!` で始まる規則は除外。skip に挙げた規則は当てない。 */
function decide(rules: readonly string[], args: readonly string[], skip?: string): string | undefined {
  let hit: string | undefined
  for (const raw of rules) {
    if (raw === skip) continue
    const except = raw.startsWith("!")
    const rule = except ? raw.slice(1) : raw
    if (matchesRule(rule, args)) hit = except ? undefined : raw
  }
  return hit
}

/** 照合する単位。正規化した引数と、正規化の前の語、入れ子（`sh -c` の中身・`eval` の引数）かどうか。 */
interface Unit {
  readonly args: string[]
  readonly words: readonly string[]
  readonly nested: boolean
}

/** 照合する単位。各断片と、`sh -c` の中身・`eval` の引数を解析できたときの各コマンド。 */
function units(words: readonly string[], dialect: Dialect, depth: number): Unit[] {
  if (isLookup(words)) return []
  const args = canonicalizeWords(words, dialect)
  if (args.length === 0) return []
  const found: Unit[] = [{ args, words, nested: depth > 0 }]
  if (depth >= MAX_DEPTH || dialect !== "posix") return found
  for (const script of innerScripts(args)) {
    const commands = parsePosix(script)
    if (!commands) continue
    // parsePosix が分けた引数の境界をそのまま使う。
    for (const tokens of commands) found.push(...units(tokens.map(({ value }) => value), dialect, depth + 1))
  }
  return found
}

/** シェルの予約語と、続くコマンドを内側で動かす語。 */
const RESERVED = new Set([
  "if", "then", "else", "elif", "fi", "while", "until", "do", "done", "for", "select", "case", "esac",
  "in", "function", "time", "coproc", "!", "{", "}", "[[", "]]",
])

/** allowNamedFileRestore で外す規則。ひな型の書き方と同じ文字列のときだけ外す。 */
const RESTORE_RULE = "git restore *"
const CHECKOUT_RULE = "git checkout * -- *"
/** 名指しのファイルの git checkout で、戻し元に認めるコミットID。16進（大文字・小文字）の 7〜40 字だけ（ブランチ名・`~`・`^`・`..` は認めない）。 */
const COMMIT_ID = /^[0-9a-fA-F]{7,40}$/
/** 名指しのファイルのパス。英数字・_・.・/・- だけで、最後の要素が拡張子つきのファイル名。 */
const PATH_WORD = /^[A-Za-z0-9_./-]+$/
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z0-9_-]+$/

/** 拡張子のあるファイルを名指ししたパスか。`.`・`..`・空の要素、末尾の `/`、`-` で始まるものは除く。 */
function isNamedFile(word: string): boolean {
  if (!PATH_WORD.test(word) || word.startsWith("-") || word.endsWith("/")) return false
  const parts = word.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false
  return FILE_NAME.test(parts.at(-1) as string)
}

/**
 * 名指しのファイルだけを戻す git restore か git checkout なら、外す規則を返す。正規化の前の語で、次の形だけを認める。
 * - `git [-C <dir>] restore [--] <パス…>`（ほかのオプションは不可）→ `git restore *`
 * - `git [-C <dir>] checkout [<コミットID>] -- <パス…>`（`--` は必須、ほかのオプションは不可）→ `git checkout * -- *`
 * 入れ子の中身と、リダイレクト・展開・コマンド置換のある断片は認めない。OpenCode はコマンド置換や
 * サブシェルの内側も断片として渡すため、全文を解析した最上位のコマンド（topLevel）と語が一致するものだけを認める。
 */
function namedFileRule(unit: Unit, source: string, topLevel: ReadonlySet<string>): string | undefined {
  if (unit.nested || /[<>$`]/.test(source) || !topLevel.has(JSON.stringify(unit.words))) return undefined
  const words = unit.words
  let i = 0
  if (words[i] !== "git") return undefined
  i++
  if (words[i] === "-C") {
    // 値は、展開されない1つのディレクトリ（glob・波括弧・~ を含まない）だけを認める。
    const dir = words[i + 1]
    if (dir === undefined || dir.startsWith("-") || !PATH_WORD.test(dir)) return undefined
    i += 2
  }
  const named = (paths: readonly string[]) => paths.length > 0 && paths.every(isNamedFile)
  if (words[i] === "restore") {
    i++
    if (words[i] === "--") i++
    return named(words.slice(i)) ? RESTORE_RULE : undefined
  }
  if (words[i] === "checkout") {
    i++
    if (words[i] !== "--" && COMMIT_ID.test(words[i] ?? "")) i++
    if (words[i] !== "--") return undefined
    return named(words.slice(i + 1)) ? CHECKOUT_RULE : undefined
  }
  return undefined
}

export interface DenyOptions {
  /**
   * 拡張子のあるファイルを名指しした git restore を規則 `git restore *` から、
   * git checkout [<コミットID>] -- を規則 `git checkout * -- *` から外す。
   */
  readonly allowNamedFileRestore?: boolean
}

/** 断片を引数に分ける。PowerShell は、エスケープ文字（`）とパスの \ の扱いが違うため、従来の分け方を使う。 */
const wordsOf = (text: string, dialect: Dialect) =>
  dialect === "powershell" ? splitWords(text, "powershell") : shellWords(text)

/** OpenCodeが分けた断片のどれかが規則に一致すれば、その規則を返す。 */
export function deniedCommand(
  denyCommands: readonly string[],
  content: string,
  segments: readonly string[],
  dialect: Dialect = "posix",
  options: DenyOptions = {},
): DenyMatch | undefined {
  if (denyCommands.length === 0) return undefined
  // 断片がないときは、意味を確実に決められる全文（POSIXのシェル）だけを、分けたコマンドごとに照合する。
  // 各断片の元の文（リダイレクトや展開の有無を見る）も持つ。断片がないときは全文で見る。
  const sources: { readonly words: string[]; readonly text: string }[] =
    segments.length > 0
      ? segments.map((segment) => ({ words: wordsOf(segment, dialect), text: segment }))
      : dialect === "posix"
        ? (parsePosix(content) ?? []).map((tokens) => ({ words: tokens.map(({ value }) => value), text: content }))
        : []
  // 名指しのファイルの git restore・git checkout の例外は、OpenCode から断片が届いた POSIX のシェルだけで、
  // 全文を解析できたときの最上位のコマンドに限る。
  // parsePosix は制御構文（if・while など）の構造を追わず、内側のコマンドも同じ階層に返すため、
  // 予約語で始まるコマンドがあれば、その操作では例外を効かせない。
  // OpenCode の断片にはリダイレクトが入らないことがあり、parsePosix も害のないリダイレクトを引数から落とすため、
  // 全文にリダイレクト・展開・コマンド置換の記号があれば、その操作では例外を効かせない。
  const parsed =
    options.allowNamedFileRestore && dialect === "posix" && segments.length > 0 && !/[<>$`]/.test(content)
      ? parsePosix(content)
      : undefined
  const topLevel =
    parsed && !parsed.some((tokens) => RESERVED.has(tokens[0]?.value ?? ""))
      ? new Set(parsed.map((tokens) => JSON.stringify(tokens.map(({ value }) => value))))
      : undefined
  for (const source of sources)
    for (const unit of units(source.words, dialect, 0)) {
      const skip = topLevel ? namedFileRule(unit, source.text, topLevel) : undefined
      const rule = decide(denyCommands, unit.args, skip)
      if (rule !== undefined) return { rule, command: unit.args.join(" ") }
    }
  return undefined
}

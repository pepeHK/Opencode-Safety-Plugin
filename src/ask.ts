/**
 * askCommands の照合。結果は人への確認にしか使わないため、すり抜けを防ぐ側に倒して広く拾う
 * （関係のないコマンドが確認になることはあっても、一致すべきものを許可しない）。
 */

export type Dialect = "posix" | "powershell"

/** 区切りとみなす記号。引用符の中も区切る（確認が増えるだけで、見落としは減る）。 */
const SEPARATORS = /\r?\n|;|&&|\|\||\||&|\$\(|`|\(|\)|\{|\}/

/** 先頭に付いても、実行するコマンドが変わらない包み。値は、続く引数を1つ取るオプション。 */
const WRAPPERS = new Map<string, readonly string[]>([
  ["env", ["-u", "--unset", "-C", "--chdir"]],
  ["command", []],
  ["builtin", []],
  ["exec", ["-a"]],
  ["nohup", []],
  ["time", ["-f", "--format", "-o", "--output"]],
  ["nice", ["-n", "--adjustment"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
  ["sudo", ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir"]],
  ["doas", ["-u", "-C"]],
  ["xargs", ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]],
])

/** サブコマンドの前に置ける、引数を1つ取るgitのオプション。 */
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
  "--attr-source",
  "--list-cmds",
])

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const DURATION = /^\d+(\.\d+)?[smhd]?$/

/** パスと拡張子 .exe を除いた、小文字の実行ファイル名。 */
export const programName = (word: string) =>
  word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .replace(/\.exe$/i, "")
    .toLowerCase()

/**
 * 引用符とエスケープを解釈して引数に分ける。空の引数（`""`）も残す。
 * 閉じていない引用符は、末尾まで続くものとして扱う。
 */
export function splitWords(text: string, dialect: Dialect = "posix"): string[] {
  const escape = dialect === "powershell" ? "`" : "\\"
  const words: string[] = []
  let current = ""
  let started = false
  let i = 0
  while (i < text.length) {
    const char = text[i] ?? ""
    if (/\s/.test(char)) {
      if (started) words.push(current)
      current = ""
      started = false
      i++
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1)
      const stop = end < 0 ? text.length : end
      current += text.slice(i + 1, stop)
      started = true
      i = stop + 1
    } else if (char === '"') {
      started = true
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === escape && i + 1 < text.length) {
          current += text[i + 1]
          i += 2
        } else current += text[i++]
      }
      i++
    } else if (char === escape && i + 1 < text.length) {
      current += text[i + 1]
      started = true
      i += 2
    } else {
      current += char
      started = true
      i++
    }
  }
  if (started) words.push(current)
  return words
}

/** `env -S` の値。別の引数で渡す形と、続けて書く形の両方を読む。 */
function splitStringValue(word: string, next: string | undefined): { value: string; used: number } | undefined {
  if (word === "-S" || word === "--split-string") return next === undefined ? undefined : { value: next, used: 2 }
  if (word.startsWith("--split-string=")) return { value: word.slice("--split-string=".length), used: 1 }
  if (/^-S./.test(word)) return { value: word.slice(2), used: 1 }
  return undefined
}

/** 中身の文字列をコマンドとして実行するシェル。 */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "pwsh", "powershell"])
/** 入れ子のシェルをたどる深さの上限。 */
const MAX_DEPTH = 4

/** 先頭の変数の代入、包み、実行ファイルのパス、gitのサブコマンドの前のオプションを除いた引数の並び。 */
function canonicalWords(piece: string, dialect: Dialect): string[] {
  return canonicalizeWords(splitWords(piece, dialect), dialect)
}

/** 分けた後の引数の並びから、先頭の変数の代入、包み、実行ファイルのパス、gitの前置きのオプションを除く。 */
export function canonicalizeWords(input: readonly string[], dialect: Dialect = "posix"): string[] {
  const words = [...input]
  let i = 0
  // 包みが入れ子でも、引数の数より多くは回らない。
  for (let guard = 0; guard <= words.length && i < words.length; guard++) {
    while (i < words.length && ASSIGNMENT.test(words[i] ?? "")) i++
    const name = programName(words[i] ?? "")
    const options = WRAPPERS.get(name)
    if (options === undefined) break
    i++
    while (i < words.length) {
      const word = words[i] ?? ""
      const split = name === "env" ? splitStringValue(word, words[i + 1]) : undefined
      if (split) {
        // env は、この値を分けて実行するコマンドの先頭に置く。
        words.splice(i, split.used, ...splitWords(split.value, dialect))
      } else if (options.includes(word)) i += 2
      else if (word.startsWith("-") || (name === "env" && ASSIGNMENT.test(word))) i++
      else break
    }
    // timeout は、オプションの後に時間を取る。
    if (name === "timeout" && DURATION.test(words[i] ?? "")) i++
  }
  const rest = words.slice(i)
  if (rest.length === 0) return []
  rest[0] = programName(rest[0] ?? "")
  if (rest[0] === "git") {
    let j = 1
    while (j < rest.length && (rest[j] ?? "").startsWith("-")) j += GIT_OPTIONS_WITH_VALUE.has(rest[j] ?? "") ? 2 : 1
    rest.splice(1, j - 1)
  }
  return rest
}

/** 先頭の変数の代入、包み、実行ファイルのパス、gitのサブコマンドの前のオプションを除いた形にする。 */
export function canonicalCommand(piece: string, dialect: Dialect = "posix"): string {
  return canonicalWords(piece, dialect).join(" ")
}

/**
 * `sh -c '…'`・`bash -lc "…"`・`pwsh -Command "…"` の中身と、`eval` の引数。
 * これらは中身を別のコマンドとして実行するため、中身も照合の対象にする。
 */
export function innerScripts(words: readonly string[]): string[] {
  const name = words[0] ?? ""
  if (name === "eval") return words.length > 1 ? [words.slice(1).join(" ")] : []
  if (!SHELLS.has(name)) return []
  const powershell = name === "pwsh" || name === "powershell"
  for (let j = 1; j < words.length; j++) {
    const word = words[j] ?? ""
    const command = powershell ? /^-(c|command|commandwithargs|cwa)$/i.test(word) : /^-[A-Za-z]*c[A-Za-z]*$/.test(word)
    if (command) return words[j + 1] === undefined ? [] : [powershell ? words.slice(j + 1).join(" ") : (words[j + 1] ?? "")]
    // オプションの並びが終わったら、スクリプトのファイル名なので中身は見えない。
    if (!word.startsWith("-") && !word.startsWith("+")) return []
  }
  return []
}

/** 照合する候補。全体、各断片、記号で分けた部分と、それぞれの正規化した形。 */
export function commandCandidates(
  content: string,
  segments: readonly string[],
  dialect: Dialect = "posix",
  depth = 0,
): string[] {
  const candidates = new Set<string>()
  for (const source of [content, ...segments]) {
    for (const piece of [source, ...source.split(SEPARATORS)]) {
      const trimmed = piece.trim()
      if (trimmed === "") continue
      candidates.add(trimmed)
      const words = canonicalWords(trimmed, dialect)
      if (words.length > 0) candidates.add(words.join(" "))
      if (depth < MAX_DEPTH)
        for (const script of innerScripts(words))
          for (const inner of commandCandidates(script, [], dialect, depth + 1)) candidates.add(inner)
    }
  }
  return [...candidates]
}

/**
 * `*` は任意の文字列、`?` は任意の1文字。計算量が入力とパターンの長さの積に収まる照合
 * （正規表現の後戻りで止まらないようにする）。入力側の `*` と `?` は普通の文字として扱う。
 */
export function globMatch(text: string, pattern: string): boolean {
  let t = 0
  let p = 0
  let star = -1
  let mark = 0
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++
      mark = t
    } else if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      t++
      p++
    } else if (star !== -1) {
      p = star + 1
      t = ++mark
    } else return false
  }
  while (p < pattern.length && pattern[p] === "*") p++
  return p === pattern.length
}

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase()

/**
 * OpenCodeの権限規則に近い書き方で照合する。`*` は空白を含む任意の文字列、`?` は任意の1文字、
 * 末尾の ` *` は引数なしにも一致する。空白の数と大文字・小文字は区別しない（確認に倒す）。
 */
export function matchesCommand(patterns: readonly string[], command: string): boolean {
  const text = normalize(command)
  return patterns.some((raw) => {
    const pattern = normalize(raw)
    if (pattern.endsWith(" *") && globMatch(text, pattern.slice(0, -2))) return true
    return globMatch(text, pattern)
  })
}

/** 候補のどれかが askCommands に一致するか。 */
export function needsAsk(
  askCommands: readonly string[],
  content: string,
  segments: readonly string[],
  dialect: Dialect = "posix",
): boolean {
  if (askCommands.length === 0) return false
  return commandCandidates(content, segments, dialect).some((candidate) => matchesCommand(askCommands, candidate))
}

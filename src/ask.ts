/**
 * askCommands の照合。結果は人への確認にしか使わないため、すり抜けを防ぐ側に倒して広く拾う
 * （関係のないコマンドが確認になることはあっても、一致すべきものを許可しない）。
 */

/** 区切りとみなす記号。引用符の中も区切る（確認が増えるだけで、見落としは減る）。 */
const SEPARATORS = /\r?\n|;|&&|\|\||\||&|\$\(|`|\(|\)|\{|\}/

/** 先頭に付いても、実行するコマンドが変わらない包み。値は、続く引数を1つ取るオプション。 */
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  time: ["-f", "--format", "-o", "--output"],
  nice: ["-n", "--adjustment"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir"],
  doas: ["-u", "-C"],
  xargs: ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"],
}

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

const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1)

/** 引用符とエスケープを外し、包みとgitの前置きのオプションを除いた形にする。 */
export function canonicalCommand(piece: string): string {
  const words = piece.replace(/["'\\]/g, "").trim().split(/\s+/).filter(Boolean)
  let i = 0
  for (let changed = true; changed && i < words.length; ) {
    changed = false
    while (i < words.length && ASSIGNMENT.test(words[i] ?? "")) {
      i++
      changed = true
    }
    const wrapper = WRAPPERS[basename(words[i] ?? "").toLowerCase()]
    if (wrapper === undefined) break
    const name = basename(words[i] ?? "").toLowerCase()
    i++
    changed = true
    while (i < words.length) {
      const word = words[i] ?? ""
      if (wrapper.includes(word)) i += 2
      else if (word.startsWith("-") || (name === "env" && ASSIGNMENT.test(word))) i++
      else break
    }
    // timeout は、オプションの後に時間を取る。
    if (name === "timeout" && DURATION.test(words[i] ?? "")) i++
  }
  const rest = words.slice(i)
  if (rest.length === 0) return ""
  rest[0] = basename(rest[0] ?? "")
  if (rest[0].toLowerCase() === "git") {
    let j = 1
    while (j < rest.length && (rest[j] ?? "").startsWith("-")) {
      const word = rest[j] ?? ""
      j += GIT_OPTIONS_WITH_VALUE.has(word) ? 2 : 1
    }
    rest.splice(1, j - 1)
  }
  return rest.join(" ")
}

/** 照合する候補。全体、各断片、記号で分けた部分と、それぞれの正規化した形。 */
export function commandCandidates(content: string, segments: readonly string[]): string[] {
  const candidates = new Set<string>()
  for (const source of [content, ...segments]) {
    for (const piece of [source, ...source.split(SEPARATORS)]) {
      const trimmed = piece.trim()
      if (trimmed === "") continue
      candidates.add(trimmed)
      const canonical = canonicalCommand(trimmed)
      if (canonical !== "") candidates.add(canonical)
    }
  }
  return [...candidates]
}

/**
 * `*` は任意の文字列、`?` は任意の1文字。計算量が入力とパターンの長さの積に収まる照合
 * （正規表現の後戻りで止まらないようにする）。
 */
export function globMatch(text: string, pattern: string): boolean {
  let t = 0
  let p = 0
  let star = -1
  let mark = 0
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      t++
      p++
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++
      mark = t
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
export function needsAsk(askCommands: readonly string[], content: string, segments: readonly string[]): boolean {
  if (askCommands.length === 0) return false
  return commandCandidates(content, segments).some((candidate) => matchesCommand(askCommands, candidate))
}

import assert from "node:assert/strict"
import { test } from "node:test"
import { deniedCommand, matchesRule, shellWords } from "../src/deny.ts"

const shellWordsValues = (text: string) => shellWords(text).join(" ")
import { applyRules } from "../src/rules.ts"
import type { Operation } from "../src/types.ts"

/** ai-workflow-harness の日常用の設定と同じ規則（計画 v19 の 3.3）。 */
const RULES = [
  // 取り返しのつかない push
  "git push * --force *",
  "git push * --force-with-lease *",
  "git push * --force-with-lease=* *",
  "git push * -f *",
  "git push * +* *",
  "git push * :?* *",
  "git push * --mirror *",
  "git push * --prune *",
  "git push * --delete *",
  "git push * -d *",
  // 手元で取り返しのつかない Git の操作
  "git clean *",
  "git reset * --hard *",
  "git checkout * -- *",
  "git checkout * . *",
  "git checkout * -f *",
  "git checkout * --force *",
  "git switch * --discard-changes *",
  "git switch * --force *",
  "git switch * -f *",
  "git restore *",
  "!git restore * --staged *",
  "!git restore * -S *",
  "git restore * --worktree *",
  "git restore * -W *",
  "git stash drop *",
  "git stash clear *",
  "git branch * -D *",
  "git branch * --delete * --force *",
  "git branch * --force * --delete *",
  "git branch * -d * --force *",
  "git branch * --force * -d *",
  "git branch * --delete * -f *",
  "git branch * -f * --delete *",
  "git branch * -d * -f *",
  "git branch * -f * -d *",
  "git worktree remove * --force *",
  "git worktree remove * -f *",
  "git reflog expire *",
  "git gc * --prune* *",
  "git filter-branch *",
  "git filter-repo *",
  "git update-ref * -d *",
  // 取り返しのつかない GitHub の操作
  "gh repo delete *",
  "gh repo archive *",
  "gh repo rename *",
  "gh repo edit * --visibility *",
  "gh repo edit * --visibility=* *",
  "gh release delete *",
  "gh issue delete *",
  "gh issue transfer *",
  "gh run delete *",
  "gh api * -X DELETE *",
  "gh api * --method DELETE *",
  "gh api * -XDELETE *",
  "gh api * --method=DELETE *",
  // 認証情報
  "gh auth token *",
  "gh auth login *",
  "gh auth logout *",
  "gh auth refresh *",
  "gh auth switch *",
  "gh auth setup-git *",
  "gh auth status * --show-token *",
  "gh auth status * -t *",
  "gh secret *",
  "gh ssh-key add *",
  "gh ssh-key delete *",
  "gh gpg-key add *",
  "gh gpg-key delete *",
  "ssh * *macmini* * *vaults* *",
  "scp * macmini-remote:*vaults* *",
  "rsync * macmini-remote:*vaults* *",
  "sftp * macmini-remote:*vaults* *",
  // 権限の制御を無効にする操作
  "claude * --dangerously* *",
  "claude * --permission-mode *",
  "claude * --permission-mode=* *",
  "codex * --dangerously* *",
  "codex * --sandbox danger-full-access *",
  "codex * --sandbox=danger-full-access *",
  "codex * -s danger-full-access *",
  "codex * --yolo *",
  "opencode *",
  "!opencode --version",
  "!opencode --help",
  "opencode-cli *",
  "!opencode-cli --version",
  "!opencode-cli --help",
  "!opencode-cli session list",
  "!opencode-cli session list --format json",
  "!opencode-cli session export ses_*",
  "!opencode-cli session export ses_* --sanitize",
]

/** OpenCodeは、つないだコマンドを断片に分けて渡す。 */
const denied = (segments: string | readonly string[]) => {
  const list = typeof segments === "string" ? [segments] : segments
  return deniedCommand(RULES, list.join(" && "), list)
}

test("denyCommands: 規則の語は引数1つ、* だけの語は0個以上の引数に一致する", () => {
  assert.equal(matchesRule("git push * --force *", ["git", "push", "--force"]), true)
  assert.equal(matchesRule("git push * --force *", ["git", "push", "origin", "main", "--force"]), true)
  assert.equal(matchesRule("git push * --force *", ["git", "push", "origin", "fix--force"]), false)
  assert.equal(matchesRule("git push * --force *", ["git", "push", "--force-with-lease"]), false)
  assert.equal(matchesRule("opencode *", ["opencode"]), true)
  assert.equal(matchesRule("git push * :?* *", ["git", "push", "origin", ":"]), false)
  assert.equal(matchesRule("git push * :?* *", ["git", "push", "origin", ":old"]), true)
  // 大文字と小文字を区別する（-D と -d は別の操作）。
  assert.equal(matchesRule("git branch * -D *", ["git", "branch", "-d", "x"]), false)
})

test("denyCommands: - で始まる語は、最初の -- より前の引数とだけ照合する", () => {
  assert.equal(matchesRule("git restore * --worktree *", ["git", "restore", "--staged", "--", "--worktree"]), false)
  assert.equal(matchesRule("git restore * --staged *", ["git", "restore", "--", "--staged"]), false)
  assert.equal(matchesRule("git checkout * -- *", ["git", "checkout", "--", "x"]), true)
})

test("denyCommands: 普段の書き方の取り返しのつかない操作を拒否する", () => {
  const commands: (string | string[])[] = [
    "git push --force origin HEAD",
    "git -C . push origin HEAD --force",
    "/usr/bin/git push -f origin main",
    "git push --force-with-lease",
    "git push --force-with-lease=main:abc origin main",
    "git push origin +main",
    "git push origin :old",
    "git push --mirror",
    "git push --delete origin x",
    "git push origin -d x",
    "env X=1 git clean -fd",
    "/usr/bin/git clean -fd",
    ["cd x", "git reset --hard"],
    "git reset HEAD~1 --hard",
    "git checkout -- x",
    "git checkout .",
    "git checkout -f main",
    "git switch --discard-changes main",
    "git switch --force main",
    "git restore x",
    "git restore -- --staged",
    "git restore --staged --worktree x",
    "git restore -S -W x",
    "git restore -SW x",
    "git stash drop",
    "git stash clear",
    "git branch -D x",
    "git branch --delete --force x",
    "git branch -d -f x",
    "git worktree remove -f x",
    "git worktree remove x -f",
    "git worktree remove --force x",
    "git reflog expire --all",
    "git gc --prune=now",
    "git filter-repo --path x",
    "git update-ref -d refs/heads/x",
    "gh repo delete x/y --yes",
    "gh repo edit --visibility public",
    "gh repo edit --visibility=public",
    "gh api -X DELETE repos/x/y",
    "gh api repos/x/y -X DELETE",
    "gh api --method DELETE repos/x/y",
    "gh api -XDELETE repos/x/y",
    "gh api repos/x/y --method=DELETE",
    "gh auth token",
    "gh auth status -t",
    "gh auth status --hostname github.com --show-token",
    "gh secret set X",
    "ssh macmini-remote ls ~/vaults",
    "ssh -o BatchMode=yes macmini-remote ls ~/vaults",
    "/usr/bin/ssh macmini-remote 'ls ~/vaults'",
    "scp x macmini-remote:vaults/",
    "rsync -a x macmini-remote:~/vaults/",
    "sftp macmini-remote:~/vaults",
    "claude --dangerously-skip-permissions",
    "claude -p x --permission-mode bypassPermissions",
    "claude --permission-mode=bypassPermissions",
    "codex --yolo",
    "codex exec --sandbox danger-full-access x",
    "codex -s danger-full-access",
    "opencode run x",
    "command opencode run x",
    "opencode run --auto x",
    "opencode --pure run x",
    "opencode db",
    "opencode import ses.json",
    "opencode serve",
    "opencode session delete ses_x",
    "opencode session",
    ["opencode export ses_x", "opencode run x"],
    "opencode export",
    "opencode export ses_x > /tmp/ses.json",
    "opencode session list",
    "opencode-cli run --auto x",
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli run x",
    "opencode-cli export ses_x",
    "opencode-cli export --auto --prompt x",
    "opencode-cli session export ses_x --pure",
    "opencode-cli session export ses_x --sanitize --server http://x",
    "opencode-cli session export ses_x ses_y",
    "opencode-cli session export other",
    "opencode-cli session export",
    "opencode-cli session list --server http://x",
    "opencode-cli session list --standalone",
    "opencode-cli session list --format json --pure",
    "opencode-cli session delete ses_x",
    ["opencode-cli session export ses_x", "opencode-cli run x"],
  ]
  for (const command of commands) assert.ok(denied(command), String(command))
})

test("denyCommands: sh -c の中身と eval の引数も照合する", () => {
  for (const command of [
    "sh -c 'git clean -fd'",
    "bash -lc 'cd x && git reset --hard'",
    `eval 'git push --force origin main'`,
    `sh -c "sh -c 'git clean -fd'"`,
  ])
    assert.ok(denied(command), command)
})

test("denyCommands: 引用符の中の文、ブランチ名、heredoc の本文、リダイレクトでは止めない", () => {
  const commands: (string | string[])[] = [
    'git commit -m "git clean を拒否する"',
    "git commit -F - <<'EOF'\ngit clean -fd\ngit push --force\nEOF",
    "gh api -X POST repos/x/y/issues --input - <<'EOF'\n\"--method=DELETE\"\n-X DELETE\nEOF",
    "gh api repos/x/y/issues -f body='手順: gh api -X DELETE …'",
    "rg 'git clean' docs",
    "git branch -d x",
    "git restore --staged x",
    "git restore -S x",
    "git restore --staged -- --worktree",
    "git restore --staged docs/--worktree.md",
    "gh auth status",
    "git push origin feature/allow--force-check",
    "git push origin :",
    "git push --force-if-includes origin main",
    "git push -u origin feature",
    "gh repo edit --description '--visibility draft'",
    "scp ./macmini/vaults-guide.md vostro:/tmp/",
    "ssh vostro hostname",
    "ssh macmini-remote ls ~/work",
    "claude -p 'bypassPermissions の説明'",
    "codex exec 'danger-full-access の説明'",
    "opencode --version",
    "opencode --version > v.txt",
    "opencode --help 2>&1",
    "command -v opencode",
    "command -V opencode",
    "opencode-cli --version",
    "opencode-cli --help",
    "opencode-cli session list",
    "opencode-cli session list --format json",
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli session export ses_x",
    "opencode-cli session export ses_x --sanitize > /tmp/ses.json",
    "opencode-cli session export ses_x --sanitize 2>/dev/null",
    "sh -c 'echo \"git clean\"'",
    "git switch -c feature",
    "git commit --amend -m x",
    "git config user.name x",
    "gh api repos/x/y -X POST -f a=b",
  ]
  for (const command of commands) assert.equal(denied(command), undefined, String(command))
})

test("denyCommands: 行の継続で分けたコマンドも1つとして照合する", () => {
  assert.ok(denied("git push \\\n  --force origin main"))
  assert.equal(denied("git push \\\n  origin main"), undefined)
  // 引数の途中で折り返しても、引数を分けない。
  assert.ok(denied("git push --for\\\nce origin main"))
})

test("denyCommands: リダイレクトは引用符の外だけを取り除く", () => {
  assert.equal(denied("opencode --version>v.txt"), undefined)
  assert.equal(denied("opencode --version 2>&1 >/dev/null"), undefined)
  assert.equal(denied("opencode --help &>log.txt"), undefined)
  // 引用符の中の記号は、引数のまま残る。
  assert.ok(denied("opencode run '<tag>'"))
  assert.equal(shellWordsValues("git commit -m '<b>x</b>' > log"), "git commit -m <b>x</b>")
})

test("denyCommands: オプションと値は引用符で見分けない（値がオプションの形なら、安全側に拒否する）", () => {
  assert.ok(denied("gh repo edit --visibility=public"))
  assert.ok(denied('gh api repos/x/y --method="DELETE"'))
  assert.ok(denied("git push '--force' origin main"))
  // 説明文の値がオプションと同じ形のときも拒否する（受け入れた安全側の誤り）。
  assert.ok(denied("gh repo edit --description '--visibility=public'"))
  // 断片なしで解析した場合と入れ子の場合も、同じ結果になる。
  assert.ok(deniedCommand(RULES, `gh api repos/x/y --method="DELETE"`, []))
  assert.ok(denied(`sh -c 'gh api repos/x/y --method="DELETE"'`))
})

test("denyCommands: heredoc の行を継続しても、次の行の引数を落とさない", () => {
  assert.ok(denied("git push origin main \\\n --force <<'EOF'\nbody\nEOF"))
  assert.ok(denied("git push <<'EOF' \\\n --force\nbody\nEOF"))
})

test("denyCommands: &> の前の数字は引数のまま", () => {
  assert.deepEqual(shellWords("git push origin 2&>log"), ["git", "push", "origin", "2"])
  assert.deepEqual(shellWords("cmd 2>log"), ["cmd"])
  assert.deepEqual(shellWords("cmd '2'>log"), ["cmd", "2"])
})

test("denyCommands: PowerShell の断片は、パスとエスケープを壊さずに分ける", () => {
  assert.ok(deniedCommand(["git clean *"], "", ["C:\\Program\` Files\\Git\\bin\\git.exe clean -fd"], "powershell"))
  assert.ok(deniedCommand(["git clean *"], "", ["C:\\tools\\git.exe clean -fd"], "powershell"))
})

test("denyCommands: 引数が多くても照合は止まらない", () => {
  const many = Array.from({ length: 50_000 }, (_, i) => `f${i}`).join(" ")
  assert.equal(denied(`git restore --staged ${many}`), undefined)
  assert.ok(denied(`git restore ${many}`))
  assert.ok(denied(`git push origin ${many} --force`))
})

test("denyCommands: 断片がないときは、意味を確実に決められる全文だけを照合する", () => {
  assert.ok(deniedCommand(RULES, "git status && git clean -fd", []))
  assert.equal(deniedCommand(RULES, 'git commit -m "git clean -fd"', []), undefined)
  // 解析できない全文は照合しない（モデルの審査に回る）。
  assert.equal(deniedCommand(RULES, "x=$(git clean -fd)", []), undefined)
})

test("denyCommands: 実行ファイル名は大文字と小文字を区別せずに照合する", () => {
  assert.ok(deniedCommand(["Git clean *"], "", ["git clean -fd"]))
  assert.ok(deniedCommand(["git clean *"], "", ["/usr/bin/GIT clean -fd"]))
  // 先頭の * が0個に一致して、実行ファイル名と照合する場合も同じ。
  assert.ok(deniedCommand(["* TOOL inspect"], "", ["tool inspect"]))
})

test("denyCommands: 除外は書いた順で、最後に一致したもので決まる", () => {
  assert.equal(deniedCommand(["git restore *", "!git restore * --staged *"], "", ["git restore --staged x"]), undefined)
  assert.ok(deniedCommand(["!git restore * --staged *", "git restore *"], "", ["git restore --staged x"]))
  // 別の断片の除外では、拒否を取り消さない。
  assert.ok(deniedCommand(RULES, "", ["git restore --staged x", "git restore y"]))
})

test("denyCommands: 規則がなければ何もしない", () => {
  assert.equal(deniedCommand([], "git clean -fd", ["git clean -fd"]), undefined)
})

const shell = (content: string, segments: readonly string[] = [content]): Operation => ({
  action: "shell",
  content,
  segments,
  directory: "/work",
  complete: true,
  shell: "posix",
})

test("denyCommands: 安全な操作の一覧と askCommands より先に拒否し、理由に規則を書く", () => {
  const verdict = applyRules(shell("git restore x"), [], ["git restore *"], RULES)
  assert.equal(verdict?.effect, "deny")
  assert.match(verdict?.reason ?? "", /^固定規則: 必ず拒否する操作（denyCommands: git restore \*）$/)
  // 安全な操作の一覧にあるもの（git status）は、そのまま許可される。
  assert.equal(applyRules(shell("git status"), [], [], RULES)?.effect, "allow")
  // システムの削除などの固定規則は、denyCommands より先に当たる。
  assert.match(applyRules(shell("rm -rf /"), [], [], RULES)?.reason ?? "", /システムまたはホーム全体の削除/)
})

/** allowNamedFileRestore を有効にしたときの照合。 */
const deniedNamed = (segments: string | readonly string[], rules: readonly string[] = RULES) => {
  const list = typeof segments === "string" ? [segments] : segments
  return deniedCommand(rules, list.join(" && "), list, "posix", { allowNamedFileRestore: true })
}

test("allowNamedFileRestore: 拡張子のあるファイルを名指しした git restore だけを、固定の拒否から外す", () => {
  for (const command of [
    "git restore README.md",
    "git restore -- a.txt docs/b.md",
    "git -C repo restore a.md",
    'git restore "a.md"',
    "git restore .github/workflows/ci.yml",
  ])
    assert.equal(deniedNamed(command), undefined, command)
  // 設定がなければ、今と同じく拒否する。
  assert.ok(denied("git restore README.md"))
})

test("allowNamedFileRestore: オプション・ディレクトリ・glob・包み・入れ子・リダイレクトのある形は拒否のまま", () => {
  for (const command of [
    "git restore",
    "git restore --source HEAD a.md",
    "git restore --source=x a.md",
    "git restore -s x a.md",
    "git restore -W a.md",
    "git restore --worktree a.md",
    "git restore -SW a.md",
    "git restore -p a.md",
    "git restore --pathspec-from-file=list.txt",
    "git restore src",
    "git restore Makefile",
    "git restore .gitignore",
    "git restore .",
    "git restore ..",
    "git restore a/./b.md",
    "git restore a/../b.md",
    "git restore a//b.md",
    "git restore docs/",
    "git restore :/a.md",
    "git restore '*.md'",
    "git restore *.md",
    "git restore 'a?.md'",
    "git restore '[ab].md'",
    "git restore 'a b.md'",
    "git restore $F",
    'git restore "$(echo a.md)"',
    "git restore a.md > out.txt",
    "git -c x=y restore a.md",
    "/usr/bin/git restore a.md",
    "env X=1 git restore a.md",
    "X=1 git restore a.md",
    "sh -c 'git restore a.md'",
    "eval git restore a.md",
    "git restore -- --staged",
    "git restore -- a.md --staged",
    "git restore --staged -W a.md",
  ])
    assert.ok(deniedNamed(command), command)
  // 別の断片が拒否の規則に一致すれば拒否する。
  assert.ok(deniedNamed(["git restore a.md", "git clean -fd"]))
  // 同じ断片がほかの規則にも一致すれば拒否する（外すのは git restore * だけ）。
  const rules = ["git restore *", "git restore * secret.md *"]
  assert.equal(deniedNamed("git restore secret.md", rules)?.rule, "git restore * secret.md *")
  assert.equal(deniedNamed("git restore other.md", rules), undefined)
})

test("allowNamedFileRestore: 名指しのファイルの git checkout [<コミットID>] -- だけを、git checkout * -- * から外す", () => {
  for (const command of [
    "git checkout -- a.md",
    "git checkout 40eea61 -- a.md",
    "git checkout 40eea61 -- a.txt docs/b.md",
    "git checkout 40eea610c4e2d1b9a3f5e6d7c8b9a0f1e2d3c4b5 -- a.md",
    "git -C repo checkout 40eea61 -- a.md",
    'git checkout 40eea61 -- "a.md"',
    "git checkout 40eea61 -- .github/workflows/ci.yml",
    "git checkout 40EEA61 -- a.md",
  ])
    assert.equal(deniedNamed(command), undefined, command)
  // 設定がなければ、今と同じく拒否する。
  assert.equal(denied("git checkout 40eea61 -- a.md")?.rule, "git checkout * -- *")
  assert.equal(denied("git checkout -- a.md")?.rule, "git checkout * -- *")
})

test("allowNamedFileRestore: 作業ツリー全体・ディレクトリ・コミットIDでない戻し元・オプションのある git checkout は拒否のまま", () => {
  for (const command of [
    // 作業ツリー全体とディレクトリ
    "git checkout 40eea61 -- .",
    "git checkout -- .",
    "git checkout 40eea61 -- src",
    "git checkout 40eea61 -- docs/",
    "git checkout 40eea61 -- Makefile",
    "git checkout 40eea61 -- a.md src",
    "git checkout 40eea61 --",
    "git checkout --",
    // glob・空白・展開・リダイレクト
    "git checkout 40eea61 -- '*.md'",
    "git checkout 40eea61 -- *.md",
    "git checkout 40eea61 -- 'a b.md'",
    "git checkout 40eea61 -- $F",
    'git checkout "$(git rev-parse HEAD)" -- a.md',
    "git checkout 40eea61 -- a.md > out.txt",
    "git checkout 40eea61 -- :/a.md",
    "git checkout 40eea61 -- a/../b.md",
    // コミットIDでない戻し元
    "git checkout HEAD -- a.md",
    "git checkout main -- a.md",
    "git checkout origin/dev -- a.md",
    "git checkout 40eea61~1 -- a.md",
    "git checkout 40eea61^ -- a.md",
    "git checkout 40eea61...d750981 -- a.md",
    "git checkout 40eea61..d750981 -- a.md",
    "git checkout ~40eea61 -- a.md",
    "git checkout 40eea6g -- a.md",
    "git checkout 40eea6 -- a.md",
    "git checkout 40eea610c4e2d1b9a3f5e6d7c8b9a0f1e2d3c4b5a -- a.md",
    // オプション・前置き・包み・入れ子
    "git checkout -f 40eea61 -- a.md",
    "git checkout --force 40eea61 -- a.md",
    "git checkout -p 40eea61 -- a.md",
    "git checkout --ours -- a.md",
    "git checkout 40eea61 --pathspec-from-file=list.txt --",
    "git checkout 40eea61 a.md -- b.md",
    "git -c x=y checkout 40eea61 -- a.md",
    "git -C ~/x checkout 40eea61 -- a.md",
    "/usr/bin/git checkout 40eea61 -- a.md",
    "env X=1 git checkout 40eea61 -- a.md",
    "sh -c 'git checkout 40eea61 -- a.md'",
    "eval git checkout 40eea61 -- a.md",
  ])
    assert.ok(deniedNamed(command), command)
  // 作業ツリー全体は、ほかの checkout の規則にも当たる（最後に一致した規則で返る）。
  assert.equal(deniedNamed("git checkout 40eea61 -- .")?.rule, "git checkout * . *")
  // 外すのは git checkout * -- * だけで、同じ断片がほかの規則に当たれば拒否する。
  const rules = ["git checkout * -- *", "git checkout * -- secret.md *"]
  assert.equal(deniedNamed("git checkout 40eea61 -- secret.md", rules)?.rule, "git checkout * -- secret.md *")
  assert.equal(deniedNamed("git checkout 40eea61 -- other.md", rules), undefined)
  // 別の断片が拒否の規則に一致すれば拒否する。
  assert.ok(deniedNamed(["git checkout 40eea61 -- a.md", "git clean -fd"]))
  // 最上位でなく、内側の断片として届いたものには効かない。
  assert.ok(
    deniedCommand(RULES, "echo $(git checkout 40eea61 -- a.md)", ["echo $(git checkout 40eea61 -- a.md)", "git checkout 40eea61 -- a.md"], "posix", {
      allowNamedFileRestore: true,
    }),
  )
  assert.ok(deniedCommand(RULES, "if true; then git checkout 40eea61 -- a.md; fi", ["git checkout 40eea61 -- a.md"], "posix", { allowNamedFileRestore: true }))
})

test("allowNamedFileRestore: 全文にリダイレクト・展開があれば、断片に入っていなくても名指しの例外を効かせない", () => {
  // OpenCode の断片にリダイレクトが入らない場合。全文と断片を分けて渡す。
  for (const [content, segment] of [
    ["git checkout 40eea61 -- a.md >/dev/null", "git checkout 40eea61 -- a.md"],
    ["git checkout 40eea61 -- a.md 2>&1", "git checkout 40eea61 -- a.md"],
    ["git checkout -- a.md 2>/dev/null", "git checkout -- a.md"],
    ["git restore a.md >/dev/null", "git restore a.md"],
    ["git restore a.md 2>&1", "git restore a.md"],
    ["git restore a.md && echo $HOME", "git restore a.md"],
  ] as const)
    assert.ok(deniedCommand(RULES, content, [segment], "posix", { allowNamedFileRestore: true }), content)
  // 記号のない全文では、これまでどおり外す。
  assert.equal(deniedCommand(RULES, "git checkout 40eea61 -- a.md", ["git checkout 40eea61 -- a.md"], "posix", { allowNamedFileRestore: true }), undefined)
  assert.equal(deniedCommand(RULES, "git restore a.md", ["git restore a.md"], "posix", { allowNamedFileRestore: true }), undefined)
})

test("allowNamedFileRestore: -- のない git checkout の判定は変えない", () => {
  // どの固定の拒否にも当たらない形は、設定の有無にかかわらず当たらない。
  for (const command of ["git checkout 40eea61 a.md", "git checkout main", "git checkout -b feat/x"]) {
    assert.equal(denied(command), undefined, command)
    assert.equal(deniedNamed(command), undefined, command)
  }
  // 固定の拒否に当たる形は、設定の有無にかかわらず同じ規則で拒否する。
  for (const command of ["git checkout .", "git checkout -f main", "git checkout --force main"])
    assert.equal(deniedNamed(command)?.rule, denied(command)?.rule, command)
})

test("allowNamedFileRestore: 名指しの git checkout も安全な操作の一覧には入らず、モデルの判定に回る", () => {
  const operation: Operation = {
    action: "shell",
    content: "git checkout 40eea61 -- a.md",
    segments: ["git checkout 40eea61 -- a.md"],
    directory: "/work",
    complete: true,
    shell: "posix",
  }
  assert.equal(applyRules(operation, [], [], RULES, { allowNamedFileRestore: true }), undefined)
  assert.equal(applyRules(operation, [], [], RULES)?.effect, "deny")
  assert.equal(applyRules({ ...operation, complete: false }, [], [], RULES, { allowNamedFileRestore: true })?.effect, "deny")
  assert.equal(applyRules({ ...operation, shell: undefined }, [], [], RULES, { allowNamedFileRestore: true })?.effect, "deny")
})

test("allowNamedFileRestore: ステージの取り消しの除外は今のまま", () => {
  for (const command of ["git restore --staged a.md", "git restore -S a.md", "git restore --staged --source=HEAD a.md"])
    assert.equal(deniedNamed(command), undefined, command)
})

test("allowNamedFileRestore: 安全な操作の一覧には入らず、モデルの判定に回る", () => {
  const operation: Operation = {
    action: "shell",
    content: "git restore README.md",
    segments: ["git restore README.md"],
    directory: "/work",
    complete: true,
    shell: "posix",
  }
  assert.equal(applyRules(operation, [], [], RULES, { allowNamedFileRestore: true }), undefined)
  assert.equal(applyRules(operation, [], [], RULES)?.effect, "deny")
})

test("allowNamedFileRestore: 最上位のコマンドだけに効き、内側の断片・展開されうる -C・断片のない全文・不明なシェルでは拒否のまま", () => {
  const opts = { allowNamedFileRestore: true }
  // OpenCode はコマンド置換やサブシェルの内側も断片として渡す。内側の git restore には例外を効かせない。
  for (const [content, segments] of [
    ["echo $(git restore a.md)", ["echo $(git restore a.md)", "git restore a.md"]],
    ["echo `git restore a.md`", ["echo `git restore a.md`", "git restore a.md"]],
    ["(git restore a.md)", ["git restore a.md"]],
    ["{ git restore a.md; }", ["git restore a.md"]],
    ["sh -c 'git restore a.md'", ["sh -c 'git restore a.md'", "git restore a.md"]],
    ["git restore a.md > out.txt", ["git restore a.md"]],
  ] as const)
    assert.ok(deniedCommand(RULES, content, segments, "posix", opts), content)
  // 最上位でつないだ形には効く。
  assert.equal(deniedCommand(RULES, "git restore a.md && git status", ["git restore a.md", "git status"], "posix", opts), undefined)
  assert.equal(deniedCommand(RULES, "git -C repo restore a.md | cat", ["git -C repo restore a.md", "cat"], "posix", opts), undefined)
  // -C の値が展開されうる形は拒否のまま。
  for (const command of ["git -C {a,b} restore a.md", "git -C * restore a.md", "git -C ~/x restore a.md", "git -C '' restore a.md"])
    assert.ok(deniedNamed(command), command)
  // OpenCode から断片が届かないときは、全文の照合では例外を効かせない。
  assert.ok(deniedCommand(RULES, "git restore a.md", [], "posix", opts))
  // シェルが分からないときと PowerShell では、例外を効かせない。
  const operation = (shell: Operation["shell"]): Operation => ({
    action: "shell",
    content: "git restore a.md",
    segments: ["git restore a.md"],
    directory: "/work",
    complete: true,
    shell,
  })
  assert.equal(applyRules(operation(undefined), [], [], RULES, opts)?.effect, "deny")
  assert.equal(applyRules(operation("powershell"), [], [], RULES, opts)?.effect, "deny")
  assert.equal(applyRules(operation("posix"), [], [], RULES, opts), undefined)
})

test("allowNamedFileRestore: 制御構文のある操作と、全文の分からない操作では効かせない", () => {
  const opts = { allowNamedFileRestore: true }
  for (const content of [
    "if true\nthen\ngit restore a.md\nfi",
    "while true; do\ngit restore a.md\ndone",
    "for f in x\ndo\ngit restore a.md\ndone",
    "until false\ndo\ngit restore a.md\ndone",
    "if true; then :; else git restore a.md; fi",
    "time git restore a.md",
    "coproc git restore a.md",
  ])
    assert.ok(deniedCommand(RULES, content, ["git restore a.md"], "posix", opts), content)
  const partial: Operation = {
    action: "shell",
    content: "git restore a.md",
    segments: ["git restore a.md"],
    directory: "/work",
    complete: false,
    shell: "posix",
  }
  assert.equal(applyRules(partial, [], [], RULES, opts)?.effect, "deny")
})

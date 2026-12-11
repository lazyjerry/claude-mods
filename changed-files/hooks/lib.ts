import type { ChangedFile } from '../types'

export type Counts = { added: number; deleted: number; isApprox: boolean }
export type Numstat = { added: number; deleted: number }
export type Snapshot = { tracked: Map<string, Numstat>; untracked: Set<string> }

type Patch = readonly { lines: readonly string[] }[]

/** Counts the `+` and `-` lines of a structured patch (Edit / Write results). */
export const countPatch = (patch: Patch): Counts => {
  let added = 0
  let deleted = 0
  for (const hunk of patch) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added += 1
      else if (line.startsWith('-')) deleted += 1
    }
  }
  return { added, deleted, isApprox: false }
}

/** Lines of a text: none for '', a trailing newline adds no line. */
export const countLines = (text: string): number => {
  if (text === '') return 0
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n').length
}

/** `git diff --numstat -z`: "added\tdeleted\tpath\0" per file; binary files read `-`. */
export const parseNumstat = (stdout: string): Map<string, Numstat> => {
  const map = new Map<string, Numstat>()
  for (const row of stdout.split('\0')) {
    if (row === '') continue
    const [a, d, ...rest] = row.split('\t')
    const path = rest.join('\t')
    if (path === '' || a === undefined || d === undefined) continue
    map.set(path, { added: a === '-' ? 0 : Number(a), deleted: d === '-' ? 0 : Number(d) })
  }
  return map
}

/** `git ls-files -z`: paths separated by NUL. */
export const parseZeroList = (stdout: string): string[] =>
  stdout.split('\0').filter(path => path !== '')

/**
 * What a Bash command changed, from two snapshots against HEAD: a tracked
 * file's counts grew, or an untracked file appeared. A count that shrank
 * (a commit, a revert) is clamped to 0 and dropped.
 */
export const diffSnapshots = (
  before: Snapshot,
  after: Snapshot,
): { changed: Map<string, Numstat>; created: string[] } => {
  const changed = new Map<string, Numstat>()
  for (const [path, now] of after.tracked) {
    const was = before.tracked.get(path) ?? { added: 0, deleted: 0 }
    const added = Math.max(0, now.added - was.added)
    const deleted = Math.max(0, now.deleted - was.deleted)
    if (added > 0 || deleted > 0) changed.set(path, { added, deleted })
  }
  const created = [...after.untracked].filter(path => !before.untracked.has(path))
  return { changed, created }
}

/** `C:\…`, `C:/…` or `\\server\share`: a Windows absolute path. */
export const isWindowsPath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')

/**
 * A Windows path with `/` throughout, others as given: Edit hands over
 * `C:\repo\a.ts` and git `C:/repo/a.ts`, which must be one row.
 */
export const toSlash = (path: string): string => (isWindowsPath(path) ? path.replaceAll('\\', '/') : path)

/** The path as shown: relative to `root` when inside it. Both in `toSlash` form. */
export const relativeTo = (root: string, path: string): string => {
  const base = root.endsWith('/') ? root : `${root}/`
  const head = path.slice(0, base.length)
  // Windows 路徑不分大小寫：Edit 給的 c:/ 與 git 給的 C:/ 是同一處
  const isInside = isWindowsPath(base) ? head.toLowerCase() === base.toLowerCase() : head === base
  return isInside ? path.slice(base.length) : path
}

/** The first line of a prompt, cut to `max` characters. */
export const snippet = (text: string, max: number): string => {
  const line = text.split('\n').find(one => one.trim() !== '') ?? ''
  const chars = [...line.trim()]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/** Adds one change to a turn's list, summing into an existing row of the same path. */
export const mergeFile = (files: readonly ChangedFile[], one: ChangedFile): ChangedFile[] => {
  const index = files.findIndex(file => file.path === one.path)
  if (index < 0) return [...files, one]
  const was = files[index]!
  const merged: ChangedFile = {
    path: was.path,
    added: was.added + one.added,
    deleted: was.deleted + one.deleted,
    isApprox: was.isApprox || one.isApprox,
  }
  return [...files.slice(0, index), merged, ...files.slice(index + 1)]
}

export const sumFiles = (files: readonly ChangedFile[]): Counts =>
  files.reduce<Counts>(
    (sum, file) => ({
      added: sum.added + file.added,
      deleted: sum.deleted + file.deleted,
      isApprox: sum.isApprox || file.isApprox,
    }),
    { added: 0, deleted: 0, isApprox: false },
  )

/**
 * Every turn's files as one list, one row per path summed across turns, the
 * path changed last first: the pane shows what changed, not when.
 */
export const latestFiles = (turns: readonly { files: readonly ChangedFile[] }[]): ChangedFile[] => {
  const byPath = new Map<string, ChangedFile>()
  for (const turn of turns) {
    for (const file of turn.files) {
      const was = byPath.get(file.path)
      byPath.delete(file.path)
      byPath.set(file.path, was === undefined ? file : mergeFile([was], file)[0]!)
    }
  }
  return [...byPath.values()].reverse()
}

/** A shown path split into its file name and its folder, the home folder as `~`. */
export const splitPath = (path: string, home: string | undefined): { name: string; dir: string } => {
  const shown = home !== undefined && home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
  const cut = shown.lastIndexOf('/')
  return cut < 0 ? { name: shown, dir: '' } : { name: shown.slice(cut + 1), dir: shown.slice(0, cut) }
}

/** A shown path back to absolute: paths inside the project are stored relative to it. */
export const absolutePath = (root: string, path: string): string =>
  path.startsWith('/') || isWindowsPath(path) || root === '' ? path : `${root.replace(/\/$/, '')}/${path}`

export type OpenCommand = { argv: string[]; env?: Record<string, string> }
export type OpenPlace = {
  isWindows: boolean
  inVsCode: boolean
  orcaCli: string | undefined
  /** `%ProgramFiles%`, where Sublime Text installs on Windows. */
  programFiles: string
}

// 記事本開著就不結束，process.run 會等到逾時把它殺掉；經 Start-Process 讓它脫離。
// 路徑走環境變數，不拼進指令字串，檔名裡的引號、$ 就不會被 PowerShell 解讀
const NOTEPAD = `Start-Process -FilePath notepad.exe -ArgumentList ('"' + $env:CHANGED_FILES_OPEN + '"')`

/**
 * The commands that show the file in an editor, tried in order until one
 * exits 0. Inside VS Code (its panel or its terminal) the vscode:// URL; inside
 * Orca its own `file open`, which takes only files in the current worktree;
 * then Sublime Text, then the system text editor (`open -t` on macOS, Notepad
 * on Windows). None of them runs a script.
 */
export const openCommands = (absPath: string, where: OpenPlace): OpenCommand[] => {
  const url = `vscode://file${absPath.startsWith('/') ? '' : '/'}${encodeURI(absPath)}`
  const native = where.isWindows ? absPath.replaceAll('/', '\\') : absPath
  const orca = where.orcaCli === undefined ? [] : [{ argv: [where.orcaCli, 'file', 'open', native, '--focus'] }]
  if (!where.isWindows) {
    return [
      ...(where.inVsCode ? [{ argv: ['open', url] }] : []),
      ...orca,
      { argv: ['open', '-a', 'Sublime Text', absPath] },
      { argv: ['open', '-t', absPath] },
    ]
  }
  return [
    ...(where.inVsCode ? [{ argv: ['rundll32.exe', 'url.dll,FileProtocolHandler', url] }] : []),
    ...orca,
    ...['Sublime Text', 'Sublime Text 3'].map(dir => ({ argv: [`${where.programFiles}\\${dir}\\subl.exe`, native] })),
    {
      argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', NOTEPAD],
      env: { CHANGED_FILES_OPEN: native },
    },
  ]
}

/** Display width of one character: CJK and fullwidth forms take two columns. */
const charWidth = (char: string): number => {
  const code = char.codePointAt(0) ?? 0
  const isWide =
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  return isWide ? 2 : 1
}

const MORE_LINES = ' ...'

/**
 * A prompt as one line within `maxColumns`: its first non-empty line, ` ...`
 * after it when more lines follow, cut with `…` when too wide (the ` ...`
 * kept, so a cut long line still says there is more).
 */
export const promptLine = (text: string, maxColumns: number): string => {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  const first = lines[0] ?? ''
  const tail = lines.length > 1 ? MORE_LINES : ''
  const room = Math.max(1, maxColumns - tail.length)
  const chars = [...first]
  let width = 0
  let cut = chars.length
  for (const [index, char] of chars.entries()) {
    width += charWidth(char)
    if (width > room) {
      cut = index
      break
    }
  }
  if (cut === chars.length) return `${first}${tail}`
  // 留一格給「…」
  let kept = chars.slice(0, cut)
  while (kept.length > 0 && kept.reduce((sum, char) => sum + charWidth(char), 0) + 1 > room) kept = kept.slice(0, -1)
  return `${kept.join('')}…${tail}`
}

/**
 * The transcript row to scroll to for a prompt, from the prompt rows in the
 * order first drawn: the newest whose text is the prompt's, else the newest
 * (a hook may have rewritten what the row shows).
 */
export const pickPromptRow = (rows: Iterable<readonly [string, string]>, text: string): string | undefined => {
  const newestFirst = [...rows].reverse()
  return (newestFirst.find(([, shown]) => shown === text) ?? newestFirst[0])?.[0]
}

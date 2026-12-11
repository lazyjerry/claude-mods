import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ChangedFile, ChangedTurn } from '../types'
import {
  absolutePath,
  countLines,
  countPatch,
  diffSnapshots,
  latestFiles,
  mergeFile,
  openCommands,
  parseNumstat,
  parseZeroList,
  pickPromptRow,
  promptLine,
  relativeTo,
  snippet,
  splitPath,
  sumFiles,
  toSlash,
  isWindowsPath,
} from './lib'
import type { Counts, Snapshot } from './lib'

const PANE = 'changed-files'
const TITLE = '變更檔案'
const KEEP_TURNS = 30
const PROMPT_CHARS = 48
const MAX_ROWS = 16
// 「最後提示 」的寬度：四個全形字加一個空白
const PROMPT_LABEL_COLUMNS = 9

const turns = atom({ plugin: 'changed-files', key: 'turns' } as const, [])
const current = atom({ plugin: 'changed-files', key: 'current' } as const, null)
const isExpanded = atom({ plugin: 'changed-files', key: 'isExpanded' } as const, true)
const hasAutoOpened = atom({ plugin: 'changed-files', key: 'hasAutoOpened' } as const, false)
const lastPrompt = atom({ plugin: 'changed-files', key: 'lastPrompt' } as const, null)

// 使用者自己送出的 prompt；task 通知、其他 session、plugin 送的訊息不算
const PERSON_ORIGINS: readonly string[] = ['composer', 'bridge', 'sdk']
const KEEP_ROWS = 200

type Engine = EngineInterface

// Module-level: a hot reload starts these over, and each is re-read lazily.
let root: string | undefined
// undefined: not checked yet; null: the session's cwd is not inside a git repo
let gitRoot: string | null | undefined
// transcript 上使用者 prompt 列的 requestId → 文字，依第一次畫出的順序；點最後 prompt 時拿來捲動
const promptRows = new Map<string, string>()

const projectRoot = async ($: Engine): Promise<string> => {
  root ??= toSlash(await $.session.root().catch(() => ''))
  return root
}

const repoRoot = async ($: Engine): Promise<string | null> => {
  if (gitRoot !== undefined) return gitRoot
  const ran = await $.process.run(['git', 'rev-parse', '--show-toplevel']).catch(() => undefined)
  gitRoot = ran !== undefined && ran.exitCode === 0 ? ran.stdout.trim() : null
  return gitRoot
}

/** The working tree against HEAD: tracked files' numstat and the untracked paths. */
const snapshot = async ($: Engine): Promise<Snapshot | undefined> => {
  const cwd = await repoRoot($)
  if (cwd === null) return undefined
  const [numstat, others] = await Promise.all([
    $.process.run(['git', 'diff', '--numstat', '-z', 'HEAD', '--'], { cwd, timeoutMs: 10_000 }),
    $.process.run(['git', 'ls-files', '--others', '--exclude-standard', '-z'], { cwd, timeoutMs: 10_000 }),
  ]).catch(() => [undefined, undefined])
  if (numstat === undefined || others === undefined) return undefined
  return {
    tracked: numstat.exitCode === 0 ? parseNumstat(numstat.stdout) : new Map(),
    untracked: others.exitCode === 0 ? new Set(parseZeroList(others.stdout)) : new Set(),
  }
}

/** Files a turn changed in the session's list, under the current turn (or an unnamed one). */
const record = async ($: Engine, path: string, counts: Counts): Promise<void> => {
  if (counts.added === 0 && counts.deleted === 0) return
  const file: ChangedFile = { path: relativeTo(await projectRoot($), toSlash(path)), ...counts }
  const now = await read($, current)
  await update($, turns, list => {
    const last = list[list.length - 1]
    const id = now?.id ?? last?.id ?? 'session'
    const prompt = now?.prompt ?? last?.prompt ?? '（沒有提示）'
    if (last !== undefined && last.id === id) {
      const turn: ChangedTurn = { ...last, files: mergeFile(last.files, file) }
      return [...list.slice(0, -1), turn]
    }
    return [...list, { id, prompt, files: [file] }].slice(-KEEP_TURNS)
  })
  $.ui.status(await summary($))
  await openOnFirstChange($)
}

/** 面板只在 session 第一次記到變更時自動開；之後由 /changed-files 開，關掉就不再自動冒出來。 */
const openOnFirstChange = async ($: Engine): Promise<void> => {
  if (await read($, hasAutoOpened)) return
  await update($, hasAutoOpened, () => true)
  await $.ui.open({ id: PANE, title: TITLE, rows: MAX_ROWS }).catch(() => undefined)
}

/** 沒有畫面板的 surface（如 VS Code 未開放面板時）改看狀態列與指令輸出的文字版。 */
const summary = async ($: Engine): Promise<string | undefined> => {
  const files = (await read($, turns)).flatMap(turn => turn.files)
  if (files.length === 0) return undefined
  const total = sumFiles(files)
  const paths = new Set(files.map(file => file.path)).size

  return `${TITLE} ${paths} 檔 +${total.added} −${total.deleted}${total.isApprox ? ' ~' : ''}`
}

const listText = async ($: Engine): Promise<string> => {
  const list = await read($, turns)
  if (list.length === 0) return '這個 session 還沒有改到檔案。'
  const head = (await summary($)) ?? TITLE
  const rows = [...list].reverse().flatMap((turn, i) => [
    `#${list.length - i} ${turn.prompt}`,
    ...turn.files.map(file => `  +${file.added} −${file.deleted}  ${file.path}${file.isApprox ? ' ~' : ''}`),
  ])

  return [head, ...rows].join('\n')
}

/** 點檔名：在編輯器打開該檔；檔案已刪除或指令失敗時用 toast 告知，不丟錯。 */
const openInIde = ($: Engine, absPath: string): Promise<boolean> =>
  $.mcp
    .call('ide', 'openFile', {
      filePath: absPath,
      preview: false,
      startText: '',
      endText: '',
      selectToEndOfLine: false,
      makeFrontmost: true,
    })
    .then(
      result => !result.isError,
      () => false,
    )

// Orca 設的是 launcher 絕對路徑，WSL 與 Windows 打包版則設 PATH 上的名稱
const isOrcaCli = (cli: string): boolean =>
  cli.startsWith('/') || isWindowsPath(cli) || ['orca', 'orca-ide', 'orca-dev'].includes(cli)

const openFile = async ($: Engine, path: string, surface: string): Promise<void> => {
  const abs = absolutePath(await projectRoot($), path)
  const exists = await $.fs.stat(abs).then(
    () => true,
    () => false,
  )
  if (!exists) {
    $.ui.toast(`找不到檔案：${path}`)
    return
  }
  const inVsCode = surface === 'vscode' || (await $.env.get('TERM_PROGRAM')) === 'vscode'
  // 走 VS Code extension 的 ide MCP：只開在連著這個 session 的那個視窗；vscode:// 會丟給最後聚焦的視窗
  if (inVsCode && (await openInIde($, abs))) return
  // VS Code 優先判斷：從 Orca 終端機啟動的 VS Code 會繼承 ORCA_* 變數
  const orcaCli = inVsCode ? undefined : await $.env.get('ORCA_CLI_COMMAND')
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  const where = {
    isWindows,
    inVsCode,
    orcaCli: orcaCli !== undefined && isOrcaCli(orcaCli) ? orcaCli : undefined,
    programFiles: (isWindows ? await $.env.get('ProgramFiles') : undefined) ?? 'C:\\Program Files',
  }
  const cwd = await projectRoot($)
  for (const { argv, env } of openCommands(abs, where)) {
    const init = { timeoutMs: 10_000, ...(cwd === '' ? {} : { cwd }), ...(env === undefined ? {} : { env }) }
    // 指令不存在（沒裝 Sublime 等）時 run 會 reject，當成失敗換下一個
    const ran = await $.process.run(argv, init).catch(() => undefined)
    if (ran?.exitCode === 0) return
  }
  $.ui.toast(`無法打開：${path}`)
}

/** 點最後 prompt：捲到 transcript 裡那一列。找不到列或 surface 拒絕時用 toast 告知。 */
const scrollToPrompt = async ($: Engine, text: string): Promise<void> => {
  const requestId = pickPromptRow(promptRows, text)
  if (requestId === undefined) {
    $.ui.toast('找不到這則 prompt 在對話中的位置')
    return
  }
  const moved = await $.ui.scroll({ to: { requestId }, block: 'start' }).catch((error: unknown) => ({
    deny: error instanceof Error ? error.message : String(error),
  }))
  if (moved.deny !== undefined) $.ui.toast(`無法捲動到這則 prompt：${moved.deny}`)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    root = undefined
    gitRoot = undefined
    await $.command.register({
      name: 'changed-files',
      description: '打開本 session 的變更檔案面板（每輪的檔案與增刪行數）',
    })

    return next(e)
  })

  on('command.run', { command: 'changed-files' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE, focus: true, rows: MAX_ROWS })

    return { text: `變更檔案面板已打開。\n${await listText($)}` }
  })

  on('prompt.submit', async ($, e, next) => {
    const ran = await next(e)
    const isPerson = e.origin === undefined || PERSON_ORIGINS.includes(e.origin.kind)
    if (ran.drop === undefined && e.command === undefined && e.isMeta === undefined && isPerson && e.text.trim() !== '') {
      await update($, lastPrompt, () => e.text)
    }

    return ran
  })

  // 只記下使用者 prompt 列的 requestId，畫面照引擎原樣
  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    if (PERSON_ORIGINS.includes(e.props.origin.kind) && !promptRows.has(e.requestId)) {
      promptRows.set(e.requestId, e.props.text)
      if (promptRows.size > KEEP_ROWS) promptRows.delete(promptRows.keys().next().value!)
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    await update($, current, () => ({ id: e.turnId, prompt: snippet(e.text, PROMPT_CHARS) }))

    return next(e)
  })

  // 每輪結束，這輪有改到檔案才在對話裡追加一行摘要（不改動模型的回答）
  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    const turn = (await read($, turns)).find(one => one.id === e.turnId)
    if (turn !== undefined && turn.files.length > 0) {
      const { added, deleted } = sumFiles(turn.files)
      $.ui.log(`${TITLE}（本輪）${turn.files.length} 檔 +${added} −${deleted}`)    }

    return ran
  })

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError === undefined && ran.result.staged !== true) {
      await record($, e.file_path, countPatch(ran.result.structuredPatch))
    }

    return ran
  })

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError === undefined && ran.result.staged !== true) {
      const { structuredPatch, originalFile, content } = ran.result
      const counts: Counts =
        structuredPatch.length > 0
          ? countPatch(structuredPatch)
          : {
              added: countLines(content),
              deleted: originalFile === null ? 0 : countLines(originalFile),
              isApprox: originalFile !== null && originalFile !== content,
            }
      await record($, e.file_path, counts)
    }

    return ran
  })

  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError === undefined && ran.result.error === undefined) {
      const { edit_mode, new_source, old_source } = ran.result
      await record($, e.notebook_path, {
        added: edit_mode === 'delete' ? 0 : countLines(new_source),
        deleted: countLines(old_source ?? ''),
        isApprox: true,
      })
    }

    return ran
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const before = await snapshot($)
    const ran = await next(e)
    if (before === undefined || ran.deny !== undefined) return ran
    const after = await snapshot($)
    if (after === undefined) return ran
    const cwd = (await repoRoot($)) ?? ''
    const { changed, created } = diffSnapshots(before, after)
    for (const [path, counts] of changed) {
      await record($, `${cwd}/${path}`, { ...counts, isApprox: false })
    }
    for (const path of created) {
      const text = await $.fs.read(`${cwd}/${path}`).catch(() => undefined)
      await record($, `${cwd}/${path}`, {
        added: text === undefined ? 0 : countLines(text),
        deleted: 0,
        isApprox: text === undefined,
      })
    }

    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const files = latestFiles(await read($, turns))
    const expanded = await read($, isExpanded)
    const prompt = await read($, lastPrompt)
    const total = sumFiles(files)
    // Windows 沒有 HOME，家目錄在 USERPROFILE
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const width = Math.max(20, e.props.bodyColumns)

    const toggle = () => {
      void update($, isExpanded, was => !was)
      void $.ui.open({ id: PANE, title: TITLE, rows: expanded ? 1 : MAX_ROWS }).catch(() => undefined)
    }

    return (
      <Box flexDirection="column" width={width}>
        <Box flexDirection="row" gap={1}>
          <Text bold>{files.length} 檔</Text>
          <Text bold color="green">{`+${total.added}`}</Text>
          <Text bold color="red">{`−${total.deleted}`}</Text>
          <Button
            key="toggle"
            hotkey="x"
            plain
            dimColor
            label={expanded ? '[收合]' : '[展開]'}
            onPress={toggle}
          />
        </Box>
        {expanded && files.length === 0 && <Text dimColor>這個 session 還沒有改到檔案。</Text>}
        {expanded &&
          files.map(file => {
            const { name, dir } = splitPath(file.path, home === undefined ? undefined : toSlash(home))
            return (
              <Box key={file.path} flexDirection="column">
                <Button key={`open:${file.path}`} plain onPress={() => void openFile($, file.path, e.surface)}>
                  <Text bold>{name}</Text> <Text color="green">{`+${file.added}`}</Text>{' '}
                  <Text color="red">{`−${file.deleted}`}</Text>
                </Button>
                {dir !== '' && (
                  <Text dimColor wrap="truncate-start">
                    {`  ${dir}`}
                  </Text>
                )}
              </Box>
            )
          })}
        {expanded && prompt !== null && (
          <Button key="last-prompt" plain onPress={() => void scrollToPrompt($, prompt)}>
            <Text dimColor>最後提示</Text> {promptLine(prompt, width - PROMPT_LABEL_COLUMNS)}
          </Button>
        )}
      </Box>
    )
  })
}

import type { RenderElement } from 'claude-code'
import { expect, test, type TestBody } from 'claude-code/testing'

import {
  absolutePath,
  countLines,
  countPatch,
  diffSnapshots,
  isWindowsPath,
  latestFiles,
  openCommands,
  parseNumstat,
  pickPromptRow,
  promptLine,
  relativeTo,
  snippet,
  splitPath,
  toSlash,
} from '../hooks/lib'

const PANE = {
  plugin: 'changed-files',
  component: 'Pane',
  requestId: 'changed-files',
  props: {
    title: '變更檔案',
    isFocused: false,
    bodyColumns: 80,
    placement: 'inline',
    scroll: { offset: 0, bodyRows: 16 },
    view: {},
  },
} as const

const EDIT_RESULT = {
  filePath: '/repo/a.ts',
  oldString: 'x',
  newString: 'y',
  originalFile: 'x\n',
  structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-x', '+y', '+z'] }],
  userModified: false,
  replaceAll: false,
}

test('countPatch reads + and - lines off a structured patch', () => {
  expect(countPatch(EDIT_RESULT.structuredPatch)).toEqual({ added: 2, deleted: 1, isApprox: false })
  expect(countPatch([])).toEqual({ added: 0, deleted: 0, isApprox: false })
})

test('countLines ignores one trailing newline and counts nothing for empty text', () => {
  expect(countLines('')).toBe(0)
  expect(countLines('a')).toBe(1)
  expect(countLines('a\nb\n')).toBe(2)
})

test('snippet keeps the first non-empty line and cuts it', () => {
  expect(snippet('\n  hello world\nmore', 5)).toBe('hello…')
  expect(snippet('short', 10)).toBe('short')
})

test('parseNumstat and diffSnapshots give the per-command delta, clamped at 0', () => {
  const before = { tracked: parseNumstat('3\t1\ta.ts\0-\t-\tbin.png\0'), untracked: new Set(['n.txt']) }
  const after = { tracked: parseNumstat('5\t1\ta.ts\0-\t-\tbin.png\0'), untracked: new Set(['n.txt', 'new.md']) }
  const delta = diffSnapshots(before, after)
  expect([...delta.changed]).toEqual([['a.ts', { added: 2, deleted: 0 }]])
  expect(delta.created).toEqual(['new.md'])
  const reverted = diffSnapshots(after, before)
  expect(reverted.changed.size).toBe(0)
  expect(reverted.created).toEqual([])
})

test('latestFiles sums a path across turns and lists the path changed last first', () => {
  const file = (path: string, added: number) => ({ path, added, deleted: 0, isApprox: false })
  const files = latestFiles([{ files: [file('a.ts', 1), file('b.ts', 2)] }, { files: [file('a.ts', 3)] }])
  expect(files.map(one => [one.path, one.added])).toEqual([
    ['a.ts', 4],
    ['b.ts', 2],
  ])
})

test('splitPath shows the home folder as ~ and keeps a bare name whole', () => {
  expect(splitPath('/Users/me/x/y.md', '/Users/me')).toEqual({ name: 'y.md', dir: '~/x' })
  expect(splitPath('hooks/lib.ts', '/Users/me')).toEqual({ name: 'lib.ts', dir: 'hooks' })
  expect(splitPath('a.ts', undefined)).toEqual({ name: 'a.ts', dir: '' })
})

test('promptLine keeps one line, marks more lines with ... and cuts by display width', () => {
  expect(promptLine('請更新功能', 40)).toBe('請更新功能')
  expect(promptLine('\n  請更新功能：\n將最後一次的 prompt 列在底下\n', 40)).toBe('請更新功能： ...')
  // 全形字算兩格：7 格放得下「請更新」加「…」，6 格只剩「請更」
  expect(promptLine('請更新功能', 7)).toBe('請更新…')
  expect(promptLine('請更新功能', 6)).toBe('請更…')
  expect(promptLine('abcdefghij\nmore', 10)).toBe('abcde… ...')
})

test('pickPromptRow takes the newest row showing the prompt, else the newest row', () => {
  const rows = [
    ['row-1', 'a'],
    ['row-2', 'b'],
    ['row-3', 'a'],
  ] as const
  expect(pickPromptRow(rows, 'b')).toBe('row-2')
  expect(pickPromptRow(rows, 'a')).toBe('row-3')
  expect(pickPromptRow(rows, 'rewritten')).toBe('row-3')
  expect(pickPromptRow([], 'a')).toBeUndefined()
})

const MAC = { isWindows: false, inVsCode: false, orcaCli: undefined, programFiles: '' }
const WIN = { isWindows: true, inVsCode: false, orcaCli: undefined, programFiles: 'C:\\Program Files' }

test('openCommands on macOS tries VS Code or Orca, then Sublime Text, then the default text editor', () => {
  const fallback = (p: string) => [{ argv: ['open', '-a', 'Sublime Text', p] }, { argv: ['open', '-t', p] }]
  expect(openCommands('/a b/文件.md', { ...MAC, inVsCode: true })).toEqual([
    { argv: ['open', 'vscode://file/a%20b/%E6%96%87%E4%BB%B6.md'] },
    ...fallback('/a b/文件.md'),
  ])
  expect(openCommands('/r/a.ts', { ...MAC, orcaCli: '/bin/orca' })).toEqual([
    { argv: ['/bin/orca', 'file', 'open', '/r/a.ts', '--focus'] },
    ...fallback('/r/a.ts'),
  ])
  expect(openCommands('/a/run.sh', MAC)).toEqual(fallback('/a/run.sh'))
})

test('openCommands on Windows tries VS Code or Orca, then Sublime Text, then Notepad', () => {
  const sublime = [
    { argv: ['C:\\Program Files\\Sublime Text\\subl.exe', 'C:\\r\\a b.ts'] },
    { argv: ['C:\\Program Files\\Sublime Text 3\\subl.exe', 'C:\\r\\a b.ts'] },
  ]
  const commands = openCommands('C:/r/a b.ts', { ...WIN, inVsCode: true, orcaCli: 'C:\\Orca\\orca.exe' })
  expect(commands.slice(0, 4)).toEqual([
    { argv: ['rundll32.exe', 'url.dll,FileProtocolHandler', 'vscode://file/C:/r/a%20b.ts'] },
    { argv: ['C:\\Orca\\orca.exe', 'file', 'open', 'C:\\r\\a b.ts', '--focus'] },
    ...sublime,
  ])
  const notepad = commands[4]!
  expect(notepad.argv[0]).toBe('powershell.exe')
  expect(notepad.argv.join(' ')).not.toContain('a b.ts')
  expect(notepad.env).toEqual({ CHANGED_FILES_OPEN: 'C:\\r\\a b.ts' })
  expect(commands).toHaveLength(5)
})

test('Windows paths are one row whatever their slashes and drive letter case', () => {
  expect(isWindowsPath('C:\\a')).toBe(true)
  expect(isWindowsPath('c:/a')).toBe(true)
  expect(isWindowsPath('/a\\b')).toBe(false)
  expect(toSlash('C:\\repo\\src\\a.ts')).toBe('C:/repo/src/a.ts')
  expect(toSlash('/a\\b')).toBe('/a\\b')
  expect(relativeTo('C:/repo', 'c:/repo/src/a.ts')).toBe('src/a.ts')
  expect(relativeTo('/repo', '/Repo/a.ts')).toBe('/Repo/a.ts')
  expect(absolutePath('C:/repo', 'C:/other/b.ts')).toBe('C:/other/b.ts')
  expect(absolutePath('C:/repo', 'src/a.ts')).toBe('C:/repo/src/a.ts')
  expect(splitPath('C:/Users/me/x/a.ts', 'C:/Users/me')).toEqual({ name: 'a.ts', dir: '~/x' })
})

test('the pane lists each file with its counts, no prompt, and collapses', async ($, on) => {
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: '/repo' }))
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'x', new_string: 'y\nz' })

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: '1 檔' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '+2' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '−1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'a.ts' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '  src' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /改 a\.ts/ })).toBeUndefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'toggle' })
  expect(await ui.find({ type: 'Text', text: 'a.ts' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '1 檔' })).toBeDefined()
  await ui.press({ key: 'toggle' })
  expect(await ui.find({ type: 'Text', text: 'a.ts' })).toBeDefined()
  await ui.unmount()
})

test('pressing a file opens it in the connected VS Code window', async ($, on) => {
  const calls: { server: string; tool: string; args: Record<string, unknown> }[] = []
  const ran: (readonly string[])[] = []
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: '/repo' }))
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }))
  on('mcp.call', (_$, e) => {
    calls.push(e)
    return { value: { content: [{ type: 'text', text: 'Opened file' }], isError: false } }
  })
  on('process.run', (_$, e) => {
    ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'x', new_string: 'y\nz' })

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  await ui.press({ key: 'open:src/a.ts' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ server: 'ide', tool: 'openFile', args: { filePath: '/repo/src/a.ts' } })
  expect(ran).toHaveLength(0)
  await ui.unmount()
})

test('pressing a file falls back to vscode:// when the ide server is not connected', async ($, on) => {
  const ran: (readonly string[])[] = []
  on('mcp.call', () => {
    throw new Error('ide not connected')
  })
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: '/repo' }))
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }))
  on('process.run', (_$, e) => {
    ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'x', new_string: 'y\nz' })

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  await ui.press({ key: 'open:src/a.ts' })
  expect(ran).toContainEqual(['open', 'vscode://file/repo/src/a.ts'])
  await ui.unmount()
})

const pressOutsideVsCode = async (
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  env: Record<string, string>,
  failing: (argv: readonly string[]) => boolean,
): Promise<(readonly string[])[]> => {
  const ran: (readonly string[])[] = []
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: '/repo' }))
  on('env.get', (_$, e) => ({ value: { HOME: '/Users/me', ...env }[e.name] }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }))
  on('process.run', (_$, e) => {
    ran.push(e.argv)
    const exitCode = failing(e.argv) ? 1 : 0
    return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'x', new_string: 'y\nz' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open:src/a.ts' })
  await ui.unmount()
  return ran
}

test('pressing a file inside Orca opens it as an Orca tab', async ($, on) => {
  const ran = await pressOutsideVsCode($, on, { ORCA_CLI_COMMAND: '/Applications/Orca.app/bin/orca' }, () => false)
  expect(ran).toEqual([['/Applications/Orca.app/bin/orca', 'file', 'open', '/repo/src/a.ts', '--focus']])
})

test('pressing a file inside Orca also takes the CLI by its PATH name', async ($, on) => {
  const ran = await pressOutsideVsCode($, on, { ORCA_CLI_COMMAND: 'orca' }, () => false)
  expect(ran).toEqual([['orca', 'file', 'open', '/repo/src/a.ts', '--focus']])
})

test('pressing a file elsewhere opens Sublime Text, else the default text editor', async ($, on) => {
  const ran = await pressOutsideVsCode($, on, {}, argv => argv.includes('Sublime Text'))
  expect(ran).toEqual([
    ['open', '-a', 'Sublime Text', '/repo/src/a.ts'],
    ['open', '-t', '/repo/src/a.ts'],
  ])
})

test('pressing a file on Windows opens Sublime Text, else Notepad', async ($, on) => {
  const ran: { argv: readonly string[]; env: Record<string, string> | undefined }[] = []
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: 'C:\\repo' }))
  on('env.get', (_$, e) => ({ value: { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\me', ProgramFiles: 'D:\\Apps' }[e.name] }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false } }))
  on('process.run', (_$, e) => {
    ran.push({ argv: e.argv, env: e.init?.env })
    if (e.argv[0]!.endsWith('subl.exe')) throw new Error('not installed')
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: 'C:\\repo\\src\\a.ts', old_string: 'x', new_string: 'y\nz' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'a.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '  src' })).toBeDefined()
  await ui.press({ key: 'open:src/a.ts' })
  await ui.unmount()

  expect(ran.map(one => one.argv[0])).toEqual([
    'D:\\Apps\\Sublime Text\\subl.exe',
    'D:\\Apps\\Sublime Text 3\\subl.exe',
    'powershell.exe',
  ])
  expect(ran[0]!.argv[1]).toBe('C:\\repo\\src\\a.ts')
  expect(ran[2]!.env).toEqual({ CHANGED_FILES_OPEN: 'C:\\repo\\src\\a.ts' })
})

// 輸入框上方的 band 不再由本 mod 繪製：Pane 已在每個會畫東西的 surface 出現，band 只會重複一份且沒有收合鈕
test('the AbovePrompt band is left to the engine after a change', async ($, on) => {
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.root', () => ({ value: '/repo' }))
  // 代表引擎自己的 band：mod 沒接手時，mount 到的就是這一棵
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, null, 'engine band') as RenderElement
  })

  await $.turn.start({ text: '改 a.ts', turnId: 'turn-1' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'x', new_string: 'y\nz' })

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({
      plugin: 'changed-files',
      surface,
      component: 'AbovePrompt',
      props: {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        maxRows: 10,
        bodyColumns: 80,
        scroll: { offset: 0, bodyRows: 9 },
        view: {},
      },
    })
    expect(await ui.find({ type: 'Text', text: 'engine band' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '變更檔案' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /a\.ts$/ })).toBeUndefined()
    await ui.unmount()
  }
})

const USER_ROW = (requestId: string, text: string, kind: 'composer' | 'task-notification') =>
  ({
    plugin: 'changed-files',
    surface: 'terminal',
    component: 'UserMessage',
    requestId,
    props: { text, origin: { kind }, isExpanded: false },
  }) as const

// 測試工具不會把捲到 transcript 列的 $.ui.scroll 交給測試的 hook，一律回「no implementation」；
// 所以用 toast 分辨：找到列就去捲（被拒），沒畫過任何 prompt 列就是「找不到」
const lastPromptPane = async (
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  rows: ReturnType<typeof USER_ROW>[],
): Promise<string[]> => {
  const toasts: string[] = []
  on('tool.call', { tool: 'Edit' }, () => ({ result: EDIT_RESULT }))
  on('session.root', () => ({ value: '/repo' }))
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })

  const text = '請更新功能：\n將最後一次的 prompt 列在底下'
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  for (const row of rows) {
    const drawn = await $.ui.mount(row)
    await drawn.unmount()
  }
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'x', new_string: 'y\nz' })

  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: '最後提示' })).toBeDefined()
    expect(await ui.find({ key: 'last-prompt' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'toggle' })
  expect(await ui.find({ key: 'last-prompt' })).toBeUndefined()
  await ui.press({ key: 'toggle' })
  await ui.press({ key: 'last-prompt' })
  await ui.unmount()
  return toasts
}

test('the pane ends with the last prompt, and pressing it scrolls to the prompt row', async ($, on) => {
  const toasts = await lastPromptPane($, on, [USER_ROW('row-1', '請更新功能：\n將最後一次的 prompt 列在底下', 'composer')])
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toStartWith('無法捲動到這則 prompt：')
})

test('pressing the last prompt says so when no prompt row was drawn', async ($, on) => {
  const toasts = await lastPromptPane($, on, [USER_ROW('row-2', '背景任務完成', 'task-notification')])
  expect(toasts).toEqual(['找不到這則 prompt 在對話中的位置'])
})

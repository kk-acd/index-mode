/**
 * INDEX 规范模式 —— Host plugin.
 *
 * Only sessions composed from the `index` agent preset see anything this
 * plugin contributes:
 *
 * 1. A short system-prompt section with the workspace-archive rules. It tells
 *    the Agent to read the current workspace's INDEX.md on demand instead of
 *    injecting the whole index into every request (avoids the recurring token
 *    cost of a runtime-context snapshot, especially when INDEX.md changes).
 * 2. A post-write audit that attaches a short reminder (via the standard
 *    `additionalContexts` mechanism) when a write leaves INDEX.md out of
 *    sync — an unindexed top-level entry, a stale file count, a task folder
 *    without README.md or an outside source that was not copied in.
 *
 * Everything is behaviour-by-prompt on top of the normal filesystem tools;
 * the plugin never edits, moves or renames workspace files itself.
 *
 * @module @local/dsh-index-mode
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** The preset id whose Sessions this plugin serves. */
const PRESET_ID = 'index'
/** The workspace file convention read by this mode. */
const INDEX_FILE = 'INDEX.md'
/** Index reads for the write audit stop at this many JS characters. */
const MAX_INDEX_CHARS = 24000
/** At most one audit reminder per agent in this window. */
const REMINDER_INTERVAL_MS = 20000

/** Required services: the preset registry and the prompt registry. */
export const inject = ['agentPresets', 'systemPrompt']

const RULES = [
  '## 工作区文件规范（INDEX.md 模式）',
  '',
  '保存前先 `read` 工作区根目录的 `INDEX.md`（同一任务读过且未改动可不重读），按它和所指任务 README 的约定保存；若没有 `INDEX.md`，先按下列约定建立；不套用其它项目的目录名。',
  '- 新任务建 `YYYY-MM-DD_<任务短名>` 顶层目录；产物不放工作区根目录。任务目录内放成品、源脚本与 `README.md`，工具链和中间稿放子目录；沿用 README 的成品／源脚本／重新生成等小节，写完同步。',
  '- **外部源文件入区**：工作区外的源文件首次使用前原样复制到任务目录的 `源文件/`（保留原文件名；只复制、不动原件；重名另起不冲突名；已有输入目录约定则沿用）。README 记原路径和副本相对路径，脚本只依赖工作区内副本。',
  '- 维护索引：任务目录内新增、删除、改名或复制后，按 `INDEX.md` 表格的列与顺序更新「主要成品」「文件数」（该目录递归常规文件数）；新任务加一行，无关行不动。',
  '- 文件名沿用相邻同类约定；`INDEX.md` 标明不是任务产物的目录/文件不动、不计入任务表。用户明确指定的保存位置/命名优先，不为凑规范破坏已有内容。',
  '',
  '保存后自查：README、外部源文件副本、INDEX.md 行与文件数。',
].join('\n')

/** Answer the preset that is actually in effect for one Session. */
function presetOf(ctx, session) {
  try {
    return ctx.agentPresets.presetForSession(session) ?? session?.header?.agentPreset ?? null
  } catch {
    return session?.header?.agentPreset ?? null
  }
}

/** True when this Session (or inherited child Session) runs in INDEX mode. */
function isIndexSession(ctx, session) {
  return session !== undefined && presetOf(ctx, session) === PRESET_ID
}

/** The Session's working directory, read without filesystem I/O. */
function workspaceOf(ctx, session) {
  try {
    return ctx.get('workingDirectory')?.get?.(session) ?? session?.header?.cwd
  } catch {
    return session?.header?.cwd
  }
}

/** Read `<workspace>/INDEX.md`, tolerating absence and oversized files. */
function readIndex(cwd) {
  const file = join(cwd, INDEX_FILE)
  try {
    const info = statSync(file)
    if (!info.isFile()) return { state: 'missing' }
    const text = readFileSync(file, 'utf8')
    if (text.length > MAX_INDEX_CHARS) {
      return { state: 'truncated', text: text.slice(0, MAX_INDEX_CHARS), total: text.length }
    }
    return { state: 'ok', text }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { state: 'missing' }
    return { state: 'error', message: String(error?.message ?? error) }
  }
}

/** Parse the folder table: `| folder | main deliverable | file count |`. */
function parseIndexTable(text) {
  const entries = new Map()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('|') || !line.endsWith('|')) continue
    const cells = line.slice(1, -1).split('|').map(cell => cell.trim())
    if (cells.length !== 3) continue
    const countText = cells[2].replace(/,/g, '')
    if (!/^\d+$/.test(countText)) continue
    const folder = cells[0].replace(/^`+|`+$/g, '').trim().replace(/[\\/]+$/, '')
    if (folder === '' || /[\\/]/.test(folder)) continue
    entries.set(folder, Number(countText))
  }
  return entries
}

/** Recursive regular-file count; null when the directory is unreadable. */
function countFiles(dir) {
  let dirents
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  let count = 0
  for (const entry of dirents) {
    if (entry.isDirectory()) {
      const nested = countFiles(join(dir, entry.name))
      if (nested === null) return null
      count += nested
    } else if (entry.isFile()) {
      count += 1
    }
  }
  return count
}

/** Paths a first-party filesystem mutation call is about to touch. */
function mutatedPaths(exec) {
  const args = exec?.arguments
  if (exec?.name === 'write' || exec?.name === 'edit') {
    return typeof args?.file_path === 'string' ? [args.file_path] : []
  }
  if (exec?.name === 'apply_patch') {
    const patch = typeof args?.input === 'string' ? args.input : typeof args === 'string' ? args : ''
    const paths = []
    for (const line of patch.split(/\r?\n/)) {
      const matched = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
      if (matched !== null) paths.push(matched[1].trim())
    }
    return paths
  }
  return []
}

/** Workspace-relative path using forward slashes; null outside the workspace. */
function relativeToWorkspace(cwd, filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null
  let absolute
  try {
    absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath)
  } catch {
    return null
  }
  const rel = relative(cwd, absolute)
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/**
 * Absolute source paths a task README still points at outside the workspace.
 * Runtime/tooling paths (DSH's bundled Python, the app install, site-packages)
 * are not task inputs, so they are ignored.
 */
function externalSourcePaths(text, cwd) {
  const found = new Set()
  const pattern = /(?<![A-Za-z])[A-Za-z]:[\\/][^\s`'"<>|]+/g
  for (const match of text.matchAll(pattern)) {
    const raw = match[0].replace(/[)\]}>,，。；;：:]+$/u, '')
    if (raw.length < 4) continue
    const lower = raw.toLowerCase().replaceAll('/', '\\')
    if (lower.includes('dsh-runtimes') || lower.includes('programs\\deepseek harness')
      || lower.includes('site-packages') || lower.includes('\\.dsh\\') || lower.includes('\\windows\\')) continue
    let absolute
    try {
      absolute = resolve(raw)
    } catch {
      continue
    }
    const rel = relative(cwd, absolute)
    if (rel === '' || rel === '..' || (!rel.startsWith('..' + sep) && !isAbsolute(rel))) continue
    found.add(raw)
  }
  return [...found]
}

/** A plain durable UserMessage for the standard additionalContexts channel. */
function noticeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'index-mode', form: 'notice', summary: 'INDEX 规范检查提醒' },
  }
}

/**
 * Register the prompt contributions and the write audit.
 * @param ctx - the Host plugin context.
 */
export function apply(ctx) {
  const lastReminder = new WeakMap()
  /** exec.token -> workspace snapshot taken before a fs tool runs. */
  const pending = new Map()

  ctx.systemPrompt.section({
    name: 'index-mode:workspace-rules',
    order: 400,
    text: context => isIndexSession(ctx, context?.session) ? RULES : '',
    interpolate: false,
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const agent = exec?.agent
      if (agent && isIndexSession(ctx, agent.session) && mutatedPaths(exec).length > 0) {
        const cwd = workspaceOf(ctx, agent.session)
        if (typeof cwd === 'string') {
          const before = new Map()
          for (const raw of mutatedPaths(exec)) {
            const rel = relativeToWorkspace(cwd, raw)
            if (rel === null) continue
            const parts = rel.split('/')
            if (parts.length < 2) continue
            if (before.has(parts[0])) continue
            try {
              before.set(parts[0], statSync(join(cwd, parts[0])).isDirectory() ? countFiles(join(cwd, parts[0])) : null)
            } catch {
              before.set(parts[0], null)
            }
          }
          pending.set(exec.token, { cwd, before })
        }
      }
    } catch {
      // Policy advice must never break a tool call.
    }
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      const snapshot = pending.get(exec?.token)
      pending.delete(exec?.token)
      if (decision?.kind !== 'accept' || result?.isError === true) return decision
      const agent = exec?.agent
      if (!agent || !isIndexSession(ctx, agent.session)) return decision
      const paths = mutatedPaths(exec)
      if (paths.length === 0) return decision
      const cwd = snapshot?.cwd ?? workspaceOf(ctx, agent.session)
      if (typeof cwd !== 'string') return decision
      const relatives = [...new Set(paths.map(p => relativeToWorkspace(cwd, p)).filter(p => p !== null))]
      if (relatives.length === 0) return decision

      const index = readIndex(cwd)
      /** @type {string[]} */
      const notes = []

      if (index.state === 'missing') {
        const touched = relatives.filter(rel => rel !== INDEX_FILE)
        if (touched.length > 0) {
          notes.push('当前工作区还没有 INDEX.md。→ 首次归档时建立它：默认用 `YYYY-MM-DD_<任务短名>` 顶层任务目录，任务内放成品、源脚本与 README.md，并在根 INDEX.md 用「文件夹｜主要成品｜文件数」表格登记。')
        }
      } else if (index.state === 'ok' || index.state === 'truncated') {
        const entries = parseIndexTable(index.text)
        const text = index.text
        /** Avoid repeating one message for the same top-level folder. */
        const seen = new Set()
        for (const rel of relatives) {
          if (rel === INDEX_FILE) continue
          const parts = rel.split('/')
          const top = parts[0]
          if (seen.has(top)) continue
          seen.add(top)
          // Hidden dot entries are tooling state, not archive content.
          if (top.startsWith('.')) continue
          if (parts.length === 1) {
            notes.push('把文件直接保存在了工作区根目录：`' + rel + '`。→ 按 INDEX.md 约定放进已有任务目录，或新建 `YYYY-MM-DD_任务名` 任务目录；同步 README 与 INDEX.md 表。')
            continue
          }
          if (entries.has(top)) {
            const topDir = join(cwd, top)
            let hasReadme = false
            try {
              hasReadme = statSync(join(topDir, 'README.md')).isFile()
            } catch {
              hasReadme = false
            }
            if (!hasReadme && rel !== top + '/README.md') {
              notes.push('任务目录 `' + top + '/` 缺少 README.md。→ 按 INDEX.md 约定补上 README（成品、源脚本、重新生成方法）。')
            }
            // A README that still names an outside source path is a strong
            // hint that the original was not copied into `源文件/` yet.
            if (hasReadme) {
              const sourceCount = countFiles(join(topDir, '源文件'))
              if (sourceCount === null || sourceCount === 0) {
                let readmeText = ''
                try {
                  readmeText = readFileSync(join(topDir, 'README.md'), 'utf8')
                } catch {
                  readmeText = ''
                }
                const external = externalSourcePaths(readmeText, cwd)
                if (external.length > 0) {
                  notes.push('README 引用了工作区外的路径 `' + external[0] + '`' + (external.length > 1 ? ' 等' : '') + '，但 `' + top + '/源文件/` 里还没有副本。→ 若它是任务源文件，请原样复制到 `' + top + '/源文件/`（保留文件名），README 记原路径并用相对路径重跑；复制后同步 INDEX.md 文件数。')
                }
              }
            }
            const before = snapshot?.before?.get(top)
            const after = countFiles(topDir)
            if (after !== null && before !== undefined && before !== after) {
              const listed = entries.get(top)
              notes.push('目录 `' + top + '/` 的文件数已从 ' + (before === null ? 0 : before) + ' 变为 ' + after + '（INDEX.md 该行当前写 ' + listed + '）。→ 把根 INDEX.md 这张表的「文件数」改为 ' + after + '，并同步该目录 README。')
            }
          } else if (!text.includes(top)) {
            // Not in the table and never mentioned in INDEX.md: either a new
            // task folder or a non-task directory that should be documented.
            notes.push('顶层目录 `' + top + '/` 没有登记在 INDEX.md 的任务表里。→ 若它是本任务的新目录，请补 INDEX.md 行（文件夹｜主要成品｜文件数）；若是非任务目录，请在 INDEX.md 说明并勿计入任务表。')
          }
        }
      }

      if (notes.length === 0) return decision
      const now = Date.now()
      if (now - (lastReminder.get(agent) ?? 0) < REMINDER_INTERVAL_MS) return decision
      lastReminder.set(agent, now)
      const text = [
        '<system-reminder>',
        '【INDEX 规范模式 · 保存后自查】',
        ...notes.map(note => '- ' + note),
        '请在下一次保存或收尾前按当前工作区 INDEX.md 处理这些事项；INDEX.md 与 README 也是交付的一部分。',
        '</system-reminder>',
      ].join('\n')
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), noticeMessage(text)],
      }
    } catch {
      return decision
    }
  })
}

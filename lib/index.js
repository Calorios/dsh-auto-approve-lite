// dsh-auto-approve-lite — Host half: the three approval tiers.
//
// The browser half owns the switch, the floating card, the record page and the
// settings page; this half owns the decision. A conversation is "armed" at one
// tier, and `tools/pre-execute` checks every call against that tier:
//
//   covered by the tier  → return `next()` (the normal pipeline decides:
//                          other plugins, the file sandbox, everything keeps
//                          working exactly as before);
//   outside the tier     → return an `ask` whose display reason starts with
//                          ⛔, so the browser half refuses to auto-answer it
//                          and the shipped approval card explains WHY.
//
// The tiers only talk about where a write lands and whether a command leaves
// this machine:
//
//   low     只读工具、web 搜索/抓取、工作区内的读写、下载到工作区内 → 不问
//   medium  再加工作区外的写入、联网 / 安装 / 发布 / 下载到工作区外 → 不问
//   high    破坏性、系统级命令也放行                            → 不问
//
// Nothing here changes policy, presets, sandbox modes or tools: it only
// narrows what may run without a human decision.
//
// Two more things live here because only the Host can see them:
//
//   the journal  every gated call with its full command line, so the browser
//                half can show WHAT ran, not just which tool ran;
//   the rules    user rules layered on top of the built-in table, editable in
//                the browser half's settings page (ask beats allow; recognized
//                dangerous commands and sensitive reads still require high).

import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, basename, dirname, isAbsolute, resolve, sep } from 'node:path'

/** Opt-in diagnostic trail: written only when AUTO_APPROVE_LITE_DEBUG is set. */
const DEBUG_PATH = join(homedir(), '.dsh', 'auto-approve-lite', 'debug.log')

/**
 * Append one diagnostic line, never failing the caller.
 * @param parts - words to record.
 */
function debug (...parts) {
  const flag = process.env.AUTO_APPROVE_LITE_DEBUG
  if (flag === undefined || flag === '' || flag === '0' || flag === 'false') return
  try {
    mkdirSync(dirname(DEBUG_PATH), { recursive: true })
    appendFileSync(DEBUG_PATH, `${new Date().toISOString()} ${parts.join(' ')}\n`)
  } catch {}
}

export const name = 'dsh-auto-approve-lite'

export const inject = ['tools', 'commands', 'approval']

/** The three tiers, cheapest first. */
const LEVELS = ['low', 'medium', 'high']
const TIER_INDEX = { low: 0, medium: 1, high: 2 }
const TIER_LABEL = { low: '低（工作区内）', medium: '中（工作区外与联网）', high: '高（完全放开）' }
/** Every reason the browser half must NOT auto-answer starts with this. */
const MARK = '⛔ '

/** Tools that only read, plus the web tools: never gated at any tier. */
const READ_TOOLS = new Set([
  'read', 'glob', 'grep', 'ls', 'list', 'tree', 'search', 'todo', 'todo_write',
  'web_search', 'web_fetch', 'job_list', 'job_output', 'list_agents',
  'list_subagent_models', 'working_directory', 'acp_status', 'search_context',
  'get_goal', 'skill', 'ask_user_question',
])
/** Tools that write a file the model named: low inside the workspace, medium outside. */
const WRITE_TOOLS = new Set(['write', 'edit', 'patch', 'apply_patch', 'multiedit', 'notebook_edit', 'delete_file'])
/** Tools that change the app itself (profiles, plugins, schedules) rather than the workspace. */
const TOOL_OUTSIDE = new Set(['plugin_manager', 'schedule_create', 'schedule_edit'])
/** Tools that run a shell command line. */
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'sh', 'powershell', 'zsh', 'exec', 'terminal'])

/** Destructive or system-level: only the top tier may run these unattended. */
const DANGER_RULES = [
  [/\brmdir\s+\/s\b/i, '递归删除目录（rmdir /s）'],
  [/\bdel\s+\/[sfq]/i, '强制删除文件（del /f）'],
  [/\bformat\s+[a-z]:/i, '格式化磁盘'],
  [/\bmkfs(\.|\s|$)/i, '格式化文件系统'],
  [/\bdd\s+if=/i, 'dd 写盘'],
  [/\b(shutdown|reboot|halt|poweroff)\b/i, '关机 / 重启'],
  [/\breg\s+delete\b/i, '删除注册表项'],
  [/\b(taskkill|stop-process|kill\s+-9)\b/i, '强制结束进程'],
  [/\bsudo\b/i, 'sudo 提权'],
  [/\bgit\s+push\b[^\n]*(--force|-f\b)/i, 'git 强制推送'],
  [/\bgit\s+reset\s+--hard\b/i, 'git 硬重置'],
  [/\bgit\s+clean\s+-[a-z]*f/i, 'git 强制清理'],
  [/\b(chmod|chown)\s+(-R\s+)?(777|000)\b/i, '危险权限位'],
  [/--no-preserve-root/i, '删除根目录'],
  [/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell|node|python)\b/i, '下载即执行'],
  [/\bremove-item\b[^\n]*(-recurse[^\n]*-force|-force[^\n]*-recurse)/i, '递归强制删除（Remove-Item -Recurse -Force）'],
  [/\b(clear-disk|format-volume|initialize-disk|remove-partition|stop-computer|restart-computer)\b/i, '磁盘 / 电源操作'],
  [/\bset-executionpolicy\b/i, '修改执行策略'],
]
/** Talks to another machine or a remote service: the middle tier already covers it. */
const NETWORK_RULES = [
  [/\bssh(?:\.exe)?\s|\bscp(?:\.exe)?\s|\bsftp(?:\.exe)?\s|\brsync\s|\btelnet\s|\bftp\s/i, '远程登录 / 传文件'],
  [/\b(curl|wget)\b/, '网络请求'],
  [/\bgit\s+(push|pull|fetch|clone|submodule|remote\s+(add|set-url|update|remove))\b/, 'git 访问远程仓库'],
  [/\b(npm|pnpm|yarn|bun)\s+(install|add|i|ci|publish|unpublish|login|logout)\b/, 'npm 安装 / 发布'],
  [/\b(pip|pip3|uv|poetry|conda)\s+(install|add|sync|lock)\b/, 'Python 包安装'],
  [/\bgo\s+(get|mod\s+download)\b|\bcargo\s+(fetch|install)\b|\bcomposer\s+(install|require)\b/, '拉取依赖'],
  [/\b(gh|aws|gcloud|az|kubectl|helm|terraform|vercel|netlify)\b/, '外部服务命令'],
  [/\b(docker|podman)\s+(push|login|pull)\b/, '镜像传输'],
]
/** Commands whose trailing words are file targets. */
const WRITE_COMMANDS = new Set([
  'mkdir', 'md', 'touch', 'mv', 'move', 'cp', 'copy', 'rm', 'del', 'erase', 'rmdir', 'rd',
  'tee', 'truncate', 'ln', 'mklink', 'tar', 'unzip', 'zip', 'expand', 'rename', 'ren',
  'chmod', 'chown', 'attrib', 'icacls', 'takeown', 'patch',
  'set-content', 'add-content', 'clear-content', 'out-file', 'new-item', 'remove-item',
  'copy-item', 'move-item', 'rename-item', 'set-itemproperty', 'new-itemproperty',
  'remove-itemproperty', 'expand-archive', 'compress-archive', 'clear-recyclebin',
])
/** Commands that only read. */
const READ_COMMANDS = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'ag', 'ack', 'find', 'fd',
  'pwd', 'echo', 'printf', 'which', 'where', 'whereis', 'stat', 'file', 'du', 'df', 'tree',
  'date', 'time', 'whoami', 'hostname', 'uname', 'env', 'printenv', 'id', 'groups', 'lsblk',
  'sort', 'uniq', 'cut', 'tr', 'awk', 'jq', 'diff', 'cmp', 'comm', 'basename', 'dirname',
  'realpath', 'readlink', 'md5sum', 'sha256sum', 'checksum', 'sleep', 'man', 'help', 'history',
  'cd', 'pushd', 'popd', 'set-location', 'get-location', 'chdir',
  'get-content', 'get-childitem', 'get-item', 'get-itemproperty', 'test-path', 'resolve-path',
  'select-string', 'measure-object', 'get-process', 'get-service', 'get-command', 'get-module',
  'get-help', 'get-date', 'get-host', 'get-member', 'get-history', 'get-alias', 'get-variable',
  'get-psdrive', 'get-acl', 'get-filehash', 'convertto-json', 'convertfrom-json', 'format-table',
  'sort-object', 'where-object', 'select-object', 'group-object', 'compare-object', 'join-path',
  'split-path', 'convert-path', 'start-sleep', 'write-output', 'write-host', 'out-string',
  'findstr', 'select', 'more', 'stat', 'ss', 'netstat', 'ipconfig', 'systeminfo', 'tasklist',
])
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'branch', 'remote', 'tag', 'describe', 'blame', 'shortlog', 'rev-parse', 'ls-files'])
const GIT_WRITE = new Set(['add', 'commit', 'stash', 'switch', 'checkout', 'restore', 'merge', 'rebase', 'cherry-pick', 'reset', 'clean', 'init', 'tag', 'rm', 'mv', 'apply', 'am'])

/**
 * The class of one command line, translated to the tier it needs.
 * `reads` never ask; `inside`/`outside` split writes by their target;
 * `network` covers anything that leaves this machine; `danger` is last resort.
 */
const NEED = { read: 0, inside: 0, outside: 1, network: 1, unknown: 2, sensitive: 2, danger: 2 }

/**
 * Paths whose contents are never just "a file": credentials, keys, and the OS.
 * Reading them is held even though reading is otherwise free.
 */
const SENSITIVE_PATH = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.docker([\\/]|$)/i,
  /(^|[\\/])\.config[\\/](gcloud|gh)([\\/]|$)/i,
  /(^|[\\/])\.dsh([\\/]|$)/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.git-credentials$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.pypirc$/i,
  /(^|[\\/])\.credentials$/i,
  /(^|[\\/])(secrets?|credentials?|tokens?)([\\/]|\.|$)/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])(\.env(\..+)?)$/i,
  /^[a-z]:[\\/](windows|program files|program files \(x86\)|programdata)([\\/]|$)/i,
  /^[\\/](etc|root|var[\\/]lib|boot|sys|proc)([\\/]|$)/i,
]

// Resolve links in the existing prefix even if the requested leaf is missing.
function realPathOf (path) {
  let candidate = resolve(path)
  const suffix = []
  while (true) {
    try {
      return resolve(realpathSync.native(candidate), ...suffix)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return candidate
      const parent = dirname(candidate)
      if (parent === candidate) return candidate
      suffix.unshift(basename(candidate))
      candidate = parent
    }
  }
}

function isSensitivePath (path) {
  const lexical = resolve(path)
  const canonical = realPathOf(lexical)
  return SENSITIVE_PATH.some(pattern => pattern.test(lexical) || pattern.test(canonical))
}

/**
 * Normalize one path against the workspace root.
 * @param root - absolute workspace root.
 * @param raw - the path as written by the model.
 * @returns absolute path, or undefined when it is not path-like.
 */
function absoluteOf (root, raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim().replace(/^["']|["']$/g, '')
  if (text === '') return undefined
  const expanded = text === '~' ? homedir() : text.startsWith('~/') || text.startsWith('~\\') ? resolve(homedir(), text.slice(2)) : text
  if (isAbsolute(expanded)) return resolve(expanded)
  if (text === '.' || text === '..' || text.startsWith('./') || text.startsWith('.\\') || text.startsWith('../') || text.startsWith('..\\')) {
    return resolve(root, expanded)
  }
  return undefined
}

/**
 * Whether a path stays inside the workspace root.
 * @param root - absolute workspace root.
 * @param path - absolute candidate.
 * @returns true when the candidate is the root or lives under it.
 */
function inside (root, path) {
  if (path === undefined) return true
  const comparePath = value => process.platform === 'win32' ? value.toLowerCase() : value
  const canonicalRoot = comparePath(trimEnd(realPathOf(root)))
  const canonicalPath = comparePath(trimEnd(realPathOf(path)))
  return canonicalPath === canonicalRoot
    || canonicalPath.startsWith(canonicalRoot + sep)
    || canonicalPath.startsWith(canonicalRoot + '/')
}

/**
 * Resolve a path and drop trailing separators.
 * @param path - any path string.
 * @returns the resolved path without a trailing separator.
 */
function trimEnd (path) {
  let text = resolve(path)
  while (text.length > 1 && (text.endsWith(sep) || text.endsWith('/'))) text = text.slice(0, -1)
  return text
}

/**
 * The place a download command will write to, when that place is knowable.
 * `undefined` means "not a recognised download" — the network rules decide.
 * A download that lands inside the workspace is a workspace write, so the low
 * tier already covers it; one that lands outside needs the middle tier.
 * @param segment - one shell command.
 * @param base - current command working directory.
 * @returns absolute target paths, or undefined when this is not a download.
 */
function downloadTargets (segment, base) {
  const words = shellWords(segment)
  const head = String(words[0] ?? '').toLowerCase()
  const flagValue = (...names) => {
    for (let index = 1; index < words.length - 1; index++) {
      if (names.includes(words[index])) return words[index + 1]
    }
    return undefined
  }
  const at = (raw) => {
    if (typeof raw !== 'string' || raw === '') return undefined
    const absolute = absoluteOf(base, raw)
    return absolute === undefined ? resolve(base, raw) : absolute
  }

  if (head === 'curl') {
    const out = flagValue('-o', '--output')
    if (out !== undefined) return [at(out)]
    const dir = flagValue('--output-dir')
    if (dir !== undefined) return [at(dir)]
    if (words.some(word => /^-[a-zA-Z]*O/.test(word))) return [at('.')]
    return undefined
  }
  if (head === 'wget') {
    const out = flagValue('-O', '--output-document')
    if (out !== undefined) return [at(out)]
    const dir = flagValue('-P', '--directory-prefix')
    if (dir !== undefined) return [at(dir)]
    return words.length > 1 ? [at('.')] : undefined
  }
  if (head === 'aria2c') {
    const out = flagValue('-o', '--out')
    if (out !== undefined) return [at(out)]
    const dir = flagValue('-d', '--dir')
    return [dir !== undefined ? at(dir) : at('.')]
  }
  if (head === 'git') {
    const sub = String(words[1] ?? '').toLowerCase()
    if (sub === 'clone') {
      const operands = words.slice(2).filter(word => !word.startsWith('-'))
      const named = operands[1]
      const derived = operands[0] === undefined
        ? undefined
        : operands[0].replace(/\.git$/, '').split(/[\\/]/).pop()
      return [at(named ?? derived ?? '.')]
    }
    if (sub === 'pull' || sub === 'fetch' || sub === 'submodule') return [at('.')]
    return undefined
  }
  if (/^(npm|pnpm|yarn|bun)$/.test(head)) {
    const sub = String(words[1] ?? '').toLowerCase()
    if (!['install', 'add', 'i', 'ci'].includes(sub)) return undefined
    if (words.some(word => word === '-g' || word === '--global')) return [homedir()]
    const prefix = flagValue('--prefix', '--dir', '--cwd')
    return [prefix !== undefined ? at(prefix) : at('.')]
  }
  if (/^(pip|pip3|uv|poetry|conda)$/.test(head)) {
    const target = flagValue('--target', '-t')
    return target !== undefined ? [at(target)] : undefined
  }
  if (head === 'gh') {
    const dir = flagValue('-D', '--dir')
    if (dir !== undefined) return [at(dir)]
    if (words[2] === 'clone' || segment.includes('repo clone')) {
      const operands = words.slice(3).filter(word => !word.startsWith('-'))
      return [at(operands[1] ?? (operands[0] === undefined ? '.' : operands[0].split('/').pop()))]
    }
    return undefined
  }
  if (head === 'invoke-webrequest' || head === 'iwr') {
    const out = flagValue('-OutFile')
    if (out !== undefined) return [at(out)]
    const dir = flagValue('-OutDir')
    return dir !== undefined ? [at(dir)] : undefined
  }
  return undefined
}

/** Writes the OS throws away: never a workspace target. */
const SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', 'nul', 'nul:', '$null', 'con'])

/** Shells that take a script string; the classifier recurses into it. */
const NESTED_SCRIPT = /^(?:bash|sh|zsh|dash|fish|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-c|-Command|\/c|\/k)\s+(.+)$/i
const EXEC_INTERPRETER = /^(?:bash|sh|zsh|dash|fish|pwsh|powershell|cmd|node|deno|python[\d.]*|perl|ruby|php)(?:\.exe)?$/i
const INLINE_FLAG = /^(?:-c|--command|-command|-e|--eval|--execute|-e[nc]\w*|-ec|\/c|\/k)(?:=|:|$)/i

// Lexical words only. Keep quoted paths with spaces together; this does not evaluate shell syntax.
function shellWords (text) {
  return (text.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/gs) ?? []).map(stripQuotes)
}

function forcedRecursiveRemove (head, args) {
  if (head !== 'rm') return false
  let recursive = false
  let force = false
  for (const word of args) {
    if (word === '--') break
    if (word === '--recursive' || /^-[a-z]*r[a-z]*$/i.test(word)) recursive = true
    if (word === '--force' || /^-[a-z]*f[a-z]*$/i.test(word)) force = true
  }
  return recursive && force
}

/**
 * Drop one layer of quotes.
 * @param word - a shell word.
 * @returns the word without surrounding quotes.
 */
function stripQuotes (word) {
  return String(word ?? '').replace(/^(["'])(.*)\1$/, '$2')
}

/**
 * The script a shell wrapper is about to run, when it takes one.
 * `bash -c '<script>'`, `pwsh -Command '<script>'`, `cmd /c ...`, `node -e ...`.
 * @param segment - one shell command.
 * @returns the nested script, or undefined when this is not a wrapper.
 */
function nestedScript (segment) {
  const match = NESTED_SCRIPT.exec(segment.trim())
  return match === null ? undefined : stripQuotes(match[1]).trim()
}

/**
 * Split a command line on the shell separators, ignoring ones inside quotes.
 * @param text - the raw command line.
 * @returns the trimmed segments.
 */
function splitSegments (text) {
  const source = String(text ?? '')
  const out = []
  let current = ''
  let quote = ''
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if (ch === '\n' || ch === ';') { out.push(current); current = ''; continue }
    if (ch === '|') {
      out.push(current)
      current = ''
      if (source[index + 1] === '|') index += 1
      continue
    }
    if (ch === '&') {
      // Keep the PowerShell call operator and descriptor redirects intact.
      const next = source[index + 1]
      if (next === '&' || (current.trim() !== '' && !/[<>]$/.test(current) && next !== '>')) {
        out.push(current)
        current = ''
        if (next === '&') index += 1
        continue
      }
    }
    current += ch
  }
  out.push(current)
  return out.map(part => part.trim()).filter(Boolean)
}

/**
 * Classify a whole command line: the strictest need among its segments wins.
 * @param text - the command line the model asked for.
 * @param root - absolute workspace root.
 * @param startBase - directory the line starts in (defaults to the root).
 * @returns the strictest need class and a human-readable hit.
 */
function classifyCommand (text, root, startBase = root) {
  for (const [pattern, label] of DANGER_RULES) if (pattern.test(String(text))) return { need: 'danger', hit: label }
  const raw = splitSegments(text)
  const assignments = new Map()
  let base = startBase
  let worst = { need: 'read', hit: '' }
  for (const segment of raw) {
    // Only literal assignments are inert. A bare name on a PowerShell RHS can invoke a command.
    const literal = /^\$([\w:.]+)\s*=\s*(?:"([^"$`]*)"|'([^']*)'|(-?\d+|\$(?:true|false|null)))\s*$/i.exec(segment)
    if (literal !== null) {
      assignments.set(literal[1].toLowerCase(), literal[2] ?? literal[3] ?? '')
      continue
    }
    const one = classifySegment(segment, base, root, assignments)
    if (NEED[one.need] > NEED[worst.need] ||
        (NEED[one.need] === NEED[worst.need] && ['sensitive', 'danger'].includes(one.need))) worst = one
    const cd = /^(?:cd|set-location|pushd|chdir)\s+(?:-literalpath\s+|-path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s-]\S*))\s*$/i.exec(segment)
    if (cd !== null) {
      const target = cd[1] ?? cd[2] ?? cd[3]
      base = absoluteOf(base, target) ?? resolve(base, target)
    }
  }
  return worst
}

/**
 * Classify a single command segment (no pipes / separators left).
 * @param segment - one shell command.
 * @param base - directory relative paths resolve against.
 * @param root - absolute workspace root.
 * @returns the need class of that segment.
 */
function classifySegment (segment, base, root, assignments = new Map()) {
  for (const [pattern, label] of DANGER_RULES) if (pattern.test(segment)) return { need: 'danger', hit: label }

  const words = shellWords(segment)
  const programName = word => basename(word.replaceAll('\\', '/')).toLowerCase()
  let head = programName(words[0] ?? '').replace(/\.exe$/, '')
  let rest = words.slice(1)
  // Substitution and computed PowerShell assignment may execute their right-hand side.
  if (/\$\(|`[^`\n]+`|^\$[\w:.]+\s*=(?!=)/.test(segment.replace(/'[^']*'/g, ''))) {
    return { need: 'unknown', hit: '动态表达式' }
  }
  // A bare PowerShell literal prints a string; a quoted executable with arguments does not match.
  if (/^(?:"[^"]*"|'[^']*')$/.test(segment)) return { need: 'read', hit: '字符串' }
  const nested = nestedScript(segment)
  if (nested !== undefined) {
    const inner = classifyCommand(nested, root, base)
    return { need: inner.need, hit: `内嵌命令：${inner.hit}` }
  }
  // `& $exe args` / `. script': PowerShell's call and dot-source operators are
  // not the command themselves — the program after them is.
  if ((head === '&' || head === '.') && rest.length > 0) {
    let target = rest[0]
    rest = rest.slice(1)
    if (target.startsWith('$')) {
      target = assignments.get(target.slice(1).toLowerCase())
      if (!target || !/^(?:[A-Za-z]:)?[\w./\\-]+$/.test(target)) return { need: 'unknown', hit: '调用变量里的命令' }
    }
    if (/[{}()]/.test(target)) return { need: 'unknown', hit: '动态调用' }
    head = programName(target).replace(/\.exe$/, '')
  }
  // Git resolves -C relative to the directory set by the preceding -C.
  while (head === 'git' && rest[0] === '-C' && rest[1] !== undefined) {
    base = absoluteOf(base, rest[1]) ?? resolve(base, rest[1])
    rest = rest.slice(2)
  }
  if (head === 'xargs' && rest.length > 0) {
    head = programName(rest[0]).replace(/\.exe$/, '')
    rest = rest.slice(1)
  }
  if (forcedRecursiveRemove(head, rest)) return { need: 'danger', hit: '递归强制删除（rm）' }
  if (EXEC_INTERPRETER.test(head) && rest.some(word => INLINE_FLAG.test(word))) {
    return { need: 'unknown', hit: '内联或编码命令' }
  }
  const normalized = [head, ...rest].join(' ')
  for (const [pattern, label] of DANGER_RULES) if (pattern.test(normalized)) return { need: 'danger', hit: label }
  // Preserve quoting for download arguments, such as destination paths with spaces.
  const downloads = downloadTargets(segment, base)
  // From here the question is how far this line reaches, not whether the command
  // name is on a list: an unfamiliar command that only touches the workspace is
  // still workspace-local work.
  const pathAt = (raw) => {
    if (typeof raw !== 'string' || raw === '' || raw.startsWith('-')) return undefined
    return absoluteOf(base, raw) ?? resolve(base, raw)
  }
  const looksLikePath = (word) => {
    if (word === '' || word.startsWith('-') || word.includes('://')) return false
    if (/^\d*>&?\d*$/.test(word)) return false
    if (/^[A-Za-z]:[\\/]/.test(word) || /^\\\\/.test(word)) return true
    if (/^~[\\/]/.test(word) || word.startsWith('./') || word.startsWith('../')) return true
    if (/^[\\/]/.test(word)) return true
    return /[\\/]/.test(word)
  }

  const paths = new Set()
  const redirects = new Set()
  const redirectPattern = /"[^"]*"|'[^']*'|([<>])\1?\s*("[^"]+"|'[^']+'|[^\s&|;<>]+)/g
  for (const match of segment.matchAll(redirectPattern)) {
    if (match[2] === undefined) continue
    const target = stripQuotes(match[2])
    if (SINKS.has(target.toLowerCase())) continue
    if (match[1] === '<') paths.add(target)
    else redirects.add(target)
  }
  const gitSub = head === 'git' ? rest[0]?.toLowerCase() : undefined
  const configArgs = gitSub === 'config' ? rest.slice(1) : []
  const configRead = configArgs.some(word => /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l)$/.test(word))
  const knownRead = READ_COMMANDS.has(head) || (head === 'git' && (gitSub === undefined || GIT_READ.has(gitSub) || configRead))
  const gitFile = configArgs.findIndex(word => word === '-f' || word === '--file')
  const configPath = gitFile === -1
    ? configArgs.find(word => word.startsWith('--file='))?.slice('--file='.length)
    : configArgs[gitFile + 1]
  if (configPath) paths.add(configPath)
  for (const word of rest) {
    if ((looksLikePath(word) || (knownRead && !word.startsWith('-'))) && !SINKS.has(word.toLowerCase())) paths.add(word)
  }
  if (WRITE_COMMANDS.has(head)) {
    const target = rest.find(word => !word.startsWith('-'))
    if (target !== undefined) paths.add(target)
  }
  const secret = [...paths, ...redirects].map(pathAt).find(path => path !== undefined && isSensitivePath(path))
  if (secret !== undefined) return { need: 'sensitive', hit: secret }
  if (!configRead && configArgs.some(word => /^--(?:global|system)$/.test(word))) {
    return { need: 'outside', hit: 'Git 全局或系统配置' }
  }
  const externalRedirect = [...redirects].find(word => !inside(root, pathAt(word)))
  if (externalRedirect !== undefined) return { need: 'outside', hit: externalRedirect }
  if (downloads !== undefined) {
    const secretTarget = downloads.find(path => path !== undefined && isSensitivePath(path))
    if (secretTarget !== undefined) return { need: 'sensitive', hit: secretTarget }
    const outside = downloads.some(path => path !== undefined && !SINKS.has(path.toLowerCase()) && !inside(root, path))
    return { need: outside ? 'outside' : 'inside', hit: outside ? '下载到工作区外' : '下载到工作区内' }
  }
  for (const [pattern, label] of NETWORK_RULES) if (pattern.test(normalized)) return { need: 'network', hit: label }
  const writes = !knownRead || rest.some(word => word === '-delete' || word === '-exec') || GIT_WRITE.has(gitSub)
  if (writes) {
    const outside = [...paths].find(word => !inside(root, pathAt(word)))
    if (outside !== undefined) return { need: 'outside', hit: outside }
    // A plain relative write from an external workdir is still outside the workspace.
    if (!inside(root, base)) return { need: 'outside', hit: base }
  }
  return { need: writes ? 'inside' : 'read', hit: head }
}

/**
 * Whether a tier covers a need class.
 * @param level - armed tier.
 * @param need - class from {@link classifyCommand} / {@link judgeCall}.
 * @returns true when the call may proceed without asking.
 */
function covers (level, need) {
  return TIER_INDEX[level] >= NEED[need]
}

/**
 * Explain to the human why the armed tier did not release this call.
 * @param level - armed tier.
 * @param need - need class.
 * @param hit - what was matched.
 * @returns one sentence, without the ⛔ prefix.
 */
function whyNot (level, need, hit) {
  const tier = TIER_LABEL[level]
  switch (need) {
    case 'danger':
      return `${tier}不自动放行「${hit}」：这是破坏性 / 系统级操作。确认后点允许；调到「高」可完全自动放行。`
    case 'network':
      return `${tier}不自动放行「${hit}」：它会联网、下载或发布到外部。确认后点允许，或把档位调到「中」/「高」。`
    case 'outside':
      return `${tier}不自动放行「${hit}」：它会写到工作区之外。确认后点允许，或把档位调到「中」/「高」。`
    case 'sensitive':
      return `${tier}不自动放行「${hit}」：这是凭据 / 密钥或操作系统目录，读出来就等于泄露。确认后点允许；调到「高」可完全自动放行。`
    default:
      return `${tier}不自动放行「${hit}」：这条命令把命令本身藏在变量或内联代码里，没法预先看清它要做什么。确认后点允许，或把档位调到「高」。`
  }
}

// Extract just operation headers, not hunk text. Inside Update an indented
// marker is context; outside Update DSH also accepts indented file headers.
function patchPaths (input) {
  if (typeof input !== 'string') return []
  const paths = []
  let updating = false
  for (const line of input.split('\n')) {
    const header = updating ? line : line.replace(/^\p{White_Space}+/u, '')
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to): ([\s\S]*)$/.exec(header)
    if (!match) continue
    const path = match[2].trimEnd()
    if (!path) return []
    paths.push(path)
    updating = match[1] === 'Update File' || match[1] === 'Move to'
  }
  return paths
}

const PATH_FIELDS = new Set([
  'file_path', 'filepath', 'file', 'files', 'filename', 'file_name', 'file_paths',
  'path', 'paths', 'dir', 'directory', 'workdir', 'notebook_path', 'source', 'target',
  'destination', 'dest', 'move_to', 'old_path', 'new_path', 'source_path', 'target_path', 'dest_path', 'output_path',
])

/** The same explicit targets feed the gate, rules, and journal. Never infer
 * a filename from an arbitrary string (content, replacement, regex, etc.). */
function toolPaths (tool, args) {
  if (tool === 'apply_patch') return patchPaths(args?.input)
  if (tool === 'patch' && typeof args?.input === 'string') return patchPaths(args.input)
  if (SHELL_TOOLS.has(tool)) return []
  const out = []
  const walk = (value, key) => {
    if (typeof value === 'string') {
      const pathField = PATH_FIELDS.has(key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`))
      if ((pathField || (tool === 'glob' && key === 'pattern')) && value.trim()) out.push(value)
      return
    }
    if (Array.isArray(value)) { for (const one of value) walk(one, key); return }
    if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k)
  }
  walk(args, '')
  return out
}

/** Sessions currently armed, `sessionId -> tier`. */
const armed = new Map()

/** Where the tier of each armed conversation is remembered across restarts. */
const ARMED_PATH = process.env.AUTO_APPROVE_LITE_ARMED ?? join(homedir(), '.dsh', 'auto-approve-lite', 'armed.json')

/**
 * Restore the tiers saved by an earlier Host process.
 */
function loadArmed () {
  try {
    const parsed = JSON.parse(readFileSync(ARMED_PATH, 'utf8'))
    for (const [id, level] of Object.entries(parsed ?? {})) {
      if (LEVELS.includes(level)) armed.set(String(id), level)
    }
  } catch {}
}

/**
 * Persist the tiers so a reload or restart keeps every conversation's switch.
 */
function saveArmed () {
  try {
    mkdirSync(dirname(ARMED_PATH), { recursive: true })
    const out = {}
    for (const [id, level] of armed) out[id] = level
    writeFileSync(ARMED_PATH, JSON.stringify(out, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

loadArmed()

/** Journal entry per gated call: unbounded, the record page is the only cap-free view. */
const journal = new Map()

/** User rules, layered on top of the built-in table. `ask` beats `allow`. */
const rules = { allow: [], ask: [] }
const RULES_PATH = process.env.AUTO_APPROVE_LITE_RULES ?? join(homedir(), '.dsh', 'auto-approve-lite', 'rules.json')

/**
 * Load the saved user rules, ignoring any unreadable file.
 */
function loadRules () {
  try {
    const parsed = JSON.parse(readFileSync(RULES_PATH, 'utf8'))
    const take = (value) => Array.isArray(value) ? value.map(String).map(one => one.trim()).filter(Boolean).slice(0, 200) : []
    rules.allow = take(parsed.allow)
    rules.ask = take(parsed.ask)
  } catch {}
}

/**
 * Persist the current user rules.
 */
function saveRules () {
  try {
    mkdirSync(dirname(RULES_PATH), { recursive: true })
    writeFileSync(RULES_PATH, JSON.stringify({ allow: rules.allow, ask: rules.ask }, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

loadRules()

/**
 * Turn one user rule into a matcher. `*` is any run of characters, `?` is one.
 * @param rule - a glob the human typed into the settings page.
 * @param ask - allow confirmation patterns, but not grants, to span lines.
 * @returns a case-insensitive regexp.
 */
function ruleMatcher (rule, ask = false) {
  const escaped = String(rule).trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  // A multi-line invocation must not expand the scope of a single-line allow.
  return new RegExp(`^${escaped}$`, ask ? 'is' : 'i')
}

/**
 * What a user rule is matched against: the command line for shell tools, the
 * tool name plus its paths for file tools.
 * @param exec - the pending tool execution.
 * @param paths - only the targets of this invocation.
 * @returns the subject string.
 */
function subjectOf (exec, paths) {
  const tool = String(exec.name ?? '')
  const args = exec.arguments ?? {}
  if (SHELL_TOOLS.has(tool)) {
    const text = args.command ?? args.cmd ?? args.script ?? args.input ?? args.line
    return typeof text === 'string' ? text : ''
  }
  return paths.length === 0 ? tool : `${tool} ${paths.join(' ')}`
}

/**
 * Remember what a call is about to run, so the record page can show the command
 * itself instead of only the tool name.
 * @param id - session id.
 * @param exec - the pending tool execution.
 * @param command - shell text or file tool with only its target paths.
 * @param verdict - the decision taken for this call.
 */
function remember (id, exec, command, verdict) {
  const entry = {
    callId: typeof exec.callId === 'string' ? exec.callId : undefined,
    at: Date.now(),
    tool: String(exec.name ?? ''),
    command,
    need: verdict.need,
    hit: verdict.hit,
  }
  const list = journal.get(id) ?? []
  list.push(entry)
  journal.set(id, list)
}

/**
 * The journal of one session, oldest first.
 * @param id - session id.
 * @returns every remembered call.
 */
function journalOf (id) {
  return journal.get(id) ?? []
}

// One file per conversation keeps a save independent of other conversations.
const RECORDS_DIR = process.env.AUTO_APPROVE_LITE_RECORDS ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'auto-approve-lite', 'records')

// Describe configured destinations even before their files exist.
function storageLocations () {
  const path = dirname(resolve(DEBUG_PATH))
  const recordsPath = resolve(RECORDS_DIR)
  const directories = new Map()
  function add (directory, kind, name) {
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory
    if (!directories.has(key)) directories.set(key, { path: directory, files: [] })
    directories.get(key).files.push({ kind, name })
  }
  for (const [kind, file] of [['armed', ARMED_PATH], ['rules', RULES_PATH], ['debug', DEBUG_PATH]]) {
    const absolute = resolve(file)
    add(dirname(absolute), kind, basename(absolute))
  }
  add(recordsPath, 'records', '<会话哈希>.json')
  return { ok: true, path, recordsPath, directories: [...directories.values()] }
}

function recordsPath (sessionId) {
  const name = createHash('sha256').update(sessionId).digest('hex')
  return join(RECORDS_DIR, `${name}.json`)
}

function recordRow (row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      typeof row.key !== 'string' || row.key === '' ||
      !Number.isFinite(row.at) || !Number.isFinite(new Date(row.at).getTime()) ||
      (row.decision !== 'auto' && row.decision !== 'manual') ||
      typeof row.tool !== 'string' || typeof row.note !== 'string' || !LEVELS.includes(row.level)) return undefined
  const { key, at, decision, tool, note, level, callId, command } = row
  return { key, at, decision, tool, note, level,
    ...(typeof callId === 'string' ? { callId } : {}),
    ...(typeof command === 'string' ? { command } : {}) }
}

function readRecords (path) {
  let text
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const rows = JSON.parse(text)
  if (!Array.isArray(rows) || rows.some(row => recordRow(row) === undefined)) throw new Error('Invalid approval records file')
  return rows
}

function writeRecords (path, rows) {
  mkdirSync(RECORDS_DIR, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(rows), 'utf8')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch {}
    throw error
  }
}

function mergeRecords (id, path, incoming, migration) {
  const rows = new Map(readRecords(path).map(row => [row.key, row]))
  const commands = new Map(journalOf(id).filter(row => row.callId !== undefined).map(row => [row.callId, row.command]))
  let changed = false
  for (const row of incoming) {
    const previous = rows.get(row.key)
    if (previous !== undefined && migration) continue
    const command = commands.get(row.callId) || row.command || previous?.command
    const next = command === undefined ? row : { ...row, command }
    if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(next)) {
      rows.set(row.key, next)
      changed = true
    }
  }
  if (changed) writeRecords(path, [...rows.values()])
}

/**
 * Answer `/api/auto-approve-lite/*` only for the local carrier page.
 * @param request - the incoming request.
 * @returns whether the caller is the app itself.
 */
function trusted (request) {
  let url
  try { url = new URL(request.url) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  const host = request.headers.get('host') ?? url.host
  let name
  try { name = new URL(`${url.protocol}//${host}`).hostname.toLowerCase() } catch { return false }
  if (name !== '127.0.0.1' && name !== 'localhost' && name !== '[::1]' && name !== '::1') return false
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false
  const origin = request.headers.get('origin')
  return origin === null || origin === `http://${host}` || origin === `https://${host}`
}

/**
 * JSON response helper.
 * @param status - HTTP status.
 * @param body - JSON-serialisable body.
 * @returns the response.
 */
function json (status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Register the carrier routes on a connection service.
 * @param ctx - plugin context owning the route life cycles.
 * @param connection - the connection service.
 */
function installRoutes (ctx, connection) {
  ctx.effect(function* () {
    yield connection.fetch.register({
      path: '/api/auto-approve-lite/storage',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch (request) {
        if (!trusted(request)) return json(403, { ok: false })
        if (request.method !== 'GET') return json(405, { ok: false })
        return json(200, storageLocations())
      },
    }, 'dsh-auto-approve-lite: storage')
    yield connection.fetch.register({
      path: '/api/auto-approve-lite/journal',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch (request) {
        if (!trusted(request)) return json(403, { ok: false })
        const id = new URL(request.url).searchParams.get('sessionId') ?? ''
        return json(200, { ok: true, entries: journalOf(id) })
      },
    }, 'dsh-auto-approve-lite: journal')
    // The composer command cannot reach a session that is mid-turn (a pending
    // approval keeps the turn open), so the page arms through this route too.
    yield connection.fetch.register({
      path: '/api/auto-approve-lite/arm',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch (request) {
        if (!trusted(request)) {
          debug('arm: refused untrusted', request?.headers?.get?.('host') ?? '')
          return json(403, { ok: false })
        }
        let id = new URL(request.url).searchParams.get('sessionId') ?? ''
        if (request.method === 'POST') {
          const body = await request.json().catch(() => null)
          if (body === null || typeof body !== 'object' || Array.isArray(body)) return json(400, { ok: false, error: 'invalid-json' })
          if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) return json(400, { ok: false, error: 'invalid-session' })
          id = body.sessionId
          const next = body.level
          if (next !== '' && !LEVELS.includes(next)) return json(400, { ok: false, error: 'invalid-level' })
          const previous = armed.get(id)
          if (LEVELS.includes(next)) armed.set(id, next)
          else armed.delete(id)
          if (!saveArmed()) {
            if (previous === undefined) armed.delete(id)
            else armed.set(id, previous)
            return json(500, { ok: false, error: 'persistence-failed' })
          }
          debug('arm: post', id, JSON.stringify(next), 'armed=', armed.get(id) ?? 'none', 'size=', armed.size)
        }
        return json(200, { ok: true, level: id === '' ? null : armed.get(id) ?? null })
      },
    }, 'dsh-auto-approve-lite: arm')
    yield connection.fetch.register({
      path: '/api/auto-approve-lite/rules',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch (request) {
        if (!trusted(request)) return json(403, { ok: false })
        if (request.method === 'POST') {
          const body = await request.json().catch(() => null)
          if (body === null || typeof body !== 'object' || Array.isArray(body)) return json(400, { ok: false, error: 'invalid-json' })
          const isRuleList = value => Array.isArray(value) && value.every(one => typeof one === 'string')
          if (!isRuleList(body.allow) || !isRuleList(body.ask)) return json(400, { ok: false, error: 'invalid-rules' })
          const take = value => value.map(one => one.trim()).filter(Boolean)
          const allow = take(body.allow)
          const ask = take(body.ask)
          if (allow.length > 200 || ask.length > 200) return json(400, { ok: false, error: 'too-many-rules' })
          const previous = { allow: rules.allow, ask: rules.ask }
          rules.allow = allow
          rules.ask = ask
          if (!saveRules()) {
            rules.allow = previous.allow
            rules.ask = previous.ask
            return json(500, { ok: false, error: 'persistence-failed' })
          }
        }
        return json(200, { ok: true, allow: rules.allow, ask: rules.ask })
      },
    }, 'dsh-auto-approve-lite: rules')
    yield connection.fetch.register({
      path: '/api/auto-approve-lite/records',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch (request) {
        if (!trusted(request)) return json(403, { ok: false })
        let sessionId = new URL(request.url).searchParams.get('sessionId')
        let entries, migration
        if (request.method === 'POST') {
          const body = await request.json().catch(() => null)
          if (!body || !Array.isArray(body.entries) || (body.migration !== undefined && typeof body.migration !== 'boolean')) {
            return json(400, { ok: false, error: 'invalid-records' })
          }
          sessionId = body.sessionId
          entries = body.entries.map(recordRow)
          if (entries.some(row => row === undefined)) return json(400, { ok: false, error: 'invalid-records' })
          migration = body.migration === true
        }
        if (typeof sessionId !== 'string' || sessionId.trim() === '') return json(400, { ok: false, error: 'invalid-session' })
        try {
          const path = recordsPath(sessionId)
          if (entries === undefined) return json(200, { ok: true, entries: readRecords(path) })
          mergeRecords(sessionId, path, entries, migration)
          return json(200, { ok: true })
        } catch (error) {
          debug('records: persistence failed', error.code ?? error.name)
          return json(500, { ok: false, error: 'persistence-failed' })
        }
      },
    }, 'dsh-auto-approve-lite: records')
  }, 'dsh-auto-approve-lite: routes')
}

/**
 * Attach the routes as soon as the connection service exists.
 * @param ctx - the Host plugin context.
 */
function attachRoutes (ctx) {
  // Bind route lifetime to the provider, including hot replacement.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], child => installRoutes(child, child.connection))
  } else {
    const connection = ctx.get?.('connection')
    if (connection?.fetch?.register) installRoutes(ctx, connection)
  }
}

/**
 * Decide one call: user rules first, then the armed tier.
 * @param exec - the pending tool execution.
 * @param level - armed tier.
 * @param root - current local workspace root, undefined on an execution host.
 * @param paths - explicit file targets, in operation order.
 * @param subject - the complete journal description.
 * @returns the decision: `release` tells the caller to `next()`.
 */
function judgeCall (exec, level, root, paths, subject) {
  const tool = exec.name
  const targets = paths.length > 1 ? paths.map(path => `${tool} ${path}`) : [subject]
  for (const rule of rules.ask) {
    const matcher = ruleMatcher(rule, true)
    if (matcher.test(subject) || (targets.length > 1 && targets.some(target => matcher.test(target)))) {
      return { release: false, need: 'ask-rule', hit: rule, why: `你自定义的规则「${rule}」要求每次都确认。` }
    }
  }

  if (root === undefined && (SHELL_TOOLS.has(tool) || WRITE_TOOLS.has(tool) || paths.length)) {
    return { release: false, need: 'unknown', hit: tool, why: '无法在本机核实远程执行环境的路径，请确认本次操作。' }
  }
  if (WRITE_TOOLS.has(tool) && !paths.length) {
    return { release: false, need: 'unknown', hit: tool, why: `无法识别「${tool}」的写入目标，请确认本次操作。` }
  }
  const verdict = judgeTier(exec, level, root, paths)
  if (verdict.need === 'danger' || verdict.need === 'sensitive') return verdict
  const allowRule = rules.allow.find(rule => {
    const matcher = ruleMatcher(rule)
    return targets.every(target => matcher.test(target))
  })
  return allowRule === undefined ? verdict : { release: true, need: 'allow-rule', hit: allowRule }
}

function judgeTier (exec, level, root, paths) {
  const tool = String(exec.name ?? '')
  if (READ_TOOLS.has(tool)) {
    const secret = paths
      .map(one => absoluteOf(root, one) ?? resolve(root, one))
      .find(one => isSensitivePath(one))
    if (secret !== undefined && !covers(level, 'sensitive')) return { release: false, need: 'sensitive', hit: secret, why: whyNot(level, 'sensitive', secret) }
    return { release: true, need: 'read', hit: tool }
  }
  // Tools that change the app itself (profiles, plugins) live outside the workspace.
  if (TOOL_OUTSIDE.has(tool)) {
    const need = 'outside'
    if (covers(level, need)) return { release: true, need, hit: tool }
    return { release: false, need, hit: tool, why: whyNot(level, need, tool) }
  }
  if (SHELL_TOOLS.has(tool)) {
    const args = exec.arguments ?? {}
    const text = args.command ?? args.cmd ?? args.script ?? args.input ?? args.line ?? ''
    const workdir = typeof args.workdir === 'string' && args.workdir !== ''
      ? (isAbsolute(args.workdir) ? resolve(args.workdir) : resolve(root, args.workdir))
      : root
    const verdict = classifyCommand(text, root, workdir)
    if (covers(level, verdict.need)) return { release: true, need: verdict.need, hit: verdict.hit }
    return { release: false, need: verdict.need, hit: verdict.hit, why: whyNot(level, verdict.need, verdict.hit) }
  }
  if (WRITE_TOOLS.has(tool)) {
    const outside = paths.some(one => {
      const target = absoluteOf(root, one) ?? resolve(root, one)
      return !inside(root, target)
    })
    const need = outside ? 'outside' : 'inside'
    if (covers(level, need)) return { release: true, need, hit: tool }
    return { release: false, need, hit: tool, why: whyNot(level, need, tool) }
  }
  if (covers(level, 'unknown')) return { release: true, need: 'unknown', hit: tool }
  return { release: false, need: 'unknown', hit: tool, why: `${TIER_LABEL[level]}不认识工具「${tool || '未知'}」，先请你确认；调到「高」即可自动放行。` }
}

/**
 * Host plugin entry: the tier command, the routes and the pre-execute gate.
 * @param ctx - the Host plugin context.
 */
export function apply (ctx) {
  debug('apply: plugin loaded')
  attachRoutes(ctx)

  // api-session/removed also fires on live-instance detachment and cannot prove deletion.

  ctx.effect(function* () {
    yield ctx.commands.register({
      name: 'autoapprove',
      description: '自动审批档位：/autoapprove on [low|medium|high] 开启，/autoapprove off 关闭',
      input: { hint: 'on [low|medium|high] | off' },
      handler (invocation) {
        const session = invocation.agent?.session
        const id = session?.id === undefined ? undefined : String(session.id)
        if (id === undefined) return { kind: 'error', text: '这个命令需要在会话里执行。' }
        const words = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean)
        const action = (words[0] ?? 'on').toLowerCase()
        if (action === 'off') {
          const previous = armed.get(id)
          armed.delete(id)
          if (!saveArmed()) {
            if (previous !== undefined) armed.set(id, previous)
            return { kind: 'error', text: '关闭失败：状态未能保存，请稍后重试。' }
          }
          debug('command: disarmed', id, 'size=', armed.size)
          return { kind: 'success', text: '自动审批已关闭：后续调用都会先问你。' }
        }
        if (action !== 'on') {
          return { kind: 'error', text: '用法：/autoapprove on [low|medium|high] 或 /autoapprove off' }
        }
        const level = LEVELS.includes(words[1]) ? words[1] : 'medium'
        const previous = armed.get(id)
        armed.set(id, level)
        if (!saveArmed()) {
          if (previous === undefined) armed.delete(id)
          else armed.set(id, previous)
          return { kind: 'error', text: '开启失败：状态未能保存，请稍后重试。' }
        }
        debug('command: armed', id, level, 'size=', armed.size)
        return { kind: 'success', text: `自动审批已开启：${TIER_LABEL[level]}` }
      },
    })
  }, 'dsh-auto-approve-lite: /autoapprove')

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec?.agent?.session
    const id = session?.id === undefined ? undefined : String(session.id)
    if (id === undefined) return next()
    const level = armed.get(id)
    const paths = toolPaths(exec.name, exec.arguments)
    const subject = subjectOf(exec, paths)
    debug('pre: tool=', String(exec?.name ?? ''), 'session=', id ?? 'none', 'armed=', level ?? 'none', 'size=', armed.size)
    if (level === undefined) {
      // Not armed: still remember the call so an approval the human handles by
      // hand can show its command on the record page.
      remember(id, exec, subject, { need: 'off', hit: exec.name })
      return next()
    }
    // Without an asking approval policy a new `ask` could only fail closed, so
    // leave the call exactly as the rest of the pipeline would decide.
    const approval = ctx.approval
    const policy = typeof approval.overrideOf === 'function'
      ? approval.overrideOf(session) ?? approval.config?.policy ?? 'ask'
      : approval.effectivePolicy?.(session)
    if (policy !== 'ask') {
      debug('pre: policy=', String(policy), '-> next')
      return next()
    }
    const directory = ctx.get?.('workingDirectory')
    const root = directory?.host?.(session) ? undefined : directory?.get?.(session) ?? session.header?.cwd ?? process.cwd()
    const verdict = level === 'high' ? { release: true, need: 'high', hit: exec.name } : judgeCall(exec, level, root, paths, subject)
    debug('pre: verdict', verdict.release ? 'release' : 'ask', verdict.need, String(verdict.hit ?? ''))
    remember(id, exec, subject, verdict)
    if (verdict.release) return next()
    const why = verdict.why
    const reason = `${MARK}[${verdict.need}] ${why}`
    return {
      kind: 'ask',
      reason,
      displayReason: { en: reason, zh: reason, 'zh-CN': reason },
    }
  })
}

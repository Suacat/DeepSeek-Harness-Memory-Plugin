/**
 * Conclusion extraction for one turn (requirement B + H1~H3).
 *
 * The old summary was the user's own words clipped to 100 characters, so the
 * one thing a later recall needs — what the turn actually produced — was
 * missing: measured on the live store, 362 of 574 real turns (49%) had neither
 * a path nor a command in the summary.
 *
 * Everything here is derived from the turn's own `tool/call` + `tool/result`
 * events. The shapes below were read off real data (769 memories, 2026-12-13),
 * not guessed:
 *
 *   - `tool/call`   → `data.name`, `data.arguments` (a JSON string)
 *   - `tool/result` → `data.message.content` (blocks), `data.message.isError`
 *   - git commit    → `[master 1b7aab3] docs: …` (a short hash is always there)
 *   - pwsh          → `[exit code: 1]` / `exitCode: 1` in the output text
 *   - write tools   → `apply_patch` (44), `write` (24), `edit` (24) in the store
 *
 * This module is pure: no `ctx`, no filesystem, no clock. It deliberately does
 * not import `summarize.js` — that file imports this one, and a cycle would make
 * the load order fragile. `clip` is duplicated here as a two-line helper.
 */

/** Whitespace-collapse and clip with an ellipsis. */
function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

/** Hard cap for a rendered conclusion, including its `结论：` prefix (H3). */
export const CONCLUSION_MAX_CHARS = 200

/** Assistant fallback sentence length when nothing else is available. */
export const ASSISTANT_FALLBACK_CHARS = 80

/**
 * Tools whose arguments carry a single target path.
 * Names verified against the live store's `## … 工具 <name>` labels.
 */
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'edit_file', 'write_file', 'create_file'])

/** Tools that run a shell and report an exit code. */
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command', 'terminal'])

/** Tools that execute a program (PTC); their output may embed a commit line. */
const PROGRAM_TOOLS = new Set(['run_code', 'python', 'node'])

/** `[master 1b7aab3] subject` — the bracket form git prints after a commit. */
const COMMIT_BRACKET = /\[([\w./-]+) ([0-9a-f]{7,40})\]/g

/** Bare 7..40 hex hash used as a last resort, e.g. `commit 1b7aab3`. */
const COMMIT_VERB = /\bcommit ([0-9a-f]{7,40})\b/i

/**
 * The assistant saying it committed, in the wording real sessions use:
 * `提交 \`5f48a15\`` (121 occurrences in the store) and `提交 5f48a15` (77).
 * Tool output alone misses most commits because the agent usually runs
 * `git commit` inside `run_code`, whose result text is the program's own.
 */
const COMMIT_ZH = /提交\s*`?([0-9a-f]{7,40})`?/

/** `[exit code: 1]`, `exit code: 1`, `exitCode 1`, `exit code 1`. */
const EXIT_CODE = /\bexit ?code:?\s*(\d+)\b/i

/**
 * A file path inside prose, e.g. `projects\dsh-memory\src\a.js` or `src/a.ts`.
 * Requires a separator plus an extension, so bare words and versions skip.
 */
const PATH_IN_PROSE = /(?:[A-Za-z]:\\|\/)?[\w.-]+(?:[\\/][\w.-]+)*[\\/][\w.-]+\.[A-Za-z]{1,4}\b/g

/** One path-ish argument key, in the order DSH tools use them. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'target', 'filename', 'file']

/** Text blocks of a `tool/result` message, joined. */
function resultText(event) {
  const content = event?.data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Parse a `tool/call`'s JSON arguments, tolerating malformed input. */
export function argsOf(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** The first declared path key present in the arguments, if any. */
export function pathFromArgs(args, toolName) {
  if (!args || typeof args !== 'object') return null
  // apply_patch carries a patch body rather than a path field: read the header.
  if (toolName === 'apply_patch') {
    for (const key of ['patch', 'input', 'content']) {
      const body = args[key]
      if (typeof body !== 'string') continue
      const match = body.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m)
      if (match) return match[1].trim()
    }
  }
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** Shorten a long path for display: keep the last two segments. */
export function shortPath(path) {
  if (!path) return ''
  const parts = String(path).replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 2) return parts.join('/')
  return `…/${parts.slice(-2).join('/')}`
}

/**
 * Find a commit hash in one tool result's text.
 * @returns {{ hash: string, subject: string, branch: string }|null}
 */
export function findCommit(text) {
  if (!text) return null
  COMMIT_BRACKET.lastIndex = 0
  let match
  while ((match = COMMIT_BRACKET.exec(text)) !== null) {
    const [, branch, hash] = match
    const lineEnd = text.indexOf('\n', match.index)
    const rest = lineEnd === -1 ? text.slice(match.index) : text.slice(match.index, lineEnd)
    const subject = rest.slice(match[0].length).trim()
    return { hash, branch, subject }
  }
  const bare = text.match(COMMIT_VERB)
  if (bare) return { hash: bare[1], branch: null, subject: '' }
  const zh = text.match(COMMIT_ZH)
  if (zh) {
    return { hash: zh[1], branch: null, subject: subjectFromZh(text, zh) }
  }
  return null
}

/**
 * The words after `提交 <hash>` are only a subject when they read like one.
 * Prose fragments such as `300 行）。写之前先抓了…` are dropped: a real subject
 * starts with a word character and stays on the same sentence.
 */
function subjectFromZh(text, match) {
  const line = text.slice(match.index).split('\n')[0]
  const rawAfter = line.slice(match[0].length)
  // A closing bracket means the hash was an aside: `提交 \`abc\`）包含…`.
  // Then the sentence that follows is the summary, not this clause.
  if (/^[）)】\]]/.test(rawAfter)) return ''
  // Otherwise take the rest of the clause: `提交 abc1234：迁移的事不再提前做`.
  const after = rawAfter.replace(/^[：:，,、。\s]+/, '')
  if (!after) return ''
  const stop = after.search(/[。！？]|[.!?](?=\s|$)/)
  const head = stop > 0 ? after.slice(0, stop) : after
  if (head.length < 2) return ''
  // `300 行），覆盖需求…` is a continuation of a broken clause, not a subject:
  // a real subject does not open with a bare quantity.
  if (/^\d+\s*[行条个处项%）)]/.test(head)) return ''
  return clip(head, 80)
}

/** Find an exit code in one tool result's text. */
export function findExitCode(text) {
  if (!text) return null
  const match = text.match(EXIT_CODE)
  return match ? Number(match[1]) : null
}

/** First non-empty line worth showing as a failure reason. */
export function failureReason(text) {
  if (!text) return ''
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (EXIT_CODE.test(trimmed)) continue
    if (/^```/.test(trimmed)) continue
    return clip(trimmed, 120)
  }
  return ''
}

/**
 * Extract the conclusion of one turn.
 *
 * Priority (each level only fills fields it can prove):
 *   1. commit hash from any tool result
 *   2. paths touched by write-ish tools (from their arguments)
 *   3. a failed command: exit code + first meaningful line of its output
 *   4. nothing above → the last assistant sentence, clipped
 *
 * @param {object[]} events - the turn's events
 * @returns {{ commit: {hash:string,subject:string,branch:string}|null, paths: string[], failed: {tool:string, code:number|null, reason:string, command:string}|null, summary: string, source: string }}
 */
export function concludeTurn(events = []) {
  const calls = new Map()
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    calls.set(event.data?.callId ?? `${event.data?.name}:${event.seq}`, {
      name: event.data?.name ?? 'tool',
      args: argsOf(event.data?.arguments),
      seq: event.seq,
    })
  }

  let commit = null
  const paths = []
  let failed = null
  let lastAssistant = ''

  for (const event of events) {
    if (event?.type === 'assistant/message') {
      const text = Array.isArray(event.data?.message?.content)
        ? event.data.message.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
        : ''
      if (text.trim()) lastAssistant = text.trim()
      continue
    }
    if (event?.type !== 'tool/result') continue

    const text = resultText(event)
    const isError = Boolean(event.data?.message?.isError)
    const callId = event.data?.message?.toolCallId ?? event.data?.callId
    const call = calls.get(callId) ?? null

    // 1. commit hash
    if (!commit) commit = findCommit(text)

    // 3. failure (recorded once, the first failure wins for a stable summary)
    if (!failed) {
      const code = findExitCode(text)
      const badExit = code !== null && code !== 0
      if (isError || badExit) {
        failed = {
          tool: call?.name ?? 'tool',
          code,
          reason: failureReason(text),
          command: commandOf(call),
        }
      }
    }
  }

  // 2. paths, in call order, de-duplicated
  for (const [, call] of [...calls].sort((a, b) => (a[1].seq ?? 0) - (b[1].seq ?? 0))) {
    if (!WRITE_TOOLS.has(call.name) && !PROGRAM_TOOLS.has(call.name)) continue
    const path = pathFromArgs(call.args, call.name)
    if (!path) continue
    if (WRITE_TOOLS.has(call.name) && !paths.includes(path)) paths.push(path)
  }

  // 1b/2b: the assistant's own closing words are evidence too. An agent that
  // ran `git commit` inside a program often reports it only in prose.
  if (!commit && lastAssistant) commit = findCommit(lastAssistant)
  if (paths.length === 0 && lastAssistant) {
    for (const match of lastAssistant.matchAll(PATH_IN_PROSE)) {
      const candidate = match[0]
      if (candidate.length < 5 || paths.includes(candidate)) continue
      paths.push(candidate)
      if (paths.length >= 3) break
    }
  }

  const summary = renderConclusion({ commit, paths, failed, assistant: lastAssistant })
  return { commit, paths, failed, summary, source: sourceOf({ commit, paths, failed, assistant: lastAssistant }) }
}

/** Best-effort command text for a failed call, for the summary. */
function commandOf(call) {
  if (!call) return ''
  const args = call.args ?? {}
  const raw = args.command ?? args.code ?? args.script ?? args.cmd ?? ''
  return clip(String(raw).split('\n')[0], 80)
}

/** Which evidence produced the conclusion — used for verification and logs. */
function sourceOf({ commit, paths, failed, assistant }) {
  if (commit) return 'commit'
  if (failed) return 'failure'
  if (paths.length > 0) return 'path'
  if (assistant) return 'assistant'
  return 'none'
}

/**
 * Render the one-line conclusion.
 *
 * Format follows `source`, so a reader sees the strongest fact first:
 *   commit   → `提交 abc1234：<subject>`
 *   failure  → `失败：[exit code: 1] …`
 *   path     → `改 …/b.ts 等 3 个文件`
 *   assistant→ the sentence itself
 *
 * The whole thing is clipped to `CONCLUSION_MAX_CHARS` **without eating the
 * `结论：` prefix** — the prefix is added by `summarizeTurn`, and this function
 * caps only the body.
 */
export function renderConclusion({ commit, paths = [], failed = null, assistant = '' }) {
  if (commit) {
    const subject = clip(commit.subject || '', 80)
    const where = commit.branch ? `（${commit.branch}）` : ''
    return subject ? `提交 ${commit.hash}${where}：${subject}` : `提交 ${commit.hash}${where}`
  }
  if (failed) {
    const code = failed.code === null ? '工具报错' : `[exit code: ${failed.code}]`
    const reason = failed.reason || failed.command || '执行失败'
    return clip(`失败：${code} ${reason}`, CONCLUSION_MAX_CHARS)
  }
  if (paths.length > 0) {
    const first = shortPath(paths[0])
    const more = paths.length > 1 ? ` 等 ${paths.length} 个文件` : ''
    return clip(`改 ${first}${more}`, CONCLUSION_MAX_CHARS)
  }
  if (assistant) {
    const sentence = firstSentence(assistant, ASSISTANT_FALLBACK_CHARS)
    return clip(sentence, CONCLUSION_MAX_CHARS)
  }
  return ''
}

/** First sentence of a text: up to the first `。`/`.`/newline, clipped. */
export function firstSentence(text, max = ASSISTANT_FALLBACK_CHARS) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  // CJK terminators need no trailing space; an ASCII '.' must end a word
  // (so "v1.2" and "b.ts" are not cut).
  const stop = clean.search(/[。！？]|[.!?](?=\s|$)/)
  const head = stop > 0 ? clean.slice(0, stop + 1) : clean
  return clip(head, max)
}

/**
 * Full conclusion line for a summary, always with the `结论：` prefix (H1/H3).
 * Returns `''` when there is nothing to say (B6 keeps the old summary then).
 */
export function conclusionLine(conclusion) {
  const body = String(conclusion?.summary ?? '').trim()
  if (!body) return ''
  const room = CONCLUSION_MAX_CHARS - '结论：'.length
  const clipped = body.length > room ? `${body.slice(0, room - 1)}…` : body
  return `结论：${clipped}`
}

/**
 * Summarize an episode's conclusion from its member memories (requirement H1b).
 *
 * Members contribute the conclusions they already have; the episode does not
 * invent one. Rules, in order:
 *   1. take each member's non-empty `conclusion`;
 *   2. keep the first occurrence of each distinct text (a commit reported twice
 *      is still one commit);
 *   3. join in member order — callers pass rows already sorted by `ts_start`, so
 *      the episode reads as a timeline;
 *   4. cut to `CONCLUSION_MAX_CHARS` with `…`, the same rule as H3.
 *
 * **No member has a conclusion → `null`, never `''` and never `action`.**
 * An episode's `action` is prose describing what the段 was about; storing it in
 * `conclusion` would put a different kind of text behind the same field and make
 * H2 retrieval behave unpredictably.
 *
 * @param {object[]} rows - member memories, sorted by `tsStart`.
 * @returns {string|null} the joined conclusion, or `null` when there is none.
 */
export function mergeConclusions(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const seen = new Set()
  const parts = []
  for (const row of rows) {
    const text = typeof row?.conclusion === 'string' ? row.conclusion.trim() : ''
    if (!text || seen.has(text)) continue
    seen.add(text)
    parts.push(text)
  }
  if (parts.length === 0) return null
  const joined = parts.join('；')
  if (blockPoints(joined) <= CONCLUSION_MAX_CHARS) return joined
  return `${cutPoints(joined, CONCLUSION_MAX_CHARS - 1)}…`
}

/** Code-point length, so an emoji costs one character (matches block.js). */
function blockPoints(text) {
  return Array.from(String(text ?? '')).length
}

/** First `max` code points, never splitting a surrogate pair. */
function cutPoints(text, max) {
  return Array.from(String(text ?? '')).slice(0, Math.max(0, max)).join('')
}

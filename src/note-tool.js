/**
 * The `memory_note` tool: read and write the memory block (requirement L).
 *
 * Subagents may read the block but must not change it, and the tool stays
 * visible to them. `tools.restrict({ deny: ['memory_note'] })` cannot express
 * that: it masks by tool **name**, so denying `memory_note` would also remove
 * `read` (which is how `memory_save` is hidden). "Read but not write" is an
 * action-level rule, so it needs an action-level gate:
 *
 *   1. `tools.js` registers an `agent.ctx.tools.guard()` that refuses
 *      `write` / `append` for subagent sessions before the handler runs;
 *   2. `refuseSubagentWrite()` below refuses the same calls inside the tool, so
 *      a Host without `guard()` still cannot be written through.
 *
 * Both answer `READ_ONLY_SESSION`; `read` is allowed by both.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { blockLength, blockPath, clampBlock, readBlock, writeBlock } from './block.js'

const OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

/** Is this session a subagent (read-only for the block)? */
export function isSubagentSession(session) {
  return session?.header?.origin === 'subagent'
}

/**
 * Layer two of the subagent rule: the tool itself refuses anything but `read`.
 *
 * Layer one is `agent.ctx.tools.guard()` in `tools.js`: it turns `memory_note`
 * into read-only for subagents, so `write` / `append` are rejected by the
 * registry before this handler ever runs. This function is the fallback for a
 * Host that does not provide `guard()`; both layers answer the same way, so
 * the model sees `READ_ONLY_SESSION` either way.
 *
 * @param {string} action - the requested action.
 * @param {object} exec - the tool execution context.
 * @param {string} file - resolved block path, echoed back to the caller.
 * @returns {object|null} the refusal, or `null` when the call may proceed.
 */
export function refuseSubagentWrite(action, exec, file) {
  // Callers pass either the tool execution (handler) or a bare `ToolExecution`
  // (guard); both carry the calling agent, never the session's own header.
  const session = exec?.agent?.session ?? exec?.session
  if (action === 'read' || !isSubagentSession(session)) return null
  return {
    ok: false,
    code: 'READ_ONLY_SESSION',
    message: '子代理只能读记忆区，不能写入。',
    nextStep: '请把要记的内容放进给你的答复里，由主代理写。',
    actionName: action,
    file,
  }
}

/**
 * Resolve the block file for one call, or report why it cannot be resolved.
 * @returns {{ file: string } | { error: object }}
 */
function resolveFile(config) {
  const dataDir = config.dataDir
  if (!dataDir) {
    return {
      error: {
        ok: false,
        code: 'NO_BOT_DIR',
        message: '没有可用的数据目录，记忆区不可用',
        nextStep: '检查插件配置里的 dataDir。',
      },
    }
  }
  return { file: blockPath(dataDir, config.memoryBlockPath) }
}

/** The four actions, each returning a plain JSON result rather than throwing. */
function runRead(file, config) {
  const content = readBlock(file)
  const clamped = clampBlock(content, config.memoryBlockMaxChars)
  return {
    ok: true,
    action: 'read',
    content: clamped.text,
    chars: clamped.chars,
    maxChars: config.memoryBlockMaxChars,
    truncated: clamped.truncated,
    originalChars: clamped.original,
    file,
  }
}

function runWrite(file, text, config) {
  const chars = blockLength(text)
  const maxChars = config.memoryBlockMaxChars
  if (Number.isFinite(maxChars) && maxChars > 0 && chars > maxChars) {
    return {
      ok: false,
      code: 'MEMORY_BLOCK_TOO_LONG',
      message: `记忆区超限：${chars} 字，上限 ${maxChars} 字。内容没有写入。`,
      action: `把内容精简到 ${maxChars} 字以内再调用；或分多次用 append 追加。`,
      chars,
      maxChars,
      file,
    }
  }
  const written = writeBlock(file, text)
  return {
    ok: true,
    action: 'write',
    chars: written.chars,
    maxChars,
    cleared: written.cleared,
    file,
  }
}

function runAppend(file, text, config) {
  const current = readBlock(file)
  const base = current.trim()
  const next = base ? `${base}\n\n${text.trim()}` : text.trim()
  return runWrite(file, next, config)
}

/**
 * Execute one `memory_note` call.
 *
 * @param {object} args - `{ action, text? }`.
 * @param {object} exec - the tool execution context carrying `agent`.
 * @param {object} config - resolved plugin config.
 * @returns {object} a JSON result; failures are returned, never thrown.
 */
export function noteAction(args, exec, config) {
  const action = args?.action
  if (action !== 'read' && action !== 'write' && action !== 'append') {
    return {
      ok: false,
      code: 'BAD_ACTION',
      message: `未知的 action：${String(action)}`,
      nextStep: 'action 只能是 read、write 或 append。',
    }
  }

  // Identity before file resolution: a subagent must be told it cannot write
  // even on a host whose data directory is misconfigured, otherwise the error it
  // sees says `NO_BOT_DIR` and hides the real rule.
  const identityRefusal = refuseSubagentWrite(action, exec, null)
  if (identityRefusal) return identityRefusal

  const resolved = resolveFile(config)
  if (resolved.error) return resolved.error
  const { file } = resolved

  if (action === 'read') return runRead(file, config)

  const text = typeof args?.text === 'string' ? args.text : null
  if (text === null) {
    return {
      ok: false,
      code: 'TEXT_REQUIRED',
      message: `${action} 需要 text 参数。`,
      nextStep: '传入 text；要清空记忆区就用 write + 空字符串。',
    }
  }

  return action === 'write' ? runWrite(file, text, config) : runAppend(file, text, config)
}

/** The `memory_note` tool definition. */
export function defineNoteTool({ config }) {
  return defineTool({
    name: 'memory_note',
    description:
      'Read or update the memory block: a hand-editable Markdown file injected into every request as a system section. ' +
      'Use read before write when the block already has content. ' +
      'A subagent session can read but not write.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['read', 'write', 'append'],
        description: 'read returns the block; write replaces it; append adds after a blank line.',
      },
      text: {
        type: 'string',
        description:
          'New contents for write, or the text to add for append. Omit for read. ' +
          'An empty string on write clears the block and removes the file.',
      },
    },
    output: OUTPUT,
    execute(args, exec) {
      return noteAction(args, exec, config)
    },
  })
}

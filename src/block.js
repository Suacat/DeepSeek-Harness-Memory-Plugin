/**
 * The memory block: one human-editable Markdown file injected into every
 * request as a system-prompt section (requirement L).
 *
 * It is deliberately outside the database: a person edits `memory.md` with any
 * editor, and the next step sees the new text. Nothing here caches, so the
 * section callback can read on every `assemble()`.
 *
 * Length is counted in code points, not UTF-16 units, so one emoji is one
 * character and the configured ceiling means what a person expects.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** File name used when `memoryBlockPath` is empty. */
export const DEFAULT_BLOCK_FILE = 'memory.md'

/** Suffix appended to the truncation notice, kept next to the text it explains. */
const TRUNCATION_NOTE = (original, max) => `…（记忆区已按上限截断，原有 ${original} 字，上限 ${max} 字）`

/**
 * Resolve the block's absolute path.
 *
 * @param {string} dataDir - the plugin's data directory.
 * @param {string} configured - `memoryBlockPath`; empty means `<dataDir>/memory.md`.
 * @returns {string} absolute path of the block file.
 */
export function blockPath(dataDir, configured) {
  const custom = typeof configured === 'string' ? configured.trim() : ''
  if (custom) return resolve(custom)
  return resolve(join(dataDir, DEFAULT_BLOCK_FILE))
}

/**
 * Count characters the way a person counts them: by Unicode code point.
 *
 * @param {string} text - any string.
 * @returns {number} number of code points, so an emoji counts as one.
 */
export function blockLength(text) {
  if (!text) return 0
  return Array.from(String(text)).length
}

/**
 * Read the block. A missing file is normal (the block was never written), and
 * any other failure is reported once and treated as empty so a broken file
 * cannot block every request.
 *
 * @param {string} path - absolute path.
 * @param {object} [logger] - optional structured logger.
 * @returns {string} the file's text, or `''`.
 */
export function readBlock(path, logger) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    logger?.warn('BLOCK_READ_FAILED', {
      message: '读取记忆区失败，按空内容处理',
      impact: '本步系统提示里没有记忆区；记忆区文件本身未被改动',
      action: '检查该文件是否可读、编码是否为 UTF-8',
      step: 'readBlock',
      error,
      data: { file: path },
    })
    return ''
  }
}

/**
 * Replace the block atomically: write a sibling temporary file, then rename it
 * over the target, so a reader never sees a half-written file. An empty text
 * removes the file instead of leaving an empty one.
 *
 * @param {string} path - absolute path.
 * @param {string} text - new contents; `''` deletes the file.
 * @returns {{ cleared: boolean, chars: number }}
 */
export function writeBlock(path, text) {
  const value = typeof text === 'string' ? text : ''
  if (value === '') {
    rmSync(path, { force: true })
    return { cleared: true, chars: 0 }
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temp, value, 'utf8')
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  return { cleared: false, chars: blockLength(value) }
}

/**
 * Enforce the configured ceiling.
 *
 * A non-positive `maxChars` means "no limit". Truncation keeps the head of the
 * text and appends a notice stating how long the original was, because silently
 * cutting a person's memory block would look like data loss.
 *
 * @param {string} text - current contents.
 * @param {number} maxChars - ceiling in code points; `<= 0` disables the limit.
 * @returns {{ text: string, truncated: boolean, chars: number, original: number }}
 */
export function clampBlock(text, maxChars) {
  const value = typeof text === 'string' ? text : ''
  const original = blockLength(value)
  const max = Number(maxChars)
  if (!Number.isFinite(max) || max <= 0) {
    return { text: value, truncated: false, chars: original, original }
  }
  if (original <= max) return { text: value, truncated: false, chars: original, original }

  const points = Array.from(value)
  const note = TRUNCATION_NOTE(original, max)
  const noteLength = blockLength(note)
  // Keep at least the head; if the ceiling cannot even hold the notice, the
  // notice wins because an unexplained cut is worse than a short block.
  const room = Math.max(0, max - noteLength)
  const head = points.slice(0, room).join('')
  const clipped = `${head}${note}`
  return { text: clipped, truncated: true, chars: blockLength(clipped), original }
}

/**
 * System-prompt sections this plugin contributes.
 *
 * Both sections carry `interpolate: false`. The DSH cookbook states that every
 * section should set it explicitly (`contributing-system-messages.zh.md:76`):
 * the API default is `true` for compatibility, and leaving it on would expand
 * `{{name}}` or fail on an unknown variable even when the text is fixed.
 */

export const MEMORY_SECTION = {
  name: 'tool:memory',
  text:
    '任务结束（成功或失败）后调用一次 memory_save：写清做了什么、关键操作流程、结果；较长原文放 detail。' +
    '开始可能重复的工作前先 memory_recall（只返回摘要），摘要不足再用 memory_open 取详细记忆。' +
    '一个任务一条，不要当日记。记忆没有删除或修改接口。',
  interpolate: false,
  replacement: '记忆工具的用法说明已更新，以下为最新说明。',
  retirement: '记忆工具的用法说明不再适用。',
}

/**
 * How to use the memory block. Its text is constant; the block itself is a
 * separate section (`tool:memory-block`, registered in `tools.js` by
 * `registerBlockSection()`) whose `text` callback reads `<dataDir>/memory.md`
 * on every `assemble()`, so an outside edit lands on the next step.
 */
export const MEMORY_NOTE_SECTION = {
  name: 'tool:memory-note',
  text:
    '记忆区是一份由人手工维护的长期笔记（文件在 <dataDir>/memory.md），每次请求都会由 tool:memory-block 段现读并以系统提示的形式出现在你面前。' +
    '用 memory_note 读写：`read` 读取，`write` 整份替换，`append` 追加到末尾；`write` 传空字符串即清空。' +
    '要长期保留、需要人随时改的事实（偏好、约定、环境坑）写进记忆区；一次任务的过程与结果走 memory_save。' +
    '子代理只能 `read`，不能 `write`/`append`；子代理要记的内容写进给主代理的答复里。' +
    '（这条对子代理由注册表守卫与本工具两处同时拦截。）',
  interpolate: false,
  replacement: '记忆区工具的用法说明已更新，以下为最新说明。',
  retirement: '记忆区工具的用法说明不再适用。',
}

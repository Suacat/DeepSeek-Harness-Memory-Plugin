/**
 * Browser half of dsh-memory: a configuration card on the Plugins page,
 * modeled on the built-in settings pages (ui-settings-shell / agent-loop):
 * bind the Host entry's settings namespace through `ctx.configForms`, keep the
 * card alive only while that namespace is served, and write only on Save.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-memory',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-memory.config'
    const ITEM_ID = 'dsh-memory'
    /** Candidate Host entry ids; the root Include may prefix its rows. */
    const ENTRY_IDS = ['dsh-memory', 'include:dsh-memory']

    /** Volatile Config fields in display order (activation fields excluded). */
    const FIELDS = [
      { key: 'capacityBytes', kind: 'number' },
      { key: 'evictGraceDays', kind: 'number' },
      { key: 'embedDims', kind: 'number' },
      { key: 'recallLimit', kind: 'number' },
      { key: 'recallTokenBudget', kind: 'number' },
      { key: 'detailMaxChars', kind: 'number' },
      { key: 'userTextMaxChars', kind: 'number' },
      { key: 'journalMaxBytes', kind: 'number' },
      { key: 'includeSubagents', kind: 'boolean' },
      { key: 'filterSystemInjection', kind: 'boolean' },
      { key: 'memoryBlockMaxChars', kind: 'number' },
      { key: 'recencyBoost', kind: 'number' },
    ]

    const en = {
      title: 'Memory',
      summary: 'Local-first memory store.',
      description:
        'Tune the local memory store. Changes are staged until Save; clearing a field restores the inherited default. Saved values apply after the plugin reloads.',
      loading: 'Reading the Host configuration…',
      unavailable:
        'The Host serves no settings namespace for this entry. Its Config fields must be volatile for the form to appear.',
      readOnly: 'This deployment stores settings read-only.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved.',
      saveFailed: 'The Host did not accept these values; the draft was kept.',
      invalidNumber: 'Enter a number, or leave it empty to use the default.',
      resetAll: 'Reset all to defaults',
      overridden: 'overridden',
      capacityBytes: 'Storage budget (bytes)',
      evictGraceDays: 'Eviction grace (days)',
      embedDims: 'Embedding dimensions',
      recallLimit: 'Recall limit',
      recallTokenBudget: 'Recall token budget',
      detailMaxChars: 'Detail character cap',
      userTextMaxChars: 'User text cap (chars)',
      journalMaxBytes: 'Journal segment cap (bytes)',
      includeSubagents: 'Record subagents',
      filterSystemInjection: 'Filter system injections',
      memoryBlockMaxChars: 'Memory block character cap',
      recencyBoost: 'Recency weight',
    }

    const zh = {
      title: '记忆库',
      summary: '本地记忆库。',
      description:
        '调整本地记忆库参数。改动先暂存，点保存写入；清空字段恢复继承的默认值。保存的值在插件重载后生效。',
      loading: '正在读取 Host 配置…',
      unavailable: 'Host 没有为这个条目提供 settings 命名空间；Config 字段需要声明为 volatile 才会出现表单。',
      readOnly: '本部署的设置为只读。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存。',
      saveFailed: 'Host 没有接受这些值，草稿已保留。',
      invalidNumber: '请填数字；留空表示使用默认值。',
      resetAll: '全部恢复默认',
      overridden: '已覆盖',
      capacityBytes: '存储预算（字节）',
      evictGraceDays: '淘汰保护期（天）',
      embedDims: '向量维度',
      recallLimit: '召回条数',
      recallTokenBudget: '召回 token 预算',
      detailMaxChars: '原文上限（字符）',
      userTextMaxChars: '用户原话上限（字符）',
      journalMaxBytes: 'journal 段大小（字节）',
      includeSubagents: '记录子代理',
      filterSystemInjection: '过滤系统注入',
      memoryBlockMaxChars: '记忆区字数上限',
      recencyBoost: '时间衰减权重',
    }

    function toText(value) {
      if (value === undefined || value === null) return ''
      return String(value)
    }

    function draftOf(state) {
      const values = state && typeof state.value === 'object' && state.value !== null ? state.value : {}
      const draft = {}
      for (const field of FIELDS) draft[field.key] = toText(values[field.key])
      return draft
    }

    function draftOfDefaults(state) {
      const base = state && typeof state.base === 'object' && state.base !== null ? state.base : {}
      const draft = {}
      for (const field of FIELDS) draft[field.key] = toText(base[field.key])
      return draft
    }

    function baseOf(state, key) {
      if (!state || typeof state.base !== 'object' || state.base === null) return undefined
      return state.base[key]
    }

    function sameText(state, field, draft) {
      const values = state && typeof state.value === 'object' && state.value !== null ? state.value : {}
      return toText(values[field.key]) === draft[field.key]
    }

    function useMemoryForm(controller) {
      const subscribe = React.useCallback((listener) => controller.subscribe(listener), [controller])
      const snapshot = React.useCallback(() => controller.getSnapshot(), [controller])
      return React.useSyncExternalStore(subscribe, snapshot, snapshot)
    }

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-line-secondary, rgba(127,127,127,0.35))',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
    }

    function MemoryConfigPage(props) {
      const t = props.t
      const controller = props.dshMemory
      const state = useMemoryForm(controller)
      const status = state ? state.status : 'unavailable'
      const writable = Boolean(state && state.writable)
      const revision = state ? String(state.revision ?? '') : ''

      const [draft, setDraft] = React.useState(() => draftOf(state))
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')

      React.useEffect(() => {
        setDraft(draftOf(state))
        setNotice('')
      }, [revision, status])

      if (props.view === 'summary') return t('summary')
      if (status === 'loading') return h('p', { style: { margin: 0, fontSize: 13, opacity: 0.7 } }, t('loading'))
      if (status === 'unavailable' || !state) {
        return h('p', { style: { margin: 0, fontSize: 13, opacity: 0.7 } }, t('unavailable'))
      }

      const edit = (key) => (value) => {
        setNotice('')
        setDraft((current) => ({ ...current, [key]: value }))
      }

      const save = async () => {
        const ops = []
        for (const field of FIELDS) {
          if (sameText(state, field, draft)) continue
          const text = draft[field.key]
          const fallback = baseOf(state, field.key)
          if (field.kind === 'boolean') {
            const value = text === 'true'
            ops.push(value === fallback ? { op: 'unset', path: [field.key] } : { op: 'set', path: [field.key], value })
            continue
          }
          if (text.trim() === '') {
            ops.push({ op: 'unset', path: [field.key] })
            continue
          }
          const value = Number(text)
          if (!Number.isFinite(value)) {
            setNotice(t('invalidNumber'))
            return
          }
          ops.push(value === fallback ? { op: 'unset', path: [field.key] } : { op: 'set', path: [field.key], value })
        }
        if (ops.length === 0) {
          setNotice(t('saved'))
          return
        }
        setBusy(true)
        try {
          const accepted = await controller.mutate(ops, state.revision)
          setNotice(accepted ? t('saved') : t('saveFailed'))
        } catch (_error) {
          setNotice(t('saveFailed'))
        } finally {
          setBusy(false)
        }
      }

      const resetAll = () => {
        setDraft(draftOfDefaults(state))
        setNotice('')
      }

      const overridden = (key) =>
        Boolean(state.user && typeof state.user === 'object' && Object.hasOwn(state.user, key))

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 760 } },
        h('p', { style: { margin: 0, fontSize: 13, opacity: 0.7 } }, t('description')),
        !writable ? h('p', { style: { margin: 0, fontSize: 13, opacity: 0.7 } }, t('readOnly')) : null,
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          FIELDS.map((field) =>
            h(
              'label',
              {
                key: field.key,
                htmlFor: `dsh-memory-${field.key}`,
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'minmax(170px, 240px) 1fr',
                  alignItems: 'center',
                  gap: 12,
                  padding: '4px 0',
                },
              },
              h(
                'span',
                { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, lineHeight: '20px' } },
                t(field.key),
                overridden(field.key)
                  ? h(
                      'span',
                      {
                        style: {
                          fontSize: 11,
                          padding: '0 5px',
                          borderRadius: 4,
                          border: '1px solid currentColor',
                          opacity: 0.6,
                        },
                      },
                      t('overridden'),
                    )
                  : null,
              ),
              field.kind === 'boolean'
                ? h('input', {
                    id: `dsh-memory-${field.key}`,
                    type: 'checkbox',
                    checked: draft[field.key] === 'true',
                    disabled: !writable || busy,
                    onChange: (event) => edit(field.key)(event.target.checked ? 'true' : 'false'),
                    style: { width: 16, height: 16 },
                  })
                : h('input', {
                    id: `dsh-memory-${field.key}`,
                    type: 'text',
                    inputMode: 'numeric',
                    value: draft[field.key],
                    disabled: !writable || busy,
                    onChange: (event) => edit(field.key)(event.target.value),
                    style: inputStyle,
                  }),
            ),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              disabled: !writable || busy,
              onClick: save,
              style: {
                padding: '6px 14px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-line-secondary, rgba(127,127,127,0.35))',
                background: 'var(--dsw-alias-bg-primary, transparent)',
                color: 'inherit',
                font: 'inherit',
              },
            },
            busy ? t('saving') : t('save'),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !writable || busy,
              onClick: resetAll,
              style: {
                padding: '6px 14px',
                borderRadius: 6,
                border: '1px solid transparent',
                background: 'transparent',
                color: 'inherit',
                opacity: 0.7,
                font: 'inherit',
              },
            },
            t('resetAll'),
          ),
          notice ? h('span', { style: { fontSize: 12, opacity: 0.75 } }, notice) : null,
        ),
      )
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-memory: config dictionary')

      const controller = {
        form: undefined,
        subscribe(listener) {
          return this.form === undefined ? () => {} : this.form.subscribe(listener)
        },
        getSnapshot() {
          return this.form === undefined ? { status: 'loading' } : this.form.getSnapshot()
        },
        mutate(ops, revision) {
          return this.form === undefined ? Promise.resolve(false) : this.form.mutate(ops, revision)
        },
      }

      // Modeled on the built-in settings pages: register only while the Host
      // serves this entry's settings namespace.
      ctx.effect(
        () =>
          ctx.configForms.whileServed(ENTRY_IDS, (served) => {
            const entryId = served.has(ENTRY_IDS[0]) ? ENTRY_IDS[0] : ENTRY_IDS[1]
            controller.form = ctx.configForms.get(entryId)
            return ctx.slots.inject('plugins.item', () =>
              ctx.slots.register(
                {
                  name: 'plugins.item',
                  id: ITEM_ID,
                  order: 90,
                  label: () => t('title'),
                  locale: NS,
                  inject: () => ({ dshMemory: controller }),
                },
                MemoryConfigPage,
              ),
            )
          }),
        'dsh-memory: config page',
      )
    }

    return { apply, inject }
  },
})

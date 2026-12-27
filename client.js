// dsh-find client：composer-dock「找同类」按钮 + 结果面板 + 配置表单
// 纯 DOM（非 React 组件），照搬仓库根 client.js 的 MutationObserver 兜底重挂模式。
// 会话 cwd 取法与 app 端一致：ctx.sessions.list.getSnapshot().byId[?]?.cwd
// （参照 dsh-client-ui-conversation 的 sessions.list.getSnapshot().byId[sessionId]?.cwd）。
// m04619: i18n via ctx.locale（zh/en dicts + fallback），排序切换、结果数量设置、加载更多。

window.__ModuleLoader__.load({
  id: 'dsh-find-project',
  factory: (require) => {
    // settings.section slot renderer is a React component (slots contract), so
    // the client needs React. Available via the ModuleLoader require (same as
    // sessionkit); without it the settings page entry is skipped.
    let React = null
    try {
      React = require('react')
    } catch {
      React = null
    }

    const module = { exports: {} }

    // ---- i18n (m04619) ----
    // Bound through ctx.locale when available; otherwise fall back to the zh
    // table (or en for non-zh navigator languages) with the same {param}
    // interpolation contract.
    const NS = 'dsh-find'
    const DICTS = {
      zh: {
        // m05875: the server reports the pool size; when it's drained show
        // this line instead of a load-more button that only yields a few.
        // m07114: agent tool card (settings-gated, default off)
        'section.agentTool.title': 'Agent 工具',
        'section.agentTool.desc': '开启后，对话里的 agent 可直接调用 find_similar_repos 工具：为指定目录的项目搜索同类 GitHub 仓库，结果直接展示在对话中（默认关闭，开关即时生效）。',
        'field.agentTool.enabled': '启用 agent 工具',
        'field.agentTool.enabled.hint': '每次调用发起 1-5 次 GitHub 搜索（匿名限流 10 次/分钟）；无需重启',
        'sort.relevance': '相关度',
        'sort.stars': '星数',
        'sort.updated': '最近更新',
        'panel.agentToggle': '找项目', // m07454: 输入框旁的快捷开关（找同类入口按钮已按用户要求移除）
        // m03271: corporate MITM re-signs HTTPS — node rejects the unknown root
        'settings.title': '找同类项目',
        'settings.desc': '输入框旁的「找项目」开关控制 agent 工具：开启后对话里的 agent 可直接调用 find_similar_repos 搜同类仓库，结果展示在对话中。下方配置全局生效。',
        'config.resetDefaults': '恢复默认权重',
        'config.resetToDefaults': '已填入默认权重，记得保存',
        'config.advanced': '高级设置（代理 / 证书 / LLM / 评分权重 / 结果过滤）',
        'config.summary': '当前：{token} · {sort} · 每次 {limit} 条 · Agent 工具{agent}',
        'config.summary.anonymous': '匿名搜索',
        'config.summary.token': '已配置 token',
        'config.summary.agentOn': '已开启',
        'config.summary.agentOff': '已关闭',
        'config.save': '保存',
        'config.saving': '保存中…',
        'config.saved': '已保存',
        'config.saveFailed': '保存失败：{msg}',
        'config.invalidNumber': '无效数值：{label}（需 ≥0 的数字）',
        'config.invalidCsv': '无效输入：{label}（需至少一个值）',
        'config.defaultUnset': '默认（不修改）',
        'config.on': '开启',
        'config.off': '关闭',
        'section.github.title': 'GitHub 访问',
        'section.github.desc': '搜索走 GitHub 官方 Search API：带 token 每分钟 30 次，匿名 10 次。',
        'field.token': 'GitHub Token',
        'field.token.hint': '可选，留空 = 匿名搜索',
        'field.proxy': '代理地址',
        'field.proxy.hint': '可选，如 http://127.0.0.1:7890',
        'field.tls': '跳过 HTTPS 证书校验',
        'field.tls.hint': '仅当提示「证书校验失败」且信任本机网络时开启',
        'section.llm.title': 'LLM 增强',
        'section.llm.desc': '用模型为搜索结果生成中文简介。dsh = 跟随当前会话模型（推荐）。',
        'field.mode': '模式',
        'option.defaultFollow': '默认（跟随会话模型）',
        'option.dsh': 'dsh（跟随会话模型）',
        'option.openai': 'openai（自填兼容端点）',
        'field.baseUrl': 'Base URL',
        'field.baseUrl.hint': '仅 openai 模式需要，如 https://api.openai.com/v1',
        'field.apiKey': 'API Key',
        'field.apiKey.hint': '仅 openai 模式需要',
        'field.model': '模型名',
        'field.model.hint': '仅 openai 模式需要，如 gpt-4o-mini',
        'section.results.title': '结果数量与排序',
        'section.results.desc': '面板单次展示的结果数与默认排序。加载更多按 10 条递增。',
        'field.limit': '结果数量',
        'field.limit.hint': '默认 10，最多 50',
        'field.sort': '默认排序',
        'field.sort.hint': '面板首次打开时使用的排序',
        'option.defaultRelevance': '默认（相关度）',
        'section.weights.title': '评分权重',
        'section.weights.desc': '相关度 = 各项加权之和。留空 = 使用默认值。',
        'field.weight.language': '语言匹配',
        'field.weight.language.hint': '默认 25',
        'field.weight.keywordPerHit': '每关键词命中',
        'field.weight.keywordPerHit.hint': '默认 5',
        'field.weight.keywordCap': '关键词得分上限',
        'field.weight.keywordCap.hint': '默认 45',
        'field.weight.stars': '星数',
        'field.weight.stars.hint': '默认 20',
        'field.weight.recent': '两年内更新',
        'field.weight.recent.hint': '默认 10',
        'section.filters.title': '结果过滤',
        'section.filters.desc': '搜索后先过滤再排序。留空 = 使用默认值。',
        'field.minStars': '最少星数',
        'field.minStars.hint': '默认 0（不过滤）',
        'field.excludeForks': '排除 fork',
        'field.excludeForks.hint': '默认关闭',
        'field.excludeArchived': '排除已归档',
        'field.excludeArchived.hint': '默认开启（滤掉「Moved to …」空壳仓库）',
        'field.languages': '语言白名单',
        'field.languages.hint': '逗号分隔，如 JavaScript, TypeScript；留空 = 不限',
      },
      en: {
        // m07114: agent tool card (settings-gated, default off)
        'section.agentTool.title': 'Agent tool',
        'section.agentTool.desc': 'When enabled, the conversation agent can call the find_similar_repos tool to search GitHub for repos similar to a local project; results appear in the conversation. Off by default; the switch takes effect immediately.',
        'field.agentTool.enabled': 'Enable agent tool',
        'field.agentTool.enabled.hint': 'Each call issues 1-5 GitHub searches (anonymous limit 10/min); no restart needed',
        'sort.relevance': 'Relevance',
        'sort.stars': 'Stars',
        'sort.updated': 'Recently updated',
        'panel.agentToggle': 'Find projects', // m07454: composer quick toggle, renamed
        'settings.title': 'Similar projects',
        'settings.desc': 'The "Find projects" toggle next to the composer controls the agent tool: when on, the conversation agent can call find_similar_repos and results render in the conversation. Settings below apply globally.',
        'config.resetDefaults': 'Restore default weights',
        'config.resetToDefaults': 'Defaults filled in — remember to save',
        'config.advanced': 'Advanced (proxy / TLS / LLM / scoring weights / filters)',
        'config.summary': 'Now: {token} · {sort} · {limit} per run · agent tool {agent}',
        'config.summary.anonymous': 'anonymous',
        'config.summary.token': 'token configured',
        'config.summary.agentOn': 'on',
        'config.summary.agentOff': 'off',
        'config.save': 'Save',
        'config.saving': 'Saving…',
        'config.saved': 'Saved',
        'config.saveFailed': 'Save failed: {msg}',
        'config.invalidNumber': 'Invalid number for {label} (expected a number ≥ 0)',
        'config.invalidCsv': 'Invalid input for {label} (need at least one value)',
        'config.defaultUnset': 'Default (leave unchanged)',
        'config.on': 'On',
        'config.off': 'Off',
        'section.github.title': 'GitHub access',
        'section.github.desc': 'Searches use the official GitHub Search API: 30 req/min with a token, 10 anonymous.',
        'field.token': 'GitHub Token',
        'field.token.hint': 'Optional; leave empty for anonymous search',
        'field.proxy': 'Proxy URL',
        'field.proxy.hint': 'Optional, e.g. http://127.0.0.1:7890',
        'field.tls': 'Skip HTTPS certificate verification',
        'field.tls.hint': 'Only enable when prompted about certificate failures and you trust this network',
        'section.llm.title': 'LLM enhancement',
        'section.llm.desc': 'Uses a model to generate Chinese summaries for results. dsh = follow the current session model (recommended).',
        'field.mode': 'Mode',
        'option.defaultFollow': 'Default (follow session model)',
        'option.dsh': 'dsh (follow session model)',
        'option.openai': 'openai (custom OpenAI-compatible endpoint)',
        'field.baseUrl': 'Base URL',
        'field.baseUrl.hint': 'openai mode only, e.g. https://api.openai.com/v1',
        'field.apiKey': 'API Key',
        'field.apiKey.hint': 'openai mode only',
        'field.model': 'Model name',
        'field.model.hint': 'openai mode only, e.g. gpt-4o-mini',
        'section.results.title': 'Result count & order',
        'section.results.desc': 'How many results the panel shows per round, and the default order. "Load more" adds 10 at a time.',
        'field.limit': 'Result count',
        'field.limit.hint': 'Default 10, max 50',
        'field.sort': 'Default sort',
        'field.sort.hint': 'Order used when the panel first opens',
        'option.defaultRelevance': 'Default (relevance)',
        'section.weights.title': 'Scoring weights',
        'section.weights.desc': 'Relevance is the weighted sum. Leave empty for defaults.',
        'field.weight.language': 'Language match',
        'field.weight.language.hint': 'Default 25',
        'field.weight.keywordPerHit': 'Per-keyword hit',
        'field.weight.keywordPerHit.hint': 'Default 5',
        'field.weight.keywordCap': 'Keyword score cap',
        'field.weight.keywordCap.hint': 'Default 45',
        'field.weight.stars': 'Stars',
        'field.weight.stars.hint': 'Default 20',
        'field.weight.recent': 'Updated within 2 years',
        'field.weight.recent.hint': 'Default 10',
        'section.filters.title': 'Result filters',
        'section.filters.desc': 'Applied before ranking. Leave empty for defaults.',
        'field.minStars': 'Minimum stars',
        'field.minStars.hint': 'Default 0 (no filtering)',
        'field.excludeForks': 'Exclude forks',
        'field.excludeForks.hint': 'Off by default',
        'field.excludeArchived': 'Exclude archived',
        'field.excludeArchived.hint': 'On by default (filters out "Moved to …" stub repos)',
        'field.languages': 'Language whitelist',
        'field.languages.hint': 'Comma separated, e.g. JavaScript, TypeScript; empty = any',
      },
    }
    let _t = null
    function detectLang() {
      try {
        const lang = (navigator?.language || navigator?.languages?.[0] || 'zh').toLowerCase()
        return lang.startsWith('zh') ? 'zh' : 'en'
      } catch {
        return 'zh'
      }
    }
    function t(key, params) {
      if (_t) {
        const s = _t(key, params)
        if (s && s !== key) return s
      }
      const dict = DICTS[detectLang()] ?? DICTS.zh
      let s = dict[key] ?? DICTS.zh[key] ?? key
      if (params) {
        for (const [k, v] of Object.entries(params)) s = s.split('{' + k + '}').join(String(v))
      }
      return s
    }

    function el(tag, attrs, ...children) {
      const node = document.createElement(tag)
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (k === 'style' && typeof v === 'object') Object.assign(node.style, v)
          else if (k === 'onClick') node.addEventListener('click', v)
          else if (v !== undefined && v !== null) node.setAttribute(k, String(v))
        }
      }
      for (const child of children) {
        if (child === null || child === undefined) continue
        node.append(child)
      }
      return node
    }

    // Settings-page config form (m03752). This is now the ONLY config UI: the
    // panel's ⚙ entry was removed. Field kinds: text | number | bool | select |
    // csv. Dotted keys nest into the POST body ({ llm: {...} } etc.).
    // m04619: labels/hints are i18n keys (t()); the「结果数量与排序」card was
    // added (limit + default sort).
    const CONFIG_SECTIONS = [
      {
        titleKey: 'section.github.title',
        descKey: 'section.github.desc',
        fields: [
          { key: 'token', labelKey: 'field.token', hintKey: 'field.token.hint' },
          { key: 'proxy', labelKey: 'field.proxy', hintKey: 'field.proxy.hint' },
          {
            key: 'tlsAllowUnauthorized',
            labelKey: 'field.tls',
            hintKey: 'field.tls.hint',
            kind: 'bool',
          },
        ],
      },
      {
        advanced: true,
        titleKey: 'section.llm.title',
        descKey: 'section.llm.desc',
        fields: [
          {
            key: 'llm.mode',
            labelKey: 'field.mode',
            kind: 'select',
            options: [
              ['', 'option.defaultFollow'],
              ['dsh', 'option.dsh'],
              ['openai', 'option.openai'],
            ],
          },
          { key: 'llm.baseUrl', labelKey: 'field.baseUrl', hintKey: 'field.baseUrl.hint' },
          { key: 'llm.apiKey', labelKey: 'field.apiKey', hintKey: 'field.apiKey.hint' },
          { key: 'llm.model', labelKey: 'field.model', hintKey: 'field.model.hint' },
        ],
      },
      {
        titleKey: 'section.results.title',
        descKey: 'section.results.desc',
        fields: [
          { key: 'limit', labelKey: 'field.limit', hintKey: 'field.limit.hint', kind: 'number' },
          {
            key: 'sort',
            labelKey: 'field.sort',
            hintKey: 'field.sort.hint',
            kind: 'select',
            options: [
              ['', 'option.defaultRelevance'],
              ['relevance', 'sort.relevance'],
              ['stars', 'sort.stars'],
              ['updated', 'sort.updated'],
            ],
          },
        ],
      },
      {
        advanced: true,
        titleKey: 'section.weights.title',
        descKey: 'section.weights.desc',
        fields: [
          { key: 'scoring.weights.language', labelKey: 'field.weight.language', hintKey: 'field.weight.language.hint', kind: 'number' },
          { key: 'scoring.weights.keywordPerHit', labelKey: 'field.weight.keywordPerHit', hintKey: 'field.weight.keywordPerHit.hint', kind: 'number' },
          { key: 'scoring.weights.keywordCap', labelKey: 'field.weight.keywordCap', hintKey: 'field.weight.keywordCap.hint', kind: 'number' },
          { key: 'scoring.weights.stars', labelKey: 'field.weight.stars', hintKey: 'field.weight.stars.hint', kind: 'number' },
          { key: 'scoring.weights.recent', labelKey: 'field.weight.recent', hintKey: 'field.weight.recent.hint', kind: 'number' },
        ],
      },
      {
        advanced: true,
        titleKey: 'section.filters.title',
        descKey: 'section.filters.desc',
        fields: [
          { key: 'filters.minStars', labelKey: 'field.minStars', hintKey: 'field.minStars.hint', kind: 'number' },
          { key: 'filters.excludeForks', labelKey: 'field.excludeForks', hintKey: 'field.excludeForks.hint', kind: 'bool' },
          {
            key: 'filters.excludeArchived',
            labelKey: 'field.excludeArchived',
            hintKey: 'field.excludeArchived.hint',
            kind: 'bool',
          },
          {
            key: 'filters.languages',
            labelKey: 'field.languages',
            hintKey: 'field.languages.hint',
            kind: 'csv',
          },
        ],
      },
      {
        // m07114: agent tool — settings gate (registration happens when the
        // host provides dsh-tools; the switch gates every call)
        titleKey: 'section.agentTool.title',
        descKey: 'section.agentTool.desc',
        fields: [
          { key: 'agentTool.enabled', labelKey: 'field.agentTool.enabled', hintKey: 'field.agentTool.enabled.hint', kind: 'bool' },
        ],
      },
    ]

    // m12714 (plan 2): the weights card gets a "restore defaults" button.
    // Keep these in sync with DEFAULT_WEIGHTS in score.js (the client bundle\n    // cannot import server code, so the table is duplicated).
    const WEIGHT_DEFAULTS = {
      'scoring.weights.language': 25,
      'scoring.weights.keywordPerHit': 5,
      'scoring.weights.keywordCap': 45,
      'scoring.weights.stars': 20,
      'scoring.weights.recent': 10,
    }

    // settings page (m03063): configForm accepts an initial config (from
    // GET /api/dsh-find/config) to prefill inputs.
    function configForm(initial = null) {
      // dotted keys nest into { llm: {...} } so the form actually writes
      // mode/baseUrl/apiKey/model (route only merges body.llm). Empty text =
      // explicitly clear the stored value; empty number/bool = leave unchanged.
      const setNested = (obj, dottedKey, value) => {
        const parts = dottedKey.split('.')
        let node = obj
        for (let i = 0; i < parts.length - 1; i += 1) {
          node[parts[i]] ??= {}
          node = node[parts[i]]
        }
        node[parts[parts.length - 1]] = value
      }
      const valOf = (dottedKey) => {
        const parts = dottedKey.split('.')
        let node = initial
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (node == null || typeof node !== 'object') return undefined
          node = node[parts[i]]
        }
        return node == null ? undefined : node[parts[parts.length - 1]]
      }

      const inputStyle = {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2, #ddd)',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-l1, transparent)',
        color: 'inherit',
        padding: '5px 8px',
        fontSize: '12px',
        fontFamily: 'inherit',
      }

      const inputs = {}
      const box = el('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
          maxWidth: '680px',
        },
      })

      // m11655: two tiers. Daily fields (token / agent switch / result count)
      // stay flat; proxy, TLS, LLM, weights and filters fold into one
      // collapsible "advanced" block so the first screen has five controls
      // instead of nineteen. <details> is native, so no state management.
      // m12714 (plan 2): one-line state summary above the form, so the common
      // questions ("am I anonymous? which sort? how many rows?") are answered
      // without opening anything. Values come from the prefilled config.
      const buildSummary = () => {
        const token = valOf('token')
        const sortRaw = valOf('sort')
        const limitRaw = valOf('limit')
        const agentRaw = valOf('agentTool.enabled')
        const sortLabel =
          sortRaw === 'stars' ? t('sort.stars')
          : sortRaw === 'updated' ? t('sort.updated')
          : t('sort.relevance')
        const limit = Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0 ? Number(limitRaw) : 10
        return t('config.summary', {
          token: typeof token === 'string' && token ? t('config.summary.token') : t('config.summary.anonymous'),
          sort: sortLabel,
          limit,
          agent: agentRaw === true ? t('config.summary.agentOn') : t('config.summary.agentOff'),
        })
      }

      const summaryEl = el('div', {
        'data-dsh-find': 'config-summary',
        style: {
          fontSize: '11.5px',
          color: 'var(--dsw-alias-label-tertiary, #888)',
        },
      }, buildSummary())

      const basicSections = CONFIG_SECTIONS.filter((sec) => !sec.advanced)
      const advancedSections = CONFIG_SECTIONS.filter((sec) => sec.advanced)

      const buildSection = (section) => {
        const card = el('div', {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            border: '1px solid var(--dsw-alias-border-l1, #eee)',
            borderRadius: '8px',
            padding: '12px 14px',
          },
        })
        card.append(
          el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            el('strong', { style: { fontSize: '13px', fontWeight: '600' } }, t(section.titleKey)),
            el('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-tertiary, #888)' } }, t(section.descKey)),
          ),
        )
        // m13407: weights (5 short numbers) and filters (3 short + 1 csv) get a
        // wrapping grid; the rest stay one-per-row because their inputs are
        // full-width text (token, baseUrl, apiKey, model, proxy).
        const gridSections = new Set(['section.weights.title', 'section.filters.title'])
        const useGrid = gridSections.has(section.titleKey)
        const fieldBox = useGrid
          ? el('div', {
              style: {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                gap: '10px 14px',
                alignItems: 'start',
              },
            })
          : card
        for (const field of section.fields) {
          const kind = field.kind ?? 'text'
          const row = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } })
          const labelId = `dsh-find-${field.key.replace(/\./g, '-')}`
          const label = el('label', {
            for: labelId,
            style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #555)' },
          }, t(field.labelKey))
          let control
          if (kind === 'select') {
            control = el('select', {
              id: labelId,
              'data-dsh-find': `config-${field.key.replace(/\./g, '-')}`,
              style: { ...inputStyle, cursor: 'pointer' },
            })
            for (const [value, labelKey] of field.options) {
              const opt = el('option', { value }, t(labelKey))
              control.append(opt)
            }
          } else if (kind === 'bool') {
            control = el('select', {
              id: labelId,
              'data-dsh-find': `config-${field.key.replace(/\./g, '-')}`,
              style: { ...inputStyle, cursor: 'pointer' },
            })
            for (const [value, labelKey] of [['', 'config.defaultUnset'], ['true', 'config.on'], ['false', 'config.off']]) {
              control.append(el('option', { value }, t(labelKey)))
            }
          } else {
            control = el('input', {
              id: labelId,
              'data-dsh-find': `config-${field.key.replace(/\./g, '-')}`,
              inputmode: kind === 'number' ? 'numeric' : undefined,
              style: kind === 'number' && !useGrid ? { ...inputStyle, maxWidth: '140px' } : inputStyle,
            })
          }
          inputs[field.key] = control
          row.append(label, control)
          if (field.hintKey) {
            row.append(
              el('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #888)' } }, t(field.hintKey)),
            )
          }
          fieldBox.append(row)
        }
        if (useGrid) card.append(fieldBox)
        if (section.titleKey === 'section.weights.title') {
          card.append(
            el('button', {
              'data-dsh-find': 'weights-reset',
              onClick: () => {
                for (const field of section.fields) {
                  const dv = WEIGHT_DEFAULTS[field.key]
                  if (dv !== undefined && inputs[field.key]) inputs[field.key].value = String(dv)
                }
                // reset only fills the inputs; the user still has to save
                status.textContent = t('config.resetToDefaults')
                setTimeout(() => {
                  if (status.textContent === t('config.resetToDefaults')) status.textContent = ''
                }, 2000)
              },
              style: {
                alignSelf: 'flex-start',
                border: '1px solid var(--dsw-alias-border-l2, #ddd)',
                borderRadius: '6px',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, #555)',
                cursor: 'pointer',
                padding: '3px 10px',
                fontSize: '11.5px',
              },
            }, t('config.resetDefaults')),
          )
        }

        return card
      }

      box.append(summaryEl)
      for (const section of basicSections) box.append(buildSection(section))
      if (advancedSections.length) {
        const details = el('details', {
          'data-dsh-find': 'config-advanced',
          style: {
            border: '1px solid var(--dsw-alias-border-l1, #eee)',
            borderRadius: '8px',
            padding: '10px 14px',
          },
        })
        details.append(
          el('summary', {
            style: { cursor: 'pointer', fontSize: '12.5px', fontWeight: '600', color: 'var(--dsw-alias-label-secondary, #555)' },
          }, t('config.advanced')),
        )
        const inner = el('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' },
        })
        for (const section of advancedSections) inner.append(buildSection(section))
        details.append(inner)
        box.append(details)
      }

      // prefill from GET /api/dsh-find/config; null/'' stays empty so saves keep
      // the "empty text = clear" semantics.
      if (initial && typeof initial === 'object') {
        for (const section of CONFIG_SECTIONS) {
          for (const field of section.fields) {
            const v = valOf(field.key)
            const control = inputs[field.key]
            if (v === undefined || v === null || v === '') continue
            if (field.kind === 'bool' || field.kind === 'select') {
              const s = String(v)
              if ([...control.options].some((o) => o.value === s)) control.value = s
            } else if (field.kind === 'csv') {
              if (Array.isArray(v)) control.value = v.join(', ')
            } else if (typeof v === 'string') {
              control.value = v
            } else if (typeof v === 'number' && Number.isFinite(v)) {
              control.value = String(v)
            }
          }
        }
      }

      const status = el('span', {
        style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #888)' },
      })
      const saveBtn = el(
        'button',
        {
          onClick: async () => {
            const body = {}
            for (const section of CONFIG_SECTIONS) {
              for (const field of section.fields) {
                const raw = inputs[field.key].value
                const v = typeof raw === 'string' ? raw.trim() : raw
                const kind = field.kind ?? 'text'
                if (kind === 'bool') {
                  // empty = leave unchanged (do not send the key)
                  if (v) setNested(body, field.key, v === 'true')
                  continue
                }
                if (kind === 'select') {
                  if (v) setNested(body, field.key, v)
                  continue
                }
                if (kind === 'number') {
                  if (!v) continue
                  const n = Number(v)
                  if (!Number.isFinite(n) || n < 0) {
                    status.textContent = t('config.invalidNumber', { label: t(field.labelKey) })
                    return
                  }
                  setNested(body, field.key, n)
                  continue
                }
                if (kind === 'csv') {
                  if (!v) continue
                  const list = v.split(',').map((x) => x.trim()).filter(Boolean)
                  if (!list.length) {
                    status.textContent = t('config.invalidCsv', { label: t(field.labelKey) })
                    return
                  }
                  setNested(body, field.key, list)
                  continue
                }
                // text: empty string explicitly unsets the stored value
                setNested(body, field.key, v)
              }
            }
            status.textContent = t('config.saving')
            try {
              const res = await fetch('/api/dsh-find/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              })
              const data = await res.json()
              status.textContent = data?.ok ? t('config.saved') : t('config.saveFailed', { msg: res.status })
              if (data?.ok) {
                // local config was just replaced server-side; reload the
                // summary from the authoritative GET so limit/sort/agent
                // clamping (1-50 etc.) is reflected, not the raw input
                try {
                  const cur = await fetch('/api/dsh-find/config')
                  const next = await cur.json()
                  initial = next && typeof next === 'object' ? next : initial
                } catch { /* keep the optimistic summary */ }
                summaryEl.textContent = buildSummary()
                setTimeout(() => (status.textContent = ''), 1500)
              }
            } catch (err) {
              status.textContent = t('config.saveFailed', { msg: err?.message ?? err })
            }
          },
          style: {
            border: '0',
            borderRadius: '6px',
            background: 'var(--dsw-alias-brand-primary, #1f6feb)',
            color: '#fff',
            cursor: 'pointer',
            padding: '5px 16px',
            fontSize: '12px',
            fontWeight: '500',
          },
        },
        t('config.save'),
      )
      box.append(
        el('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, saveBtn, status),
      )
      return box
    }

    function mountButton(ctx) {
      const docks = document.querySelectorAll('[data-composer-dock]')
      for (const dock of docks) {
        if (dock.querySelector('[data-dsh-find="agent-toggle"]')) continue
        // m07311: 输入框快捷开关（m07454 起是唯一的入口按钮：原「找同类」
        // 面板按钮已按用户要求移除；点击这个开关 = 切换 agent 工具开/关，
        // 状态从 GET /api/dsh-find/config 异步加载，POST 后即时生效）。
        const agBtn = el(
          'button',
          {
            'data-dsh-find': 'agent-toggle',
            title: t('field.agentTool.enabled.hint'),
            onClick: () => toggleAgentTool(agBtn),
            style: {},
          },
          '○ ' + t('panel.agentToggle'),
        )
        // m07454: 外观与旁边原生按钮一致——不猜主题变量，直接克隆 dock 里
        // 最后一个原生 button（我们插在末尾，它左边就是邻居，如「N 轮」徽标）
        // 的 computed style（暗色主题/改版自动跟随）。
        const natives = dock.querySelectorAll('button:not([data-dsh-find])')
        const native = natives.length ? natives[natives.length - 1] : null
        if (native) {
          const cs = getComputedStyle(native)
          const keep = [
            'background',
            'backgroundColor',
            'border',
            'borderRadius',
            'boxShadow',
            'color',
            'cursor',
            'fontSize',
            'fontWeight',
            'height',
            'lineHeight',
            'minHeight',
            'padding',
            'fontFamily',
          ]
          for (const k of keep) agBtn.style[k] = cs[k]
        } else {
          // 没找到原生按钮时的兜底（中性样式）
          agBtn.style.border = '1px solid var(--dsw-alias-border-l2, #ddd)'
          agBtn.style.borderRadius = '6px'
          agBtn.style.background = 'transparent'
          agBtn.style.color = 'var(--dsw-alias-label-secondary, #666)'
          agBtn.style.cursor = 'pointer'
          agBtn.style.fontSize = '12px'
          agBtn.style.padding = '2px 8px'
        }
        agBtn.style.marginLeft = '6px'
        agBtn.style.flex = 'none'
        dock.append(agBtn)
        refreshAgentToggle(agBtn)
      }
    }

    // m07311: 快捷开关辅助函数。字形 ● = 开、○ = 关；颜色保持主题中性
    // （不依赖不保证存在的 accent 别名变量）。
    function setAgentToggleLabel(btn, on) {
      btn.textContent = (on ? '● ' : '○ ') + t('panel.agentToggle')
      btn.dataset.agentEnabled = on ? 'true' : 'false'
    }

    async function refreshAgentToggle(btn) {
      try {
        const res = await fetch('/api/dsh-find/config')
        const data = await res.json()
        setAgentToggleLabel(btn, data?.config?.agentTool?.enabled === true)
      } catch {
        // 读不到就保持默认关标签；设置页仍是最终事实来源
      }
    }

    async function toggleAgentTool(btn) {
      const next = btn.dataset.agentEnabled !== 'true'
      setAgentToggleLabel(btn, next) // 乐观更新；失败时下面回滚
      try {
        const res = await fetch('/api/dsh-find/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agentTool: { enabled: next } }),
        })
        if (!res.ok) throw new Error('status ' + res.status)
      } catch {
        setAgentToggleLabel(btn, !next)
      }
    }

    // settings page (m03063): register a settings.section entry that renders the
    // config form, prefilled from GET /api/dsh-find/config. The slot renderer is
    // a React component; our DOM form is mounted into its container via a ref
    // callback (no hooks needed). This is the only config entry (m03752).
    function registerSettingsSection(ctx) {
      if (!React || typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function') return
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'dsh-find',
            order: 100,
            label: 'dsh-find-projects',
          },
          () =>
            React.createElement('div', {
              ref: async (node) => {
                if (!node) return
                // React can re-run the ref on the same node; mount the form once.
                if (node.getAttribute('data-dsh-find') === 'settings-root') return
                node.setAttribute('data-dsh-find', 'settings-root')
                node.style.padding = '4px 2px 24px'
                let config = null
                try {
                  const res = await fetch('/api/dsh-find/config')
                  if (res.ok) {
                    const data = await res.json()
                    if (data && typeof data === 'object' && data.config) config = data.config
                  }
                } catch {
                  config = null
                }
                const head = el('div', {
                  style: { display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '14px' },
                })
                head.append(
                  el('strong', { style: { fontSize: '15px', fontWeight: '600' } }, t('settings.title')),
                  el(
                    'span',
                    { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #888)' } },
                    t('settings.desc'),
                  ),
                )
                node.append(head, configForm(config))
              },
            }),
        ),
      )
    }

    module.exports = {
      name: 'dsh-find-project',
      inject: ['sessions', 'slots', 'locale'],
      apply(ctx) {
        // m04619: bind the locale dictionaries; t() falls back to the zh/en
        // tables when ctx.locale is unavailable (e.g. old host builds).
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function' && typeof ctx.locale.bind === 'function') {
            ctx.locale.register(NS, DICTS)
            _t = ctx.locale.bind(NS)
          }
        } catch {
          _t = null
        }
        mountButton(ctx)
        registerSettingsSection(ctx)
        const observer = new MutationObserver(() => mountButton(ctx))
        observer.observe(document.body, { childList: true, subtree: true })
        ctx.on('dispose', () => {
          observer.disconnect()
          document
            .querySelectorAll('[data-dsh-find="agent-toggle"]')
            .forEach((b) => b.remove())
        })
      },
    }
    return module.exports
  },
})

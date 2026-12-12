# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.1] - 2026-12-12

### Changed

- **Settings form is readable at a glance** (m12714): the nineteen controls
  used to be one flat wall of six cards. Daily fields (token, agent switch,
  result count / sort) now stay on the first screen; proxy, TLS, LLM, scoring
  weights and result filters fold into a native `<details>` "advanced" block,
  so nothing is hidden behind a custom expander that could lose its state.
- **One-line state summary** above the form answers the usual questions
  without opening anything: anonymous vs. token, default sort, how many rows
  per run, and whether the agent tool is on. The line is refreshed from
  `GET /api/dsh-find/config` after a save, so clamped values (limit 1-50)
  show what actually got stored, not what was typed.

### Added

- **Restore default weights** (m12714): one button in the scoring card fills
  the five weight inputs back to `DEFAULT_WEIGHTS`. It only fills the inputs —
  saving is still explicit — and `test/client-defaults.test.js` fails if the
  client copy ever drifts from `score.js`.

## [0.5.0] - 2026-12-11

### Added

- **README-body recall** (m11655): the broad fallback query now carries
  `in:name,description,readme`, so projects that only describe themselves in
  their README are no longer invisible. Measured on the live API:
  `local-first+notes+in:readme` returns 156,709 hits against 5,270 without the
  qualifier — the README coverage was never missing, only unused. The
  qualifier is folded into the existing fallback query instead of adding a
  sixth one, so the anonymous 5-search budget is unchanged.
- **Material增量 for the leading candidates** (m11655): with a GitHub token,
  evidence now also carries each candidate's production dependency list
  (names only) and its top-level directory listing, rendered as `依赖：…` /
  `顶层目录：…`. Two extra requests per candidate, token tier only.
- **`npm run check:peers`** (m11655): validates `engines.dsh` and the
  `@deepseek-ai/dsh-tools` peer range against the DSH actually installed
  (`--dsh <version>`, the host app layout, or a `dsh` on PATH), and warns
  when the running host is below the declared floor. Wired into
  `prepublishOnly`.
- **`.github/workflows/publish.yml`** (m11655): pushing a `v*` tag runs the
  full suite, verifies the tag matches `package.json`, and publishes to npm
  with provenance.

### Changed

- **The per-turn reminder has a session budget** (m11655): at most two
  reminders per conversation (a WeakMap keyed by the session, so nothing
  leaks). It also tells the agent to say one sentence to the user before
  calling the tool — the user can stop a search that is irrelevant.
- **Statistics are rendered honestly** (m11655): a missing star count or
  relevance now reads `★未知` / `相关度 未知` instead of a misleading `0`,
  and the evidence block states that its contents are a snapshot.

### Fixed

- **The tool output is byte-capped** (m11655): a long brief used to be
  unbounded and could flood the turn. It is now capped at 14k characters with
  a documented, cheapest-signal-first cut order (issue detail → README excerpt
  length → candidate meta → long lines), and every cut is disclosed in the
  output — a trimmed brief never reads as "no data".
- **Chinese keywords warn instead of failing silently** (m11655): keyword mode
  detects CJK terms and returns a `queryHint` telling the caller GitHub's
  recall for Chinese phrases is weak, with the English-term suggestion, both
  on results and on empty results.

## [0.4.0] - 2026-12-11

### Added

- **Pure keyword search** (m11231): the `find_similar_repos` agent tool no
  longer requires `path`. Without it, `keywords` becomes the search itself —
  use it when the user asks to find projects by topic in conversation ("帮我找
  几个终端复用类的开源项目") with no local project involved. The pipeline
  reuses analyzeProject's GitHub branch unchanged (keyword-group queries →
  dedupe → spam/filter → rank against a pseudo-intent → sort → trim →
  summarize), with its own cache namespace (`agent:keywords:*`), the same
  error mapping and anonymous-budget discipline (≤5 searches + 2×2 evidence
  requests), and anonymous default evidence OFF.
- **Survey report template for keyword mode**: the brief switches from the
  side-by-side comparison (功能差距/踩坑预警/架构借鉴/改进建议) to a survey
  (功能概览/活跃度与风险/架构亮点/选型建议) and drops the【本项目】section —
  there is nothing to compare against.

## [0.3.2] - 2026-12-01

### Added

- **npm / CI badges** on the README.
- The CI matrix now also runs on **windows-latest** — the suite has
  platform-dependent assumptions (`path.isAbsolute`, path shapes), and Windows is
  where the plugin is developed.

### Changed

- **The per-turn reminder follows the real project directory** (m11047): the
  injected path is now the intent's `detectedPath` when the session cwd is not
  itself a project (child-project detection), and the reminder explicitly flags a
  cwd without project markers. Previously a bare directory name was sent as-is,
  which made the tool search garbage terms and burn the GitHub quota.

### Fixed

- **The catalog route bricked itself on cache expiry** (m11047): the cold catalog
  download (~40s measured) exceeded the agent tool's 30s budget, so the refresh
  was killed before it could write the cache — every call after the 12h TTL
  expired timed out, and each timed-out call failed to refresh the cache again,
  forever. The tool budget is now 120s, a stale cache is served immediately while
  the refresh runs in the background (stale-while-revalidate), and curl is capped
  at 90s so a cold start fits the budget. Only a missing cache still downloads
  synchronously.
- **The catalog source was Windows-only** (m11047): the extractor hardcoded
  `curl.exe`/`tar.exe`, so on macOS/Linux hosts the catalog silently failed and
  every search fell back to GitHub. Binary names now follow the platform
  (`binNames()`).

## [0.3.1] - 2026-12-01

### Fixed

- **The published tarball shipped a dev config** (m10801): `files: ["*.js"]` also matched
  `eslint.config.js`. It is excluded now, so the package carries the runtime modules only
  (21 files instead of 22).
- The install steps in the README now lead with the npm package published in 0.3.0.

## [0.3.0] - 2026-12-01

### Added

- **Host admission fence on the HTTP routes** (m10615): the two POST routes are now gated by
  the host `connection.requestRejection` check — the same Host/Origin plus authenticated-peer
  fence first-party channels get — so a web page open in the browser can no longer call them
  anonymously. Feature-detected with a fallback to the built-in foreign-Origin check on hosts
  without the service; `engines.dsh` now declares the verified floor `>=0.2.1-rc.2`.
- **Skill projects route to the catalog** (m10364): the catalog carries 221 entries under
  `metadata.category: skill`, so a skill project is now answered there instead of spending
  GitHub quota. `planSources('skill')` returns `['catalog', 'github']`.
- **Category-routed search sources** (m09862): the project is classified before searching —
  `dsh-plugin` (cordis.patch.yml / `dsh` field / `@deepseek-ai/*` deps / dsh keyword), `skill`
  (SKILL.md / skills/), `app` (electron / tauri / react-native / expo deps, `bin`, app shell) or
  `unknown` — and the category picks the data source. dsh plugins are answered by the
  **DSH plugin catalog** (`dsh-plugin-catalog`, cached 12h under `~/.dsh/cache`, no auth and no
  rate limit), apps by the **npm registry search** (ranked by monthly downloads), and skills or
  unclassified projects go to GitHub. A category source that yields nothing (or is unreachable)
  falls back to GitHub, and the report says which sources were tried. Catalog and npm rows carry
  their install command and download count; the brief explains that those sources have no
  README/issue material instead of pretending evidence exists.
- **Fenced tool output** (m09636): every `find_similar_repos` render is now wrapped between
  separator lines (`━━━━ 找项目 · find_similar_repos ━━━━`) so the search report stands apart
  from the surrounding conversation.
- **Evidence follows the token** (m09636): README/issue evidence for the top 2 candidates now
  defaults **on when a GitHub token is configured and off when anonymous** (a full evidence
  call costs ~9 of the anonymous 10/min budget). An explicit `evidence: true/false` always
  wins; the tool description and auto-trigger reminder were updated accordingly.
- **One-sentence install** (m09636): the README now leads with an experimental "just ask DSH"
  install line in addition to the manual profile steps.
- **Published to npm** as `dsh-find-project` — `npm install dsh-find-project` (or
  `dsh plugin --profile <profile> add dsh-find-project`) now works, so installing no longer
  requires a local checkout or a git URL. The published tarball ships the runtime modules only
  (`eslint.config.js` is excluded from `files`).

### Fixed

- **npm repo names were the whole URL** (m10364): the registry publishes
  `git+https://github.com/o/r.git`, which the old `^https?://` strip did not match, so
  `full_name` was printed verbatim as a URL. A shared `githubRepoName()` now normalises
  `git+https`, `git://`, `ssh` and the `github:o/r` shorthand, and `html_url` is rebuilt from
  the clean name.
- **npm results were framework libraries, not apps** (m10364): a downloads-ranked search for
  "electron app" returned electron/electron, electron-builder and electron/universal — the
  toolchain, not peers. Framework owners and repos are now demoted (×0.25) rather than
  dropped, so real apps surface while the ecosystem stays visible.
- **Duplicate npm rows** (m10364): a repo shipping one package per platform (create-tauri-app)
  filled four of the top five slots. Rows are now collapsed by `full_name` before trimming.
- **Catalog matching ignored word rarity** (m10364): plain hit counting gave 「应用」 — present
  in most catalog descriptions — the same weight as a distinctive word, so unrelated plugins
  scored a full 20 points. Terms are now weighted by inverse document frequency, so a
  distinctive term dominates and a ubiquitous one barely moves the score.

### Removed

- **对比咨询 (Compare advice)** — dropped before it ever shipped a release. The panel entry
  was already removed with the panel (m07454); this removes the remaining surface with no
  caller left: `compare.js` and the `POST /api/dsh-find/compare` route, the
  `compareCandidates` analyze field, the `compare.*` config section and its settings card,
  and the session-model prompt builder (`buildComparePrompt` / `sessionModelCompare`).

## [0.2.0] - 2026-11-29

### Added

- **Per-turn auto trigger** (m08472-1): with the agent tool enabled, the plugin now hooks
  `agent/pre-step` and appends one reminder message per turn telling the model to call
  `find_similar_repos` for the current project directory. Turning the setting off stops it
  immediately (the config is read on every step, no restart). The reminder is injected only on
  the first step of a turn, never for subagents, never twice in the same turn, and any failure
  in the hook is swallowed so it can never break the conversation.
- **Result cache for the agent tool** (m08472-2): `runAgentSearch` now shares the same
  signature-aware cache as the host route (10-minute TTL, keyed by path + keywords + limit +
  evidence + config snapshot), so asking twice in one session costs one set of requests.
- **Retry and rate-limit hints** (m08472-2): a retryable GitHub response (`429` / `5xx`) is
  retried once when the advised wait is short (`Retry-After` or `x-ratelimit-reset`, ≤3s);
  a longer wait is surfaced immediately with `retryAfterMs` so the caller can say
  「（限流，约 N 秒后恢复）」 instead of blocking the conversation.

### Fixed

- **Language scoring was structurally unreachable** (m07952-1): `readProjectIntent` only read
  the non-standard `package.json` `language` field, so a normal project always reported
  `language: null` and `score.js` never awarded the 25-point language weight — the effective
  relevance ceiling was 75/100 (measured: 46 before, 71 after on this very repo). Language is
  now inferred from file extensions (30 extension → language entries) and normalised through a
  short-name → GitHub-name alias table (`js` / `JS` / `node` → `JavaScript`, `ts` → `TypeScript`,
  `cpp` / `c++` → `C++`, …), and the scorer compares both sides through the same normaliser so
  `js` vs `JavaScript` matches.
- **The agent tool exceeded the anonymous rate limit** (m07952-2): a full call issued
  `MAX_QUERIES` (5) searches plus 3 candidates × 2 material requests = 11 requests against the
  anonymous 10/min budget, so the first call of any user without a token hit 403. Evidence now
  covers the top 2 candidates (5 + 4 = 9), the tool description recommends `evidence: false`
  when no token is configured, and a regression test asserts the budget invariant.

### Changed

- **Removed the dead panel UI** (m07952-3): after the composer panel button was dropped
  (m07454) `openPanel` had no call site left, leaving ~65% of `client.js` unreachable.
  The panel code (~870 lines: `panelShell`, `openPanel`, `renderResults`, `descRow`,
  `errorCopy`, `currentSessionCtx`, …) and its 37 now-unused i18n keys (× 2 languages) are
  deleted; `client.js` shrinks from 1333 to 730 lines. The conversation agent tool and the
  host API are the only entry points now, and the README no longer advertises a panel.
- **Settings section renamed to `dsh-find-projects`** (m07493): the settings page entry and the
  in-app hints that point at it now use this name; the composer keeps a single toggle labelled
  「找项目」/「Find projects」 (the old 🔍 panel button was removed, m07454) which mirrors the
  neighbouring native composer button's computed style.
- **Renamed the package to `dsh-find-project`** (m06953): npm/bundle name, cordis patch id,
  client loader id, and host service name all move together; profile `dependencies` key and
  `dsh.profile.bundles` entry must be updated to `"dsh-find-project"`. Internal identities
  (routes `/api/dsh-find/*`, config file `~/.dsh/dsh-find.config.json`, i18n namespace) are
  unchanged, so existing settings and tokens keep working.
- **Unknown freshness no longer scores zero** (m07049): a missing or unparseable
  `updated_at` now earns a neutral half of the freshness bonus instead of 0, so
  repos whose source omits the date are not buried below provably stale ones
  (learned from Eray114514/dsh-find-plugins).

### Added

- **Agent tool `find_similar_repos`** (m07114) — opt-in via the new "Agent 工具" settings
  card (`agentTool.enabled`, default off, takes effect immediately without a restart).
  When enabled, the conversation agent can call the tool with `{ path, keywords?, limit?, evidence? }`
  to find GitHub repos similar to a local project; the result renders directly in the conversation.
  Agent-provided keywords replace the heuristic keyword extraction for that call; the tool clamps the
  result limit to [1, 20] (default 8) and issues at most 5 GitHub searches per call.
- **The tool output is a comparison brief, not a bare list** (m07607): it now carries the local
  project profile (description / keywords / deps / git remote / resolved directory), the ranked
  candidates with topics, and — for the top 2 candidates — a README excerpt plus the highest-comment
  issues (`evidence: false` opts out and saves the extra 2 requests per candidate). The rendered text
  ends with an explicit four-section template the agent fills in for the user:
  `## 功能差距` / `## 踩坑预警` / `## 架构借鉴` / `## 改进建议`, each item conclusion-first with its
  evidence cited. The analyze response now also echoes `projectDescription` / `projectKeywords` /
  `projectDeps` / `projectRemote` so the tool can build that profile without re-reading the disk.
- **Sort switching** — re-order results by relevance / stars / recently updated
  (per-call; the server re-sorts the ranked pool and the cache keys per sort).
- **Result count setting** (`limit`, default 10 / max 50), also overridable per call through the
  analyze body.
  The analyze response echoes `totalPool` (the deduped+filtered pool size before the trim)
  so a caller can tell whether more results exist beyond the returned page.
- **Bilingual UI** (English / 中文) — all settings, button and error texts bound through
  `ctx.locale` with dictionary fallback.
- **Session-model query refinement** — `llm.mode: 'dsh'` (default) now refines search queries
  through the current session model (1-3 English query terms), in addition to generating the
  Chinese result summaries; unavailable models fall back to heuristic queries silently.
- Settings-page card "结果数量与排序" (result count + default sort) with persisted `limit`
  and `sort` config keys.
- CHANGELOG and English quick-start section in the README.

### Changed

- `/api/dsh-find/analyze` accepts optional per-call `limit` and `sort` body overrides
  (clamped/sanitized like the saved config; cache entries are separated per combination).
- `/api/dsh-find/analyze` response now echoes the effective `limit` so a caller can
  page the results.
- Config `sort` persisted and sanitized (`normalizeSort`, unknown → `relevance`).
- `agentTool` config section (`{ enabled: false }` default), sanitized on load
  (`enabled === true` is the only on-value) and shallow-merged on config POST;
  `keywordOverride` support in `analyzeProject` (agent keywords replace the
  extracted keyword pool for one call) and the analyze response now echoes
  `projectName` / `projectLanguage` (the tool header renders them without a second read).
- **Keyword extraction rewritten** (`intent.js`) — one shared `tokenize(text, { cjk })`
  now feeds both query building and relevance scoring:
  - CJK support: the old ASCII-only `split(/[^a-z0-9]+/)` dropped Chinese descriptions
    entirely, so a Chinese project produced no usable query. Chinese now tokenizes into
    overlapping bigrams (or whole runs for name/keywords), and the scorer matches them.
  - Weighted extraction: `name ×3 > keywords ×2 > description ×1`, top 8 instead of the
    first 12 words by appearance order.
  - Bigger stop-word list (marketing words like `plugin` / `simple` / `fast` / `awesome`
    are pure noise in an AND query) and minimal plural folding (`repositories` →
    `repository`), applied identically on the scoring side.
  - `language` no longer competes for a keyword slot — it is already a `language:`
    qualifier.
- **Query building rewritten as a gradient** (`query.js`) — GitHub search is AND
  semantics, so a single query carrying 8+ words matched nothing:
  1. `name + 4 description words` (precise) →
  2. `name`-only workhorse →
  3. keyword groups of 3 (`in:description,topics`, up to 2 groups) →
  4. wide fallback on the top 2 keywords **without** the `language:` qualifier →
  5. dependency co-occurrence (`in:readme`), first to be dropped at the cap.
  Hard cap of 5 queries per analysis (anonymous search allows 10/min), duplicates removed,
  and description-only CJK bigrams never reach a query (they match nothing on GitHub).
- **Spam-resistant ranking** (`score.js`) — keyword-stuffed junk repos used to top the list
  (GitHub's auto-generated `<adjective>-<noun>` names, e.g. `Sfedfcv/redesigned-pancake`,
  carrying a description full of the project's keywords):
  - Popularity now only counts when the **repo name** shares a keyword with the project.
    A keyword-stuffed description is cheap to fake; a matching name is not.
  - Repos whose name matches GitHub's random-name shape *and* shares no keyword with the
    project are dropped before ranking (and before `totalPool` is counted). A legitimate
    `urban-robot` survives as soon as `robot` is one of its keywords.

## [0.1.0]

### Added

- Initial release: composer-dock「🔍 找同类」button, result panel (name / stars / relevance /
  language / expandable description), heuristic project intent detection
  (package.json → git remote → directory basename, with a child-directory fallback),
  GitHub search via the host web server (`/api/dsh-find/analyze`), relevance scoring with
  tunable weights, result filters (minStars / excludeForks / excludeArchived / language whitelist),
  LLM enhancement (`openai` mode: query refinement + reranking; `dsh` mode: session-model
  Chinese summaries), 10-minute result cache, settings-page config form
  (GET/POST `/api/dsh-find/config`), rate-limit / auth / network / TLS error mapping,
  proxy support, and optional token.

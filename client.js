/**
 * KiroCrew memory — browser half: the Settings → Memory management page.
 *
 * Registers the plugin's own page: a global main-column panel (`main` slot,
 * key `kirocrew-memory`) with a **Memory** icon entry in the sidebar's panel
 * list (`sidebar.panellist`), beside Plugins and Tasks. The page reviews and
 * maintains every memory artifact the plugin keeps: semantic facts, lessons,
 * episodic memories, the preferences/projects markdown documents, daily
 * history, pinned memories and the write audit trail. All data flows through
 * /memory-api, the same layer methods the agent tools call (one operation,
 * two callers).
 *
 * Styles are component-local React elements referencing --dsw-alias-* theme
 * tokens only; unmounting removes them. UI copy is routed through the
 * client locale service (namespace 'kirocrew-memory', zh + en).
 */

/* global window */
window.__ModuleLoader__.load({
  id: 'dsh-kirocrew-memory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const TOKENS = {
      bg: 'var(--dsw-alias-bg-layer-1)',
      bg2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      text: 'var(--dsw-alias-label-primary)',
      dim: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
    };

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '16px 20px 24px', color: TOKENS.text, fontSize: 13, lineHeight: 1.5, height: '100%', boxSizing: 'border-box', overflowY: 'auto', background: 'var(--dsw-alias-bg-base)' },
      tabs: { display: 'flex', gap: 4, flexWrap: 'wrap', borderBottom: `1px solid ${TOKENS.border}`, paddingBottom: 8 },
      tab: { border: 'none', background: 'transparent', color: TOKENS.dim, padding: '5px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 13 },
      tabActive: { background: TOKENS.bg2, color: TOKENS.text, fontWeight: 600 },
      card: { background: TOKENS.bg, border: `1px solid ${TOKENS.border}`, borderRadius: 8, padding: 12 },
      row: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12 },
      dim: { color: TOKENS.dim, fontSize: 12 },
      input: { background: TOKENS.bg2, border: `1px solid ${TOKENS.border}`, borderRadius: 6, color: TOKENS.text, padding: '5px 8px', fontSize: 13, flex: '1 1 160px', minWidth: 0 },
      textarea: { background: TOKENS.bg2, border: `1px solid ${TOKENS.border}`, borderRadius: 6, color: TOKENS.text, padding: 8, fontSize: 12, width: '100%', boxSizing: 'border-box', fontFamily: 'ui-monospace, Consolas, monospace', minHeight: 180, resize: 'vertical' },
      button: { background: TOKENS.bg2, border: `1px solid ${TOKENS.border}`, borderRadius: 6, color: TOKENS.text, padding: '4px 10px', cursor: 'pointer', fontSize: 12 },
      buttonPrimary: { background: TOKENS.brand, border: `1px solid ${TOKENS.brand}`, color: TOKENS.bg, padding: '4px 12px', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 },
      buttonDanger: { background: 'transparent', border: `1px solid ${TOKENS.error}`, color: TOKENS.error, borderRadius: 6, cursor: 'pointer', fontSize: 12, padding: '2px 8px' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: { textAlign: 'left', color: TOKENS.dim, fontWeight: 500, padding: '4px 8px', borderBottom: `1px solid ${TOKENS.border}`, whiteSpace: 'nowrap' },
      td: { padding: '5px 8px', borderBottom: `1px solid ${TOKENS.border}`, verticalAlign: 'top' },
      pill: { borderRadius: 10, padding: '0 8px', fontSize: 11, border: `1px solid ${TOKENS.border}`, color: TOKENS.dim },
      error: { color: TOKENS.error, fontSize: 12 },
      notice: { color: TOKENS.ok, fontSize: 12 },
    };

    async function api(op, params) {
      const query = new URLSearchParams({ op, ...Object.fromEntries(Object.entries(params ?? {}).map(([k, v]) => [k, String(v)])) });
      const response = await fetch(`/memory-api?${query}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }

    async function mutate(body) {
      const response = await fetch('/memory-api/mutate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
      return data;
    }

    function useAsync(loader, deps) {
      const [state, setState] = React.useState({ loading: true });
      const reload = React.useCallback(() => {
        let alive = true;
        setState((prev) => ({ ...prev, loading: true, error: undefined }));
        loader().then(
          (data) => { if (alive) setState({ loading: false, data }); },
          (error) => { if (alive) setState({ loading: false, error: String(error?.message ?? error) }); },
        );
        return () => { alive = false; };
      }, deps);
      React.useEffect(() => reload(), [reload]);
      return [state, reload];
    }

    // ── shared pieces ────────────────────────────────────────────────────────

    function Field(props) {
      const { label, children } = props;
      return h('label', { style: { ...S.row, display: 'flex' } },
        h('span', { style: { ...S.dim, flex: '0 0 auto', minWidth: 64 } }, label),
        children);
    }

    function Pager(props) {
      const { offset, limit, total, onPage } = props;
      return h('div', { style: { ...S.row, justifyContent: 'space-between', marginTop: 8 } },
        h('span', { style: S.dim }, `${total} 条记录`),
        h('div', { style: S.row },
          h('button', { style: S.button, disabled: offset <= 0, onClick: () => onPage(Math.max(0, offset - limit)) }, '← 上一页'),
          h('button', { style: S.button, disabled: offset + limit >= total, onClick: () => onPage(offset + limit) }, '下一页 →')));
    }

    function SearchBar(props) {
      const { value, onChange, placeholder, extra } = props;
      return h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h('input', {
          style: { ...S.input, flex: '1 1 220px' }, value, placeholder,
          onChange: (event) => onChange(event.target.value),
        }),
        extra);
    }

    // ── Overview tab ─────────────────────────────────────────────────────────

    function Overview(props) {
      const { t } = props;
      const [state, reload] = useAsync(() => api('overview'), []);
      if (state.loading) return h('div', { style: S.dim }, t('loading'));
      if (state.error) return h('div', { style: S.error }, state.error);
      const d = state.data;
      const rows = [
        [t('facts'), `${d.facts}`, `cap ${d.caps.semantic} chars/turn`],
        [t('lessons'), `${d.lessons}`, `${d.caps.lessonsRules} + ${d.caps.lessonsExperience} chars`],
        [t('episodes'), `${d.episodes} / ${d.caps.episodicMax}`, `${d.episodeTombs} forgotten (restorable)`],
        [t('forgottenFacts'), `${d.forgotten}`, ''],
        [t('prefsDoc'), `${d.preferencesChars} chars`, `cap ${d.caps.preferences}`],
        [t('projectsDoc'), `${d.projectsChars} chars`, `cap ${d.caps.projects}`],
        [t('historyDays'), `${d.historyDays}`, `pruned after ${d.caps.historyMaxDays} days`],
        [t('pins'), `${d.pins}`, `budget ${d.caps.pinned} chars`],
        [t('auditEvents'), `${d.auditEvents}`, ''],
        [t('embedding'), d.embedding.mode === 'semantic' ? `semantic · Qwen3-Embedding-0.6B (dim ${d.embedding.dim})` : `lexical (dim ${d.embedding.dim})`, d.embedding.mode === 'semantic' ? '' : t('embeddingLexicalHint')],
        [t('decay'), `${d.decayRate} / day`, 'cosine × (0.7 + 0.3×importance) × e^(−rate×days)'],
      ];
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: S.card },
          h('table', { style: S.table },
            h('tbody', null, rows.map(([name, value, note]) => h('tr', { key: name },
              h('td', { style: { ...S.td, color: TOKENS.dim, width: 140 } }, name),
              h('td', { style: { ...S.td, ...S.mono, fontWeight: 600 } }, value),
              h('td', { style: { ...S.td, ...S.dim } }, note)))))),
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between', marginBottom: 8 } },
            h('strong', null, t('consolidationOffsets')),
            h('button', { style: S.button, onClick: reload }, t('refresh'))),
          h('div', { style: S.mono }, d.consolidation.lastMarkers.length === 0
            ? t('noConsolidationYet')
            : d.consolidation.lastMarkers.map((m) => h('div', { key: m.key }, `${m.key} = ${m.value}`))),
          h('div', { style: { ...S.dim, marginTop: 8 } }, `store: ${d.dataDir}`)));
    }

    // ── Facts / Lessons tab ──────────────────────────────────────────────────

    function semanticText(valueJson) {
      try {
        const value = JSON.parse(valueJson);
        if (value && typeof value === 'object' && 'rule' in value) {
          return value.negative ? `${value.rule} — NOT: ${value.negative}` : value.rule;
        }
        return JSON.stringify(value);
      } catch {
        return String(valueJson);
      }
    }

    function SemanticTab(props) {
      const { kind, t } = props;
      const [query, setQuery] = React.useState('');
      const [includeDeleted, setIncludeDeleted] = React.useState(false);
      const [offset, setOffset] = React.useState(0);
      const limit = 50;
      const [state, reload] = useAsync(
        () => api('records', { kind, query, includeDeleted, offset, limit }),
        [kind, query, includeDeleted, offset],
      );
      const [notice, setNotice] = React.useState(null);
      const [detail, setDetail] = React.useState(null); // { id, value }
      const isLesson = kind === 'lesson';

      const run = async (body, message) => {
        try {
          const result = await mutate(body);
          setNotice(message(result));
          setDetail(null);
          reload();
        } catch (error) {
          setNotice(null);
          setDetail((prev) => ({ ...prev, error: String(error?.message ?? error) }));
        }
      };

      const rows = state.data?.rows ?? [];
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        isLesson && h(LessonForm, { t, onDone: (message) => { setNotice(message); reload(); } }),
        h(SearchBar, {
          value: query, placeholder: t('searchPlaceholder'), onChange: (value) => { setOffset(0); setQuery(value); },
          extra: h('label', { style: { ...S.row, display: 'flex', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: includeDeleted, onChange: (event) => { setOffset(0); setIncludeDeleted(event.target.checked); } }),
            h('span', { style: S.dim }, t('includeDeleted'))),
        }),
        notice && h('div', { style: S.notice }, notice),
        state.loading ? h('div', { style: S.dim }, t('loading'))
          : state.error ? h('div', { style: S.error }, state.error)
            : h('div', { style: S.card },
                h('table', { style: S.table },
                  h('thead', null, h('tr', null,
                    h('th', { style: S.th }, isLesson ? t('rule') : t('key')),
                    h('th', { style: S.th }, t('confidence')),
                    h('th', { style: S.th }, t('source')),
                    h('th', { style: S.th }, t('updated')),
                    h('th', { style: S.th }, ''))),
                  h('tbody', null, rows.map((row) => {
                    const id = isLesson || kind === 'fact' ? row.key : row.id;
                    const deleted = row.is_deleted === 1;
                    return h('tr', { key: id, style: deleted ? { opacity: 0.5 } : undefined },
                      h('td', { style: { ...S.td, maxWidth: 420, wordBreak: 'break-word' } },
                        h('div', { style: S.mono }, semanticText(row.value_json)),
                        !isLesson && h('div', { style: { ...S.dim, ...S.mono, marginTop: 2 } }, row.key)),
                      h('td', { style: S.td }, row.confidence),
                      h('td', { style: { ...S.td, ...S.dim } }, row.source),
                      h('td', { style: { ...S.td, ...S.dim } }, String(row.updated_at).slice(0, 10)),
                      h('td', { style: S.td },
                        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                          h('button', { style: S.button, onClick: () => setDetail(detail?.id === id ? null : { id, value: row.value_json, deleted }) }, t('edit')),
                          !deleted && h('button', { style: S.buttonDanger, onClick: () => run({ action: 'forget', kind: isLesson ? 'lesson' : 'fact', id }, () => t('forgot')) }, t('forget')),
                          deleted && kind === 'fact' && h('button', { style: S.button, onClick: () => run({ action: 'setFact', key: row.key, value: JSON.parse(row.value_json) }, () => t('restored')) }, t('restore')))));
                  }))),
                h(Pager, { offset, limit, total: state.data.total, onPage: setOffset })),
        detail && h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between', marginBottom: 8 } },
            h('strong', { style: S.mono }, detail.id),
            h('button', { style: S.button, onClick: () => setDetail(null) }, t('close'))),
          h('textarea', {
            style: { ...S.textarea, minHeight: 120 }, value: detail.value,
            onChange: (event) => setDetail({ ...detail, value: event.target.value }),
          }),
          detail.error && h('div', { style: { ...S.error, marginTop: 6 } }, detail.error),
          h('div', { style: { ...S.row, marginTop: 8 } },
            !detail.deleted && h('button', {
              style: S.buttonPrimary,
              onClick: () => {
                if (isLesson) {
                  // Lesson edits go back through write_lesson (enrichment /
                  // dedup / tier rules), never a raw value overwrite.
                  let parsed;
                  try { parsed = JSON.parse(detail.value); } catch { setDetail({ ...detail, error: 'not a lesson JSON body' }); return; }
                  run({ action: 'addLesson', rule: parsed.rule, negative: parsed.negative ?? null, category: parsed.category, repoScope: parsed.repo_scope, applies: parsed.applies }, (r) => `${t('saved')} (${r.outcome ?? ''})`);
                  return;
                }
                let parsed = detail.value;
                try { parsed = JSON.parse(detail.value); } catch { /* keep raw string */ }
                run({ action: 'setFact', key: detail.id, value: parsed }, () => t('saved'));
              },
            }, t('save')))));
    }

    function LessonForm(props) {
      const { t, onDone } = props;
      const [rule, setRule] = React.useState('');
      const [negative, setNegative] = React.useState('');
      const [applies, setApplies] = React.useState('');
      const [error, setError] = React.useState(null);
      const submit = async () => {
        setError(null);
        try {
          const result = await mutate({
            action: 'addLesson', rule, negative: negative || null,
            category: 'knowledge', applies: applies || undefined,
          });
          setRule(''); setNegative(''); setApplies('');
          onDone(`${t('lessonSaved')}: ${result.key ?? ''} ${result.winner ? `(${result.winner})` : ''}`);
        } catch (err) { setError(String(err?.message ?? err)); }
      };
      return h('div', { style: S.card },
        h('div', { style: { ...S.row, marginBottom: 8 } }, h('strong', null, t('addLesson'))),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h(Field, { label: t('rule') }, h('input', { style: S.input, value: rule, maxLength: 500, onChange: (e) => setRule(e.target.value) })),
          h(Field, { label: t('negative') }, h('input', { style: S.input, value: negative, maxLength: 500, onChange: (e) => setNegative(e.target.value) })),
          h(Field, { label: t('applies') },
            h('select', { style: S.input, value: applies, onChange: (e) => setApplies(e.target.value) },
              h('option', { value: '' }, t('appliesAuto')),
              h('option', { value: 'always' }, 'always'),
              h('option', { value: 'on_topic' }, 'on_topic'))),
          error && h('div', { style: S.error }, error),
          h('div', null, h('button', { style: S.buttonPrimary, disabled: !rule.trim(), onClick: submit }, t('save')))));
    }

    // ── Episodes tab ─────────────────────────────────────────────────────────

    function EpisodesTab(props) {
      const { t } = props;
      const [query, setQuery] = React.useState('');
      const [includeDeleted, setIncludeDeleted] = React.useState(false);
      const [offset, setOffset] = React.useState(0);
      const limit = 50;
      const [state, reload] = useAsync(
        () => api('records', { kind: 'episode', query, includeDeleted, offset, limit }),
        [query, includeDeleted, offset],
      );
      const [notice, setNotice] = React.useState(null);
      const run = async (body, message) => {
        try { await mutate(body); setNotice(message); reload(); } catch (error) { setNotice(`ERROR: ${error.message}`); }
      };
      const rows = state.data?.rows ?? [];
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(SearchBar, {
          value: query, placeholder: t('searchPlaceholder'), onChange: (value) => { setOffset(0); setQuery(value); },
          extra: h('label', { style: { ...S.row, display: 'flex', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: includeDeleted, onChange: (e) => { setOffset(0); setIncludeDeleted(e.target.checked); } }),
            h('span', { style: S.dim }, t('includeDeleted'))),
        }),
        notice && h('div', { style: S.notice }, notice),
        state.loading ? h('div', { style: S.dim }, t('loading'))
          : state.error ? h('div', { style: S.error }, state.error)
            : h('div', { style: S.card },
                h('table', { style: S.table },
                  h('thead', null, h('tr', null,
                    h('th', { style: S.th }, t('fragment')), h('th', { style: S.th }, t('importance')),
                    h('th', { style: S.th }, t('tags')), h('th', { style: S.th }, t('recorded')), h('th', { style: S.th }, ''))),
                  h('tbody', null, rows.map((row) => h('tr', { key: row.id, style: row.is_deleted ? { opacity: 0.5 } : undefined },
                    h('td', { style: { ...S.td, maxWidth: 480, wordBreak: 'break-word' } }, row.text),
                    h('td', { style: S.td }, row.importance),
                    h('td', { style: { ...S.td, ...S.dim } }, row.tags),
                    h('td', { style: { ...S.td, ...S.dim } }, String(row.created_at).slice(0, 10)),
                    h('td', { style: S.td }, row.is_deleted
                      ? h('button', { style: S.button, onClick: () => run({ action: 'restoreEpisode', id: row.id }, t('restored')) }, t('restore'))
                      : h('button', { style: S.buttonDanger, onClick: () => run({ action: 'forget', kind: 'episode', id: row.id }, t('forgot')) }, t('forget'))))))),
                h(Pager, { offset, limit, total: state.data.total, onPage: setOffset })));
    }

    // ── Files tab (preferences.md / projects.md) ─────────────────────────────

    function FilesTab(props) {
      const { t } = props;
      const [state, reload] = useAsync(() => api('files'), []);
      const [drafts, setDrafts] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      React.useEffect(() => {
        if (state.data) setDrafts({ preferences: state.data.preferences.content, projects: state.data.projects.content });
      }, [state.data]);
      if (state.loading) return h('div', { style: S.dim }, t('loading'));
      if (state.error) return h('div', { style: S.error }, state.error);
      const save = async (file) => {
        setNotice(null);
        try {
          await mutate({ action: 'saveFile', file, content: drafts[file], baseline: state.data[file].content });
          setNotice(t('saved'));
          reload();
        } catch (error) { setNotice(`${t('saveFailed')}: ${error.message}`); }
      };
      const editor = (file, title, path) => h('div', { style: S.card },
        h('div', { style: { ...S.row, justifyContent: 'space-between', marginBottom: 8 } },
          h('strong', null, title),
          h('span', { style: { ...S.dim, ...S.mono } }, path)),
        h('textarea', {
          style: S.textarea, value: drafts?.[file] ?? '',
          onChange: (event) => setDrafts({ ...drafts, [file]: event.target.value }),
        }),
        h('div', { style: { marginTop: 8 } },
          h('button', { style: S.buttonPrimary, onClick: () => save(file) }, t('save'))));
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        notice && h('div', { style: S.notice }, notice),
        editor('preferences', t('preferencesTitle'), state.data.preferences.path),
        editor('projects', t('projectsTitle'), state.data.projects.path));
    }

    // ── History tab ──────────────────────────────────────────────────────────

    function HistoryTab(props) {
      const { t } = props;
      const [state, reload] = useAsync(() => api('historyDays'), []);
      const [day, setDay] = React.useState(null);
      const [dayState, setDayState] = React.useState(null);
      const openDay = async (selected) => {
        setDay(selected);
        setDayState({ loading: true });
        try { setDayState({ data: await api('history', { day: selected }) }); } catch (error) { setDayState({ error: error.message }); }
      };
      const prune = async () => {
        try { const r = await mutate({ action: 'pruneHistory' }); window.alert(`${t('pruned')}: ${r.removed}`); reload(); } catch { /* ignore */ }
      };
      if (state.loading) return h('div', { style: S.dim }, t('loading'));
      if (state.error) return h('div', { style: S.error }, state.error);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between', marginBottom: 8 } },
            h('strong', null, t('dailyHistory')),
            h('button', { style: S.button, onClick: prune }, t('pruneOldFiles'))),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            state.data.length === 0 && h('span', { style: S.dim }, t('noHistory')),
            state.data.map((entry) => h('button', {
              key: entry.day, style: { ...S.button, ...(day === entry.day ? S.tabActive : {}) },
              onClick: () => openDay(entry.day),
            }, `${entry.day} (${entry.size}B)`)))),
        day && h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between', marginBottom: 8 } },
            h('strong', { style: S.mono }, day),
            h('button', { style: S.button, onClick: () => setDay(null) }, t('close'))),
          dayState?.loading ? h('div', { style: S.dim }, t('loading'))
            : dayState?.error ? h('div', { style: S.error }, dayState.error)
              : h('pre', { style: { ...S.mono, whiteSpace: 'pre-wrap', margin: 0 } }, dayState?.data?.content ?? '')));
    }

    // ── Pins tab ─────────────────────────────────────────────────────────────

    function PinsTab(props) {
      const { t } = props;
      const [state, reload] = useAsync(() => api('pins'), []);
      const [notice, setNotice] = React.useState(null);
      const unpin = async (sessionKey, pin) => {
        try { await mutate({ action: 'unpin', sessionKey, kind: pin.kind, id: pin.id }); setNotice(t('unpinned')); reload(); } catch (error) { setNotice(`ERROR: ${error.message}`); }
      };
      if (state.loading) return h('div', { style: S.dim }, t('loading'));
      if (state.error) return h('div', { style: S.error }, state.error);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        notice && h('div', { style: S.notice }, notice),
        state.data.sessions.length === 0 && h('div', { style: S.card }, h('span', { style: S.dim }, t('noPins'))),
        state.data.sessions.map((session) => h('div', { key: session.sessionKey, style: S.card },
          h('div', { style: { ...S.row, marginBottom: 8 } },
            h('strong', null, t('chat')),
            h('span', { style: { ...S.dim, ...S.mono } }, session.sessionKey)),
          h('table', { style: S.table },
            h('tbody', null, session.pins.map((pin) => h('tr', { key: pin.kind + pin.id },
              h('td', { style: { ...S.td, ...S.pill } }, pin.kind),
              h('td', { style: { ...S.td, maxWidth: 460, wordBreak: 'break-word' } }, pin.text),
              h('td', { style: { ...S.td, ...S.dim } }, pin.bySession ? `by ${String(pin.bySession).slice(0, 12)}…` : ''),
              h('td', { style: S.td }, h('button', { style: S.buttonDanger, onClick: () => unpin(session.sessionKey, pin) }, t('unpin'))))))))));
    }

    // ── Audit tab ────────────────────────────────────────────────────────────

    function AuditTab(props) {
      const { t } = props;
      const [eventType, setEventType] = React.useState('');
      const [memoryType, setMemoryType] = React.useState('');
      const [offset, setOffset] = React.useState(0);
      const limit = 100;
      const [state] = useAsync(
        () => api('audit', { eventType, memoryType, offset, limit }),
        [eventType, memoryType, offset],
      );
      const rows = state.data?.rows ?? [];
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('select', { style: { ...S.input, flex: '0 1 180px' }, value: eventType, onChange: (e) => { setOffset(0); setEventType(e.target.value); } },
            h('option', { value: '' }, t('allEvents')),
            ['create', 'update', 'delete', 'forget', 'restore', 'conflict_skip', 'conflict_retire', 'merge', 'reject'].map((v) => h('option', { key: v, value: v }, v))),
          h('select', { style: { ...S.input, flex: '0 1 160px' }, value: memoryType, onChange: (e) => { setOffset(0); setMemoryType(e.target.value); } },
            h('option', { value: '' }, t('allLayers')),
            ['semantic', 'episodic'].map((v) => h('option', { key: v, value: v }, v)))),
        state.loading ? h('div', { style: S.dim }, t('loading'))
          : state.error ? h('div', { style: S.error }, state.error)
            : h('div', { style: S.card },
                h('table', { style: S.table },
                  h('thead', null, h('tr', null,
                    h('th', { style: S.th }, t('when')), h('th', { style: S.th }, t('event')),
                    h('th', { style: S.th }, t('layer')), h('th', { style: S.th }, t('target')),
                    h('th', { style: S.th }, t('source')))),
                  h('tbody', null, rows.map((row) => h('tr', { key: row.id },
                    h('td', { style: { ...S.td, ...S.dim, whiteSpace: 'nowrap' } }, String(row.created_at).slice(0, 19)),
                    h('td', { style: S.td }, row.event_type),
                    h('td', { style: { ...S.td, ...S.dim } }, row.memory_type),
                    h('td', { style: { ...S.td, ...S.mono, maxWidth: 320, wordBreak: 'break-all' } }, row.memory_key),
                    h('td', { style: { ...S.td, ...S.dim } }, row.source))))),
                h(Pager, { offset, limit, total: state.data.total, onPage: setOffset })));
    }

    // ── page shell ───────────────────────────────────────────────────────────

    function MemoryPage() {
      // The context value IS the bound translate function.
      const t = React.useContext(LocaleContext);
      const [tab, setTab] = React.useState('overview');
      const tabs = [
        ['overview', t('tab.overview')],
        ['fact', t('tab.facts')],
        ['lesson', t('tab.lessons')],
        ['episode', t('tab.episodes')],
        ['files', t('tab.files')],
        ['history', t('tab.history')],
        ['pins', t('tab.pins')],
        ['audit', t('tab.audit')],
      ];
      const body = tab === 'overview' ? h(Overview, { t })
        : tab === 'files' ? h(FilesTab, { t })
          : tab === 'history' ? h(HistoryTab, { t })
            : tab === 'pins' ? h(PinsTab, { t })
              : tab === 'audit' ? h(AuditTab, { t })
                : tab === 'episode' ? h(EpisodesTab, { t })
                  : h(SemanticTab, { kind: tab, t });
      return h('div', { style: S.root },
        h('div', { style: S.tabs }, tabs.map(([id, label]) => h('button', {
          key: id, style: { ...S.tab, ...(tab === id ? S.tabActive : {}) }, onClick: () => setTab(id),
        }, label))),
        body);
    }

    // Minimal locale compartment: the host injects `locale` into the module;
    // we bind our namespace once and share it with the page via context.
    const LocaleContext = React.createContext((key) => key);

    // ── sidebar panel icon ───────────────────────────────────────────────────

    function MemoryPanelIcon(props) {
      const { size = 20, active = false } = props ?? {};
      const fill = active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)';
      // Six-layer memory stack mark (matches the bundle icon).
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', fill: 'none',
        'aria-hidden': true, style: { display: 'block' },
      },
        h('path', {
          d: 'M8 30.5V26.6C5.9 24.6 4.6 21.8 4.6 18.7C4.6 12.5 9.7 7.5 16 7.5C22.3 7.5 27.4 12.5 27.4 18.7C27.4 20.2 27.1 21.6 26.5 22.9L28.9 27.4C29.2 28 28.8 30.5 28 30.5H20.5V33H10.5V30.5H8Z',
          fill,
        }),
        h('rect', { x: 11, y: 12.2, width: 12, height: 3, rx: 1.5, fill: 'var(--dsw-alias-bg-base)', opacity: 0.95 }),
        h('rect', { x: 11, y: 17.2, width: 12, height: 3, rx: 1.5, fill: 'var(--dsw-alias-bg-base)', opacity: 0.75 }),
        h('rect', { x: 11, y: 22.2, width: 8, height: 3, rx: 1.5, fill: 'var(--dsw-alias-bg-base)', opacity: 0.55 }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('kirocrew-memory');
        ctx.effect(() => ctx.locale.register('kirocrew-memory', DICTIONARIES), 'kirocrew-memory: dictionaries');
        const page = () => h(LocaleContext.Provider, { value: t }, h(MemoryPage));
        // The plugin's own page: a global main-column panel with the sidebar
        // entry that selects it. The sidebar's panel rows call
        // layout.selectPanel(id) with the entry id, which must equal the
        // `main` registration key.
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'kirocrew-memory',
          locale: 'kirocrew-memory',
        }, page));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'kirocrew-memory',
          order: 60,
          label: () => t('section.title'),
          locale: 'kirocrew-memory',
        }, MemoryPanelIcon));
      },
    };
  },
});

const DICTIONARIES = {
  en: {
    'section.title': 'Memory',
    'loading': 'Loading…',
    'refresh': 'Refresh',
    'close': 'Close',
    'save': 'Save',
    'saved': 'Saved',
    'saveFailed': 'Save failed',
    'forget': 'Forget',
    'forgot': 'Forgotten',
    'restore': 'Restore',
    'restored': 'Restored',
    'unpin': 'Unpin',
    'unpinned': 'Unpinned',
    'edit': 'Edit',
    'searchPlaceholder': 'Search…',
    'includeDeleted': 'Show forgotten',
    'key': 'Key',
    'rule': 'Rule',
    'confidence': 'Confidence',
    'source': 'Source',
    'updated': 'Updated',
    'fragment': 'Fragment',
    'importance': 'Importance',
    'tags': 'Tags',
    'recorded': 'Recorded',
    'facts': 'Semantic facts',
    'lessons': 'Lessons',
    'episodes': 'Episodic memories',
    'forgottenFacts': 'Forgotten facts (tombstones)',
    'prefsDoc': 'preferences.md',
    'projectsDoc': 'projects.md',
    'historyDays': 'History days',
    'pins': 'Pinned memories',
    'auditEvents': 'Audit events',
    'embedding': 'Embeddings',
    'embeddingLexicalHint': 'lightweight mode — see docs/DEPLOY.md to enable semantic recall',
    'decay': 'Episodic decay',
    'consolidationOffsets': 'Consolidation offsets',
    'noConsolidationYet': 'No consolidation has run yet.',
    'addLesson': 'Add a lesson',
    'negative': 'Avoid (NOT)',
    'applies': 'Tier',
    'appliesAuto': 'auto (unstated)',
    'lessonSaved': 'Lesson saved',
    'resubmitLesson': 'Resubmit as lesson',
    'preferencesTitle': 'Preferences document',
    'projectsTitle': 'Projects document',
    'dailyHistory': 'Daily history files',
    'pruneOldFiles': 'Prune files past retention',
    'pruned': 'Pruned files',
    'noHistory': 'No history files yet.',
    'noPins': 'No pinned memories in any chat.',
    'chat': 'Chat',
    'when': 'When',
    'event': 'Event',
    'layer': 'Layer',
    'target': 'Target',
    'allEvents': 'All events',
    'allLayers': 'All layers',
    'tab.overview': 'Overview',
    'tab.facts': 'Facts',
    'tab.lessons': 'Lessons',
    'tab.episodes': 'Episodes',
    'tab.files': 'Documents',
    'tab.history': 'History',
    'tab.pins': 'Pinned',
    'tab.audit': 'Audit',
  },
  zh: {
    'section.title': '记忆',
    'loading': '加载中…',
    'refresh': '刷新',
    'close': '关闭',
    'save': '保存',
    'saved': '已保存',
    'saveFailed': '保存失败',
    'forget': '遗忘',
    'forgot': '已遗忘（可恢复）',
    'restore': '恢复',
    'restored': '已恢复',
    'unpin': '取消固定',
    'unpinned': '已取消固定',
    'edit': '编辑',
    'searchPlaceholder': '搜索…',
    'includeDeleted': '显示已遗忘',
    'key': '键',
    'rule': '规则',
    'confidence': '置信度',
    'source': '来源',
    'updated': '更新于',
    'fragment': '片段',
    'importance': '重要性',
    'tags': '标签',
    'recorded': '记录于',
    'facts': '语义事实',
    'lessons': '教训规则',
    'episodes': '情景记忆',
    'forgottenFacts': '已遗忘事实（墓碑）',
    'prefsDoc': 'preferences.md',
    'projectsDoc': 'projects.md',
    'historyDays': '历史天数',
    'pins': '固定记忆',
    'auditEvents': '审计事件',
    'embedding': '嵌入',
    'embeddingLexicalHint': '轻量模式——按 docs/DEPLOY.md 部署模型文件可启用语义召回',
    'decay': '情景衰减',
    'consolidationOffsets': '整合进度',
    'noConsolidationYet': '尚未进行过整合。',
    'addLesson': '新增教训规则',
    'negative': '避免（NOT 子句）',
    'applies': '层级',
    'appliesAuto': '自动（未声明）',
    'lessonSaved': '教训已保存',
    'resubmitLesson': '按教训重新提交',
    'preferencesTitle': '偏好文档',
    'projectsTitle': '项目文档',
    'dailyHistory': '每日历史文件',
    'pruneOldFiles': '清理超过保留期的文件',
    'pruned': '已清理文件',
    'noHistory': '还没有历史文件。',
    'noPins': '还没有任何固定记忆。',
    'chat': '会话',
    'when': '时间',
    'event': '事件',
    'layer': '层',
    'target': '对象',
    'allEvents': '全部事件',
    'allLayers': '全部层',
    'tab.overview': '概览',
    'tab.facts': '事实',
    'tab.lessons': '教训',
    'tab.episodes': '情景',
    'tab.files': '文档',
    'tab.history': '历史',
    'tab.pins': '固定',
    'tab.audit': '审计',
  },
};
